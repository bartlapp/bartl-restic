#!/usr/bin/env node
// Offline package behavior; no infrastructure, registry or credentials required.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync} from 'node:fs';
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
check('documented cluster entry preserves the selected supplied cluster', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const entry = readme.split('## Prerequisites and release')[1]?.match(/```bash\n([\s\S]*?)\n```/)?.[1];
  assert(entry);
  const directory = mkdtempSync(join(tmpdir(), 'restic-cluster-entry-'));
  try {
    mkdirSync(join(directory, 'clusters/supplied-west'), {recursive: true});
    const entered = spawnSync('bash', ['-euc', `${entry}
test "$PWD" = "$WORK_DIR/clusters/$CLUSTER_ID"
test "$VALUES" = "$WORK_DIR/installation.yaml"
test "$KUBE_CONTEXT" = supplied-context
`], {encoding: 'utf8', env: {...process.env, WORK_DIR: directory,
      VALUES: join(directory, 'installation.yaml'), CLUSTER_ID: 'supplied-west', KUBE_CONTEXT: 'supplied-context'}});
    assert.equal(entered.status, 0, entered.stderr);
  } finally { rmSync(directory, {recursive: true, force: true}); }
});
check('operator username handoffs preserve exact native bytes without a newline', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const reconstructed = readme.split('### Reconstruct endpoint authentication\n')[1]?.match(/```bash\n([\s\S]*?)\n```/)?.[1];
  assert(reconstructed);
  const directory = mkdtempSync(join(tmpdir(), 'restic-native-username-'));
  try {
    const v = base(); selected(v).repositories = [{name: 'keycloak'}];
    const values = join(directory, 'installation.yaml');
    writeFileSync(values, JSON.stringify(v));
    writeFileSync(join(directory, 'restic-connections.yaml'), JSON.stringify(declaration(v)));
    const repository = join(directory, 'protected/repositories/keycloak');
    mkdirSync(repository, {recursive: true});
    writeFileSync(join(repository, 'password'), 'retained-encryption');
    writeFileSync(join(repository, 'restPassword'), 'retained-transport');
    const result = spawnSync('bash', ['-ec', reconstructed], {
      encoding: 'utf8', env: {...process.env, INSTANCE: 'restic', INSTALL_DIR: directory, VALUES: values},
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(repository, 'username'), 'utf8'), 'keycloak');
  } finally { rmSync(directory, {recursive: true, force: true}); }
});
check('documented application handoff derives placement and exports only scoped inputs', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const script = readme.match(/```bash\n(export REPOSITORY=[^\n]+\nHANDOFF_DIR=[\s\S]*?)\n```/)?.[1];
  assert(script, 'exercise the normal scoped credential handoff');
  const directory = mkdtempSync(join(tmpdir(), 'restic-scoped-handoff-'));
  try {
    const providerDir = join(directory, 'provider');
    const repositoryName = 'scoped-records';
    const credentials = join(providerDir, 'protected/repositories', repositoryName);
    mkdirSync(credentials, {recursive: true});
    for (const key of ['username', 'restPassword', 'password']) writeFileSync(join(credentials, key), `${key}-retained`);
    writeFileSync(join(providerDir, 'protected/ca.crt'), 'complete-supplied-bundle');
    writeFileSync(join(providerDir, 'protected/htpasswd'), 'never-export');
    const v = base(); selected(v).repositories = [{name: repositoryName}, {name: 'another'}];
    writeFileSync(join(providerDir, 'restic-connections.yaml'), JSON.stringify(declaration(v)));
    for (const [placement, consumer, explicit] of [
      ['paperless', 'paperless', false], ['records-west', 'records', false], ['not-recorded', 'external', true],
    ]) {
      if (explicit) delete v.deployments;
      else v.deployments = {[placement]: {instance: consumer, cluster: 'consumer-cluster'}};
      const values = join(directory, 'installation.yaml');
      writeFileSync(values, JSON.stringify(v));
      const consumerDir = explicit ? join(directory, 'standalone-consumer') :
        join(directory, 'clusters/consumer-cluster/applications', consumer,
          ...(consumer === placement ? [] : ['deployments', placement]));
      mkdirSync(consumerDir, {recursive: true});
      const options = {encoding: 'utf8', env: {...process.env, WORK_DIR: directory, VALUES: values,
        INSTANCE: 'restic', INSTALL_DIR: providerDir, REPOSITORY: repositoryName,
        CONSUMER_DEPLOYMENT: placement, CONSUMER_DIR: explicit ? consumerDir : ''}};
      const result = spawnSync('bash', ['-euc', script], options);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), declaration(v).backup.providers.restic.repositories[repositoryName].repository);
      assert.notEqual(spawnSync('bash', ['-euc', script], options).status, 0, 'a repeated export must not overwrite retained inputs');
      assert.deepEqual(readdirSync(join(consumerDir, 'repository')).sort(), ['ca.crt', 'password', 'restPassword', 'username']);
      for (const key of ['username', 'restPassword', 'password']) {
        assert.equal(readFileSync(join(consumerDir, 'repository', key), 'utf8'), `${key}-retained`);
      }
      assert.equal(readFileSync(join(consumerDir, 'repository/ca.crt'), 'utf8'), 'complete-supplied-bundle');
    }
    const secondCredentials = join(providerDir, 'protected/repositories/another');
    mkdirSync(secondCredentials);
    for (const key of ['username', 'restPassword', 'password']) writeFileSync(join(secondCredentials, key), `${key}-second`);
    v.deployments = Object.fromEntries(['consumer-a', 'consumer-b'].map(instance =>
      [instance, {instance, cluster: 'consumer-cluster'}]));
    const values = join(directory, 'installation.yaml');
    writeFileSync(values, JSON.stringify(v));
    for (const instance of ['consumer-a', 'consumer-b']) {
      mkdirSync(join(directory, 'clusters/consumer-cluster/applications', instance));
    }
    const sequential = spawnSync('bash', ['-euc', `
export CONSUMER_DEPLOYMENT=consumer-a REPOSITORY=scoped-records
${script}
export CONSUMER_DEPLOYMENT=consumer-b REPOSITORY=another
${script}
test -z "\${CONSUMER_DIR:-}"
`], {encoding: 'utf8', env: {...process.env, WORK_DIR: directory, VALUES: values,
      INSTANCE: 'restic', INSTALL_DIR: providerDir, CONSUMER_DIR: ''}});
    assert.equal(sequential.status, 0, sequential.stderr);
    assert.equal(readFileSync(join(directory, 'clusters/consumer-cluster/applications/consumer-a/repository/password'), 'utf8'), 'password-retained');
    assert.equal(readFileSync(join(directory, 'clusters/consumer-cluster/applications/consumer-b/repository/password'), 'utf8'), 'password-second');
  } finally { rmSync(directory, {recursive: true, force: true}); }
});
check('permanent cleanup captures the installed route before deletion without local declarations', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const capture = readme.match(/```bash\n(REMOVAL_ROUTE=[\s\S]*?)\n```/)?.[1];
  const uninstall = readme.match(/```bash\n(kubectl[^\n]+ delete resticapplication\/backup-restic[\s\S]*?)\n```/)?.[1];
  assert(capture && uninstall);
  assert(readme.indexOf(capture) < readme.indexOf(uninstall));
  const directory = mkdtempSync(join(tmpdir(), 'restic-cleanup-inputs-'));
  try {
    const values = join(directory, 'installation.yaml');
    writeFileSync(values, JSON.stringify({services: {restic: {hostname: 'replacement.example', tlsSecret: 'replacement-tls'}}}));
    for (const scenario of ['installed', 'missing-host', 'missing-tls', 'unavailable']) {
      const native = {spec: {rules: [{host: 'retired.example'}], tls: [{hosts: ['retired.example'], secretName: 'retired-tls'}]}};
      if (scenario === 'missing-host') native.spec.rules = [];
      if (scenario === 'missing-tls') native.spec.tls = [];
      const result = spawnSync('bash', ['-euc', `
kubectl() {
  case " $* " in
    *" get ingress/backup-restic -o json "*)
      [ "$SCENARIO" != unavailable ] || return 42
      printf '%s' "$NATIVE";;
    *" delete "*) printf 'DESTRUCTIVE\\n' >&2;;
  esac
}
helm() { printf 'DESTRUCTIVE\\n' >&2; }
${capture}
printf 'CAPTURE:%s|%s|%s\\n' "$DNS_HOST" "$TLS_HOST" "$TLS_SECRET"
${uninstall}
`], {encoding: 'utf8', env: {...process.env, KUBE_CONTEXT: 'retired-context', NS: 'retired-namespace',
        RELEASE: 'backup', CLAIM: 'retired-claim', INSTANCE: 'restic', INSTALL_DIR: directory, VALUES: values,
        NATIVE: JSON.stringify(native), SCENARIO: scenario, DNS_HOST: 'replacement.example', TLS_SECRET: 'replacement-tls'}});
      if (scenario === 'installed') {
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /CAPTURE:retired\.example\|retired\.example\|retired-tls/);
        assert.match(result.stderr, /DESTRUCTIVE/);
      } else {
        assert.notEqual(result.status, 0);
        assert.doesNotMatch(result.stderr, /DESTRUCTIVE/);
      }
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
