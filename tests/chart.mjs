#!/usr/bin/env node
// Offline package behavior; no infrastructure, registry or credentials required.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const chart = process.env.RESTIC_CHART || fileURLToPath(new URL('../chart', import.meta.url));
const helm = process.env.HELM || 'helm';
const yq = process.env.YQ || 'yq';
const chartMetadata = spawnSync(helm, ['show', 'chart', chart], {encoding: 'utf8'});
assert.equal(chartMetadata.status, 0, chartMetadata.stderr);
const versionResult = spawnSync(yq, ['-er', '.version'], {input: chartMetadata.stdout, encoding: 'utf8'});
assert.equal(versionResult.status, 0, versionResult.stderr);
const chartVersion = versionResult.stdout.trim();
function render(values, {mode = 'deployment', release = 'backup', namespace = 'backup'} = {}) {
  return spawnSync(helm, ['template', release, chart, '-n', namespace, '-f', '-', '--set-string', `renderMode=${mode}`], {
    input: JSON.stringify(values), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
}
function documents(result) {
  assert.equal(result.status, 0, result.stderr);
  const parsed = spawnSync(yq, ['-o=json', '-I=0', '.'], {input: result.stdout, encoding: 'utf8'});
  assert.equal(parsed.status, 0, parsed.stderr);
  return parsed.stdout.trim().split('\n').filter(Boolean).map(JSON.parse).filter(Boolean);
}
const base = () => ({installation: 'acme', dns: {root: 'acme.example'}, services: {restic: {}}});
const selected = v => v.services[v.instance || v.deployments?.[v.deployment]?.instance || 'restic'];
function deployment(v) {
  const docs = documents(render(v));
  const app = docs.find(d => d.kind === 'ResticApplication');
  assert.ok(app);
  return {spec: app.spec, docs};
}
function declaration(v) {
  const docs = documents(render(v, {mode: 'connections', release: v.deployment ? v.deployments[v.deployment].release : 'offline'}));
  assert.equal(docs.length, 1);
  assert.equal(docs[0].kind, undefined);
  return docs[0];
}
function rejects(v, options) { assert.notEqual(render(v, options).status, 0, 'invalid inputs rendered successfully'); }
let checks = 0;
function check(name, fn) { fn(); checks++; console.log('PASS ' + name); }
const copy = (overrides = {}) => ({name: 'secondary', repository: 'records', sourceCredentialsSecret: 'records-repository-key', destination: {host: 'secondary.example', repository: 'records', credentialsSecret: 'secondary-writer'}, schedule: '*/15 * * * *', ...overrides});

check('idle endpoint keeps authentication outside native repository admission', () => {
  const v = base(); v.services.paperless = {unrelated: true}; v.services.keycloak = 'ignored';
  v.infrastructure = {unrelated: ['ignored']}; v.resolved = {backup: {bindings: {paperless: 'ignored'}}};
  const {spec, docs} = deployment(v);
  assert.deepEqual(spec.repositories, []); assert.deepEqual(spec.replication, []);
  assert.equal(Object.hasOwn(spec, 'running'), false); assert.equal(Object.hasOwn(spec, 'replicas'), false);
  assert.equal(docs.find(d => d.kind === 'ResticApplication').apiVersion, 'restic.bartl.sh/v1alpha2');
  assert.equal(docs.some(d => ['Secret', 'PersistentVolumeClaim'].includes(d.kind)), false);
  const role = docs.find(d => d.kind === 'Role' && d.metadata.name.endsWith('-controller'));
  assert.equal(role.rules.some(r => r.resources.includes('secrets')), false);
  assert.equal(spec.authSecret, 'repository-auth');
  assert.equal(Object.hasOwn(spec, 'tlsSecret'), false);
  const d = declaration(v);
  assert.deepEqual(d.backup.providers.restic.repositories, {});
  assert.deepEqual(d.credentials.bindings.restic.repositories, {});
  assert.deepEqual(d.services.restic.endpoints.https, {url: 'https://restic.acme.example', hostname: 'restic.acme.example', ingressEnabled: true});
});
check('custom selected instance preserves false and inherited map siblings', () => {
  const v = base(); v.instance = 'archive'; v.services = {restic: {bad: true}, archive: {existingClaim: 'archive-data', tlsSecret: 'archive-tls', ingress: {enabled: false}}};
  const {spec, docs} = deployment(v);
  assert.equal(spec.existingClaim, 'archive-data'); assert.equal(Object.hasOwn(spec, 'tlsSecret'), false);
  assert.equal(docs.some(d => ['Certificate', 'Issuer', 'Ingress'].includes(d.kind)), false);
  const d = declaration(v);
  assert.equal(d.services.archive.endpoints.https.hostname, 'restic.acme.example');
  assert.equal(d.services.archive.endpoints.https.ingressEnabled, false);
  assert.deepEqual(d.credentials.requirements.archive.tls.sources, ['external', 'recovered']);
  assert.deepEqual(d.storage.claims.archive.repository, {claimName: 'archive-data', accessModes: ['ReadWriteOnce'], provisionedBy: 'operator'});
});
check('hostname override and removal share one derivation across declarations and deployment', () => {
  const v = base(); selected(v).hostname = 'archive.example'; v.dns.root = 'changed.example';
  for (const host of ['archive.example', 'restic.changed.example']) {
    const {docs} = deployment(v);
    assert.equal(docs.find(d => d.kind === 'Ingress').spec.rules[0].host, host);
    assert.equal(declaration(v).services.restic.endpoints.https.hostname, host);
    delete selected(v).hostname;
  }
  delete v.dns; rejects(v); rejects(v, {mode: 'connections'});
  selected(v).hostname = 'explicit.example'; deployment(v); declaration(v);
});
check('supplied TLS binding and hostname remain available without ingress', () => {
  const v = base(); selected(v).tlsSecret = 'supplied-tls';
  selected(v).ingress = {entryPoint: 'backupsecure'};
  for (const enabled of [true, false]) {
    selected(v).ingress.enabled = enabled;
    const {spec, docs} = deployment(v);
    assert.equal(Object.hasOwn(spec, 'tlsSecret'), false);
    assert.equal(docs.some(d => ['Certificate', 'Issuer', 'ClusterIssuer', 'Secret'].includes(d.kind)), false);
    const route = docs.find(d => d.kind === 'Ingress');
    if (enabled) {
      assert.equal(route.metadata.annotations['traefik.ingress.kubernetes.io/router.entrypoints'], 'backupsecure');
      assert.deepEqual(route.spec.tls, [{hosts: ['restic.acme.example'], secretName: 'supplied-tls'}]);
      assert.equal(route.spec.rules[0].http.paths[0].backend.service.port.number, 8000);
    } else assert.equal(route, undefined);
    const d = declaration(v);
    assert.deepEqual(d.credentials.bindings.restic.tls, {secretName: 'supplied-tls'});
    assert.deepEqual(d.credentials.requirements.restic.tls, {
      sources: ['external', 'recovered'], keys: ['tls.crt', 'tls.key'], requiredFor: ['httpsEndpoint'],
    });
    assert.equal(d.services.restic.endpoints.https.hostname, 'restic.acme.example');
    assert.equal(d.services.restic.endpoints.https.ingressEnabled, enabled);
    assert.equal(Object.hasOwn(d.services.restic.endpoints.https, 'tlsManaged'), false);
  }
});
check('obsolete issuance inputs are rejected rather than ignored', () => {
  for (const tls of [{}, {managed: true}, {managed: false}, {acmeServer: 'https://acme.example/directory'}]) {
    const v = base(); selected(v).tls = tls;
    rejects(v); rejects(v, {mode: 'connections'});
  }
});
check('repositories derive native private usernames and independent encryption keys', () => {
  const v = base(); selected(v).repositories = [{name: 'keycloak'}, {name: 'paperless', passwordSecret: 'records-key'}];
  const {spec, docs} = deployment(v); const d = declaration(v);
  assert.deepEqual(spec.repositories, [{name: 'keycloak', passwordSecret: 'keycloak-repository-key'}, {name: 'paperless', passwordSecret: 'records-key'}]);
  assert.deepEqual(d.backup.providers.restic.repositories.keycloak, {
    repository: 'rest:https://restic.acme.example/keycloak/', username: 'keycloak', access: 'append-only',
    authSecret: 'repository-auth', passwordSecret: 'keycloak-repository-key',
    maintenance: {claimName: 'repository', path: '/data/keycloak'},
  });
  assert.deepEqual(d.credentials.bindings.restic.authentication, {secretName: 'repository-auth'});
  const role = docs.find(d => d.kind === 'Role' && d.metadata.name.endsWith('-controller'));
  assert.deepEqual(role.rules.find(r => r.resources.includes('secrets')).resourceNames, ['keycloak-repository-key', 'records-key']);
  for (const repo of spec.repositories) {
    const binding = d.credentials.bindings.restic.repositories[repo.name];
    assert.deepEqual(binding, {encryption: {secretName: repo.passwordSecret}});
    assert.deepEqual(d.credentials.requirements.restic.repositories[repo.name].encryption.keys, ['password']);
  }
});
check('operator username handoffs preserve exact native bytes without a newline', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const generated = readme.match(/printf '%s' "\$\(yq -er [\s\S]*?\)" > "\$directory\/username"/)?.[0];
  const recovered = readme.match(/printf '%s' "\$REPOSITORY" > "\$directory\/username"/)?.[0];
  assert(generated && recovered, 'exercise both documented username writers');
  const directory = mkdtempSync(join(tmpdir(), 'restic-native-username-'));
  try {
    const v = base(); selected(v).repositories = [{name: 'keycloak'}];
    writeFileSync(join(directory, 'restic-connections.yaml'), JSON.stringify(declaration(v)));
    for (const script of [generated, recovered]) {
      const result = spawnSync('bash', ['-ec', script], {
        encoding: 'utf8', env: {...process.env, INSTANCE: 'restic', REPOSITORY: 'keycloak', INSTALL_DIR: directory, directory},
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(join(directory, 'username'), 'utf8'), 'keycloak');
    }
  } finally { rmSync(directory, {recursive: true, force: true}); }
});
check('reserved native REST path components cannot name repositories', () => {
  for (const name of ['config', 'data', 'index', 'keys', 'locks', 'snapshots']) {
    const v = base(); selected(v).repositories = [{name}]; rejects(v); rejects(v, {mode: 'connections'});
  }
});
check('declarations ignore runtime resolved data and contain only nonsecret references', () => {
  const v = base(); selected(v).repositories = [{name: 'records'}];
  const before = declaration(v);
  v.resolved = {backup: {bindings: {restic: {repository: 'not consumed', password: 'DO_NOT_EXPOSE'}}}};
  v.infrastructure = {password: 'DO_NOT_EXPOSE'};
  assert.deepEqual(declaration(v), before);
  assert.equal(JSON.stringify(before).includes('DO_NOT_EXPOSE'), false);
});
check('selected interface rejects unknown nested fields, invalid types and plaintext', () => {
  for (const field of [ {unknown: true}, {application: {replicas: 1}}, {replicas: 2}, {replicas: false}, {hostname: ''}, {existingClaim: ''}, {tlsSecret: ''}, {image: 'mutable:latest'}, {tls: {unknown: true}}, {ingress: {unknown: true}}, {repositories: [{name: 'records', password: 'plaintext'}]}, {repositories: [{name: 'records', authSecret: ''}]}, {repositories: [{name: 'records', recovery: {host: 'secondary.example', repository: 'records', credentialsSecret: 'reader', password: 'plaintext'}}]}, {maintenance: {unknown: true}} ]) {
    const v = base(); Object.assign(selected(v), field); rejects(v); rejects(v, {mode: 'connections'});
  }
  const v = base(); v.services.restic = 'invalid'; rejects(v);
});
check('legacy flat inputs fail instead of silently changing package intent', () => {
  for (const field of ['image', 'application', 'existingClaim', 'tlsSecret', 'repositories', 'replication', 'maintenance']) {
    const v = base(); v[field] = field === 'repositories' || field === 'replication' ? [] : 'legacy'; rejects(v);
  }
});
check('release guard accepts the selected chart and rejects incompatible releases in both modes', () => {
  const v = base(); selected(v).release = chartVersion; deployment(v); declaration(v);
  selected(v).release = '0.2.1'; rejects(v); rejects(v, {mode: 'connections'});
});
check('deployment selection applies only static operation configuration across manifests and declarations', () => {
  const v = base();
  v.services = {
    restic: {bad: 'not selected'},
    archive: {ingress: {enabled: true, entryPoint: 'private'}, repositories: [{name: 'records'}]},
  };
  v.deployment = 'archive-replacement';
  v.deployments = {
    'archive-source': {instance: 'archive', namespace: 'source', release: 'original', package: 'old'},
    'archive-replacement': {instance: 'archive', namespace: 'backup', release: 'backup', package: 'restic'},
  };
  v.packages = {old: {version: '0.3.1'}, restic: {version: chartVersion, chart: 'oci://ghcr.io/bartlapp/bartl-restic'}};
  v.operations = {deployments: {
    'archive-source': {ingressEnabled: true},
    'archive-replacement': {ingressEnabled: false},
  }};
  const {spec, docs} = deployment(v);
  assert.equal(Object.hasOwn(spec, 'running'), false);
  assert.equal(docs.some(d => d.kind === 'Ingress'), false);
  assert.equal(docs.some(d => d.kind === 'Certificate'), false);
  const d = declaration(v);
  assert.equal(d.services.archive.endpoints.https.ingressEnabled, false);
  assert.equal(d.services.restic, undefined);
  assert.ok(d.backup.providers.archive.repositories.records);
  assert.equal(d.storage.claims.archive.repository.claimName, 'repository');
  delete v.operations.deployments['archive-replacement'];
  assert.equal(Object.hasOwn(deployment(v).spec, 'running'), false);
  assert.equal(declaration(v).services.archive.endpoints.https.ingressEnabled, true);
  for (const intent of [{replicas: 0}, {replicas: 1}, {running: false}, {running: true}]) {
    v.operations.deployments['archive-replacement'] = intent;
    rejects(v); rejects(v, {mode: 'connections'});
    delete v.operations.deployments['archive-replacement'];
    Object.assign(v.services.archive, intent);
    rejects(v); rejects(v, {mode: 'connections'});
    delete v.services.archive.running; delete v.services.archive.replicas;
  }
});
check('deployment selection rejects wrong targets, package versions and conflicting instances in both render modes', () => {
  const v = base();
  v.deployment = 'target';
  v.deployments = {target: {instance: 'archive', namespace: 'backup', release: 'backup', package: 'restic'}};
  v.services.archive = {};
  v.packages = {restic: {version: chartVersion}};
  for (const options of [{}, {mode: 'connections'}]) {
    assert.equal(render(v, options).status, 0);
    rejects(v, {...options, namespace: 'other'});
    rejects(v, {...options, release: 'other'});
    v.packages.restic.version = '0.3.1'; rejects(v, options); v.packages.restic.version = chartVersion;
    v.instance = 'restic'; rejects(v, options); delete v.instance;
    v.deployments.target.package = 'missing'; rejects(v, options); v.deployments.target.package = 'restic';
    delete v.services.archive; rejects(v, options); v.services.archive = {};
    v.operations = {deployments: {target: {replicas: 2}}}; rejects(v, options);
    v.operations = {deployments: {target: {ingressEnabled: 'false'}}}; rejects(v, options);
    v.operations = {deployments: {other: {replicas: 0}}}; assert.equal(render(v, options).status, 0);
    delete v.operations;
  }
});
check('replication preserves optional false and validates source, duplicate and self-copy boundaries', () => {
  const v = base(); selected(v).repositories = [{name: 'records'}]; selected(v).replication = [copy({suspend: false, activeDeadlineSeconds: 1, timeZone: 'Etc/UTC'})];
  assert.equal(deployment(v).spec.replication[0].suspend, false);
  const creds = declaration(v).credentials;
  assert.equal(creds.bindings.restic.replication.secondary.destination.secretName, 'secondary-writer');
  assert.deepEqual(creds.requirements.restic.replication.secondary.destination.keys, ['username', 'restPassword', 'password', 'ca.crt']);
  for (const host of ['restic.acme.example', 'RESTIC.ACME.EXAMPLE', 'backup-restic', 'backup-restic.backup', 'backup-restic.backup.svc', 'backup-restic.backup.svc.cluster.local']) {
    selected(v).replication = [copy({destination: {host, repository: 'records', credentialsSecret: 'writer'}})]; rejects(v); rejects(v, {mode: 'connections'});
  }
  selected(v).replication = [copy(), copy({name: 'other'})]; rejects(v);
  selected(v).replication = [copy(), copy({destination: {host: 'third.example', repository: 'records', credentialsSecret: 'third-writer'}})]; rejects(v);
  selected(v).replication = [copy({repository: 'undeclared'})]; rejects(v);
  selected(v).replication = [copy({activeDeadlineSeconds: 0})]; rejects(v);
  selected(v).replication = [copy({destination: {host: 'restic.acme.example', repository: 'different', credentialsSecret: 'writer'}})]; deployment(v);
});
check('recovery declarations expose external retained prerequisites without credential content', () => {
  const v = base(); const recovery = {host: 'secondary.example', repository: 'records', credentialsSecret: 'secondary-reader'};
  selected(v).repositories = [{name: 'records', recovery}];
  const d = declaration(v);
  assert.equal(d.credentials.bindings.restic.repositories.records.recovery.secretName, 'secondary-reader');
  assert.deepEqual(d.credentials.requirements.restic.repositories.records.recovery.sources, ['external', 'recovered']);
  assert.deepEqual(d.credentials.requirements.restic.repositories.records.recovery.keys, ['username', 'restPassword', 'password', 'ca.crt']);
});
check('duplicate repositories fail before either rendering mode publishes misleading connections', () => {
  const v = base(); selected(v).repositories = [{name: 'records'}, {name: 'records'}]; rejects(v); rejects(v, {mode: 'connections'});
});
check('maintenance cannot create detached work through service values', () => {
  const v = base(); selected(v).repositories = [{name: 'records'}];
  assert.equal(deployment(v).docs.some(d => d.kind === 'Job'), false);
  for (const maintenance of [{}, {enabled: false}, {
    enabled: true, repository: 'records', host: 'restic.acme.example',
    credentialsSecret: 'records-repository-admin', action: 'forget-prune', snapshot: 'a'.repeat(64),
  }]) {
    selected(v).maintenance = maintenance;
    rejects(v); rejects(v, {mode: 'connections'});
  }
});
console.log(`${checks} chart behavior checks passed`);
