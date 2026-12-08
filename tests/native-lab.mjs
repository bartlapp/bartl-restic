#!/usr/bin/env node
// Run on the explicitly authorized disposable Linux lab, after the README install.
// This exercises existing synthetic alpha/beta repositories; it provisions no infrastructure.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn, spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {createHash, randomBytes} from 'node:crypto';

const required = name => { const value = process.env[name]; assert(value, `Supply ${name}`); return value; };
assert.equal(process.platform, 'linux', 'Live checks run on the disposable lab, not the workstation');
assert.equal(required('BARTL_RESTIC_LAB'), 'hetzner');
assert.equal(required('BARTL_RESTIC_DISPOSABLE'), 'yes');
const kubeconfig = resolve(required('KUBECONFIG'));
const context = required('BARTL_RESTIC_CONTEXT');
const namespace = required('BARTL_RESTIC_NAMESPACE');
const application = required('BARTL_RESTIC_APPLICATION');
const hostname = required('BARTL_RESTIC_HOST');
const chart = resolve(required('BARTL_RESTIC_CHART'));
const release = required('BARTL_RESTIC_RELEASE');
const inputs = resolve(required('BARTL_RESTIC_INPUTS'));
const caFile = resolve(required('CLIENT_CA_BUNDLE'));
const tlsSecret = required('BARTL_RESTIC_TLS_SECRET');
const nativeImage = 'docker.io/restic/restic:0.19.1@sha256:08916bcda4a4435f9d9828ebb4e91bb7ada3d2c8a53699788930e0ae1bd4fa67';
const client = 'native-restic-probe';
const runTag = 'native-lab-'+randomBytes(6).toString('hex');
const kargs = ['--kubeconfig', kubeconfig, '--context', context, '-n', namespace];
const q = value => `'${String(value).replaceAll("'", "'\\''")}'`;
function run(binary, args, {input, failure = false, timeout = 600000} = {}) {
  const r = spawnSync(binary, args, {input, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024});
  if (!failure) assert.equal(r.status, 0, `${binary} failed: ${r.error?.message || r.stderr}`);
  return {code: r.status, stdout: r.stdout || '', stderr: r.stderr || ''};
}
const k = (args, options) => run('kubectl', [...kargs, ...args], options);
const get = (kind, name) => JSON.parse(k(['get', kind, ...(name ? [name] : []), '-o', 'json']).stdout);
const create = object => k(['create', '-f', '-'], {input: JSON.stringify(object)});
const helm = (args, options) => run('helm', [...args, '--kubeconfig', kubeconfig, '--kube-context', context, '-n', namespace], options);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(description, check, timeout = 600000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const result = check(); if (result) return result; await sleep(1000); }
  throw Error(`Timed out: ${description}`);
}
function pass(name) { console.log(`PASS ${name}`); }
const exec = (container, script, options) => k(['exec', client, '-c', container, '--', '/bin/sh', '-ec', script], options);
const credentialEnv = repo => `export RESTIC_REPOSITORY=${q(`rest:https://${hostname}/${repo}/`)} RESTIC_PASSWORD_FILE=/credentials/${repo}/password; export RESTIC_REST_USERNAME="$(cat /credentials/${repo}/username)" RESTIC_REST_PASSWORD="$(cat /credentials/${repo}/restPassword)";`;
const restic = (repo, command, options) => exec('restic', `${credentialEnv(repo)} restic --cacert /ca/ca.crt ${command}`, options);
const curl = (repo, args, path, options) => exec('curl', `curl --noproxy '*' --http1.1 --silent --show-error --cacert /ca/ca.crt --user "$(cat /credentials/${repo}/username):$(cat /credentials/${repo}/restPassword)" ${args} ${q(`https://${hostname}${path}`)}`, options);
const points = repo => JSON.parse(restic(repo, 'snapshots --json').stdout);
async function state(expected) {
  return until(`current ${expected}`, () => {
    const a = get('resticapplication', application);
    if (expected === 'Ready' && a.status?.state === 'Failed') throw Error(`Native lifecycle failed: ${a.status.reason}`);
    return a.status?.conditions?.some(c => c.type === expected && c.status === 'True' && c.observedGeneration === a.metadata.generation) && a.status.observedGeneration === a.metadata.generation ? a : null;
  });
}
async function running(value) {
  k(['patch', 'resticapplication', application, '--type=merge', '-p', JSON.stringify({spec:{running:value}})]);
  await state(value ? 'Ready' : 'Stopped');
}
const endpointPods = () => get('pods', '').items.filter(p => p.metadata.labels?.['app.kubernetes.io/name'] === application && !['Succeeded', 'Failed'].includes(p.status.phase));
async function stopped() {
  await running(false);
  await until('actual endpoint termination', () => endpointPods().length === 0);
  const slices = get('endpointslices', '').items.filter(x => x.metadata.labels?.['kubernetes.io/service-name'] === application);
  assert(!slices.some(x => x.endpoints?.some(e => e.conditions?.ready !== false)));
}
function serial(pem) {
  return run('openssl', ['x509', '-noout', '-serial'], {input: pem}).stdout.trim();
}
function endpointSerial() {
  const r = run('openssl', ['s_client', '-connect', `${hostname}:443`, '-servername', hostname,
    '-verify_hostname', hostname, '-verify_return_error', '-CAfile', caFile], {input: '', timeout: 15000});
  return serial(r.stdout);
}
async function renew() {
  const old = serial(Buffer.from(get('secret', tlsSecret).data['tls.crt'], 'base64'));
  run('cmctl', ['renew', tlsSecret, '--kubeconfig', kubeconfig, '--context', context, '-n', namespace]);
  const next = await until('new certificate issued', () => {
    const s = serial(Buffer.from(get('secret', tlsSecret).data['tls.crt'], 'base64'));
    return s !== old && s;
  });
  await until('actual HTTPS certificate adoption', () => endpointSerial() === next);
  return next;
}
let transfer;
function startTransfer(pack, label) {
  exec('curl', `rm -f /work/${label}.headers /work/${label}.pack`);
  const script = `curl --noproxy '*' --http1.1 --silent --show-error --fail --limit-rate 32k --cacert /ca/ca.crt --user "$(cat /credentials/alpha/username):$(cat /credentials/alpha/restPassword)" --dump-header /work/${label}.headers --output /work/${label}.pack ${q(`https://${hostname}/alpha/data/${pack}`)}`;
  const child = spawn('kubectl', [...kargs, 'exec', client, '-c', 'curl', '--', '/bin/sh', '-ec', script], {stdio:['ignore','pipe','pipe']});
  let error = ''; child.stderr.on('data', b => { error += b; }); child.stdout.resume();
  const result = {child, ended:false, promise:null};
  result.promise = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', code => { result.ended = true; resolve({code, error}); });
  });
  transfer = result;
  return result;
}
async function transferActive(t, label) {
  await until('real active HTTP transfer', () => !t.ended && exec('curl', `test -s /work/${label}.pack && grep -q '200 OK' /work/${label}.headers`, {failure:true}).code === 0);
}
async function maintenance(script) {
  await stopped();
  const a = get('resticapplication', application);
  const key = a.spec.repositories.find(r => r.name === 'alpha').passwordSecret;
  const name = 'restic-maintenance';
  const overrides = {spec:{automountServiceAccountToken:false, containers:[{name,volumeMounts:[
    {name:'data',mountPath:'/data'},{name:'key',mountPath:'/key',readOnly:true}]}],
    volumes:[{name:'data',persistentVolumeClaim:{claimName:a.spec.existingClaim}},{name:'key',secret:{secretName:key}}]}};
  const result = k(['run', name, '--image='+nativeImage, '--restart=Never', '--rm', '-i',
    '--override-type=strategic', '--overrides='+JSON.stringify(overrides),
    '--env=RESTIC_REPOSITORY=/data/alpha', '--env=RESTIC_PASSWORD_FILE=/key/password',
    '--command', '--', '/bin/sh', '-ec', script], {timeout:1800000});
  k(['wait', 'pod/'+name, '--for=delete', '--timeout=5m']);
  await state('Stopped');
  return result;
}

const owned = [];
let restoreSubjects;
try {
  assert.equal(get('namespace', 'kube-system').metadata.uid, required('BARTL_RESTIC_CLUSTER_UID'), 'Wrong cluster');
  const initial = await state('Ready');
  assert.equal(initial.spec.running, true);
  assert(initial.spec.repositories.some(r => r.name === 'alpha') && initial.spec.repositories.some(r => r.name === 'beta'));
  const ca = readFileSync(caFile, 'utf8');
  for (const repo of ['alpha','beta']) {
    assert.equal(readFileSync(join(inputs, repo, 'username'), 'utf8').trim(), repo);
    const name = `${client}-${repo}`;
    k(['create', 'secret', 'generic', name, '--from-file='+join(inputs, repo)]); owned.push(['secret',name]);
  }
  create({apiVersion:'v1',kind:'Secret',metadata:{name:client+'-ca'},stringData:{'ca.crt':ca}}); owned.push(['secret',client+'-ca']);
  const mounts = ['alpha','beta'].map(repo => ({name:repo,mountPath:'/credentials/'+repo,readOnly:true}));
  mounts.push({name:'ca',mountPath:'/ca',readOnly:true},{name:'work',mountPath:'/work'});
  create({apiVersion:'v1',kind:'Pod',metadata:{name:client},spec:{automountServiceAccountToken:false,restartPolicy:'Never',
    containers:[{name:'restic',image:nativeImage},{name:'curl',image:'docker.io/curlimages/curl:8.12.1'}].map(c=>({...c,command:['/bin/sh','-ec','while :; do sleep 3600; done'],securityContext:{runAsUser:0},volumeMounts:mounts})),
    volumes:[...['alpha','beta'].map(repo=>({name:repo,secret:{secretName:client+'-'+repo}})),{name:'ca',secret:{secretName:client+'-ca'}},{name:'work',emptyDir:{}}]}}); owned.push(['pod',client]);
  k(['wait','pod/'+client,'--for=condition=Ready','--timeout=5m']);
  assert.equal(curl('alpha','--output /dev/null --write-out "%{http_code}"','/alpha/config').stdout,'200');
  for (const [repo,path] of [['alpha','/beta/config'],['beta','/alpha/config']]) {
    assert.equal(curl(repo,'--output /dev/null --write-out "%{http_code}"',path).stdout,'401');
  }
  assert.equal(exec('curl', `curl --silent --show-error --cacert /ca/ca.crt --user alpha:wrong --output /dev/null --write-out '%{http_code}' ${q(`https://${hostname}/alpha/config`)}`).stdout,'401');
  pass('native authentication and cross-repository isolation');

  const lockBody = 'native lock permission probe\n';
  const lock = createHash('sha256').update(lockBody).digest('hex');
  exec('curl', `printf %s ${q(lockBody)} > /work/lock`);
  for (const method of ['POST','DELETE']) assert.equal(curl('alpha',`-X ${method} ${method==='POST'?'--data-binary @/work/lock':''} --output /dev/null --write-out '%{http_code}'`,`/alpha/locks/${lock}`).stdout,'200');
  exec('restic','mkdir /work/input; dd if=/dev/urandom of=/work/input/payload bs=1048576 count=64');
  restic('alpha', `backup /work/input --host native-lab --tag ${runTag}-retained`);
  const kept = points('alpha').find(s=>s.tags?.includes(runTag+'-retained'));
  assert(kept);
  restic('alpha', `restore ${kept.id} --target /work/restore`);
  exec('restic','cmp /work/input/payload /work/restore/work/input/payload');
  assert.equal(restic('alpha','list locks').stdout.trim(),'');
  const packs = JSON.parse(curl('alpha', "--fail --header 'Accept: application/vnd.x.restic.rest.v2'", '/alpha/data/').stdout);
  const transferPack = packs.filter(p=>/^[a-f0-9]{64}$/.test(p.name) && p.size >= 8*1024*1024).sort((a,b)=>a.size-b.size)[0];
  assert(transferPack, 'Need a substantial native pack for active-transfer checks');
  const pack = transferPack.name;
  assert.match(pack,/^[a-f0-9]{64}$/);
  for (const path of [`/alpha/data/${pack}`,`/alpha/snapshots/${kept.id}`,'/alpha/config']) {
    assert.equal(curl('alpha',"-X DELETE --output /dev/null --write-out '%{http_code}'",path).stdout,'403');
    assert.equal(curl('alpha',"-X POST --data-binary @/work/lock --output /dev/null --write-out '%{http_code}'",path).stdout,'403');
  }
  pass('backup, byte-correct recovery, native locks and append-only contents');

  const backend = endpointPods()[0];
  assert(backend);
  const denied = exec('curl',`curl --noproxy '*' --silent --connect-timeout 3 --max-time 5 http://${backend.status.podIP}:8000/alpha/config`,{failure:true,timeout:15000});
  assert.notEqual(denied.code,0,'ordinary Pod reached backend despite NetworkPolicy');
  const ingress = JSON.parse(run('kubectl',[...kargs,'-n','kube-system','get','pods','-l','app.kubernetes.io/name=traefik','-o','json']).stdout).items.find(p=>p.status.phase==='Running');
  assert(ingress);
  // The trusted ingress path must still hit native authentication, not an open backend.
  const direct = run('kubectl',[...kargs,'-n','kube-system','exec',ingress.metadata.name,'--','wget','-S','-O','-',`http://${backend.status.podIP}:8000/alpha/config`],{failure:true,timeout:15000});
  assert.match(direct.stderr,/401/);
  pass('backend NetworkPolicy and native authentication on the admitted ingress path');

  let phaseError;
  await test('certificate renewal and transfer drainage', async () => {
  try {
  const identity = get('resticapplication',application).status.operation;
  const t = startTransfer(pack,'renewal'); await transferActive(t,'renewal');
  await renew();
  assert(!t.ended,'transfer completed before certificate adoption; repeat with a larger native pack');
  assert.deepEqual(get('resticapplication',application).status.operation,identity);
  assert.equal(endpointPods()[0].metadata.uid,backend.metadata.uid);
  const outcome = await t.promise; assert.equal(outcome.code,0,outcome.error);
  assert.equal(exec('curl','sha256sum /work/renewal.pack').stdout.split(/\s+/)[0],pack);
  transfer = null;
  pass('certificate renewed and adopted during an uninterrupted byte-verified transfer');
  await stopped(); await renew();
  assert.equal(get('resticapplication',application).spec.running,false);
  assert.equal(endpointPods().length,0);
  pass('renewal preserves intentional stop');
  await running(true);

  const draining = startTransfer(pack,'drain'); await transferActive(draining,'drain');
  await stopped();
  const drained = await draining.promise;
  assert.notEqual(drained.code,0,'incomplete transfer incorrectly succeeded after endpoint termination');
  transfer = null;
  assert.notEqual(curl('alpha','--fail --max-time 10','/alpha/config',{failure:true}).code,0);
  pass('actual native process termination and access withdrawal during transfer');
  await running(true);
  } catch (error) {
    phaseError = error;
    throw error;
  }
  });
  if (phaseError) throw phaseError;

  await test('observation and native maintenance', async () => {
  await state('Ready');

  const bindingName = application+'-controller';
  restoreSubjects = get('rolebinding',bindingName).subjects;
  k(['patch','rolebinding',bindingName,'--type=merge','-p','{"subjects":[]}']);
  await until('controller actually denied observation',()=> /forbidden/i.test(k(['logs','deployment/'+bindingName,'--tail=30'],{failure:true}).stdout));
  const before = endpointPods()[0];
  const count = before.status.containerStatuses.find(s=>s.name==='rest-server').restartCount;
  // Signal namespace PID 1 from the host runtime, not from inside its namespace.
  const containerID = before.status.containerStatuses.find(s=>s.name==='rest-server').containerID;
  assert.match(containerID, /^containerd:\/\/[a-f0-9]+$/);
  run('crictl', ['--runtime-endpoint', 'unix:///run/k3s/containerd/containerd.sock',
    'stop', '--timeout', '1', containerID.slice('containerd://'.length)]);
  await until('native container restart without controller observation',()=>{
    const p=get('pod',before.metadata.name); const s=p.status.containerStatuses?.find(s=>s.name==='rest-server');
    return s?.ready && s.restartCount>count;
  });
  // Pod readiness precedes EndpointSlice and ingress convergence.
  await until('authenticated ingress after native restart', () =>
    curl('alpha','--max-time 10 --output /dev/null --write-out "%{http_code}"','/alpha/config',{failure:true}).stdout === '200');
  k(['patch','resticapplication',application,'--type=merge','-p','{"spec":{"running":false}}']);
  const pending=get('resticapplication',application);
  assert.notEqual(pending.status.observedGeneration,pending.metadata.generation);
  k(['patch','rolebinding',bindingName,'--type=merge','-p',JSON.stringify({subjects:restoreSubjects})]); restoreSubjects=null;
  await state('Stopped'); assert.equal(endpointPods().length,0);
  pass('native restart under actual observation denial; restored controller drains pending stop');
  await running(true);

  exec('restic',"printf 'disposable point\n' > /work/input/marker");
  restic('alpha',`backup /work/input --host native-lab --tag ${runTag}-disposable`);
  const disposable=points('alpha').find(s=>s.tags?.includes(runTag+'-disposable'));
  assert(disposable && disposable.id!==kept.id);
  assert.notEqual(restic('alpha',`forget ${disposable.id}`,{failure:true}).code,0);
  assert(points('alpha').some(s=>s.id===disposable.id));
  const m=await maintenance(`restic check --read-data; restic forget --prune ${disposable.id}; restic list snapshots; restic check`);
  assert(m.stdout.includes(kept.id),'retained snapshot missing from native inventory');
  await running(true);
  assert(!points('alpha').some(s=>s.id===disposable.id));
  assert(points('alpha').some(s=>s.id===kept.id));
  restic('alpha',`restore ${kept.id} --target /work/after-maintenance`);
  exec('restic','cmp /work/input/payload /work/after-maintenance/work/input/payload');
  pass('separate protected filesystem maintenance and retained-point recovery');

  const repositoryID = JSON.parse(restic('alpha','cat config').stdout).id;
  const original = get('resticapplication',application);
  const claimUID = get('pvc',original.spec.existingClaim).metadata.uid;
  const values = helm(['get','values',release,'--all','-o','json']).stdout;
  await stopped();
  k(['delete','resticapplication',application,'--wait=true','--timeout=5m']);
  helm(['uninstall',release,'--wait','--timeout=5m']);
  assert.equal(get('pvc',original.spec.existingClaim).metadata.uid,claimUID);
  const rendered = helm(['template',release,chart,'-f','-','--show-only','templates/application.yaml'],{input:values}).stdout;
  const fresh = JSON.parse(run('yq',['-o=json','.'],{input:rendered}).stdout);
  fresh.metadata.namespace=namespace;
  fresh.metadata.labels={...fresh.metadata.labels,'app.kubernetes.io/managed-by':'Helm'};
  fresh.metadata.annotations={...fresh.metadata.annotations,'meta.helm.sh/release-name':release,'meta.helm.sh/release-namespace':namespace};
  fresh.spec.running=false;
  create(fresh);
  helm(['install',release,chart,'--server-side=false','-f','-','--wait=legacy','--timeout=5m'],{input:values});
  await state('Stopped'); assert.equal(endpointPods().length,0);
  await running(true);
  assert.notEqual(get('resticapplication',application).metadata.uid,original.metadata.uid);
  assert.equal(JSON.parse(restic('alpha','cat config').stdout).id,repositoryID);
  restic('alpha',`restore ${kept.id} --target /work/reinstalled`);
  exec('restic','cmp /work/input/payload /work/reinstalled/work/input/payload');
  restic('alpha',`backup /work/input --host native-lab --tag ${runTag}-after-reinstall`);
  assert(points('alpha').some(s=>s.tags?.includes(runTag+'-after-reinstall')));
  pass('confirmed removal, retained-state reinstall, old-point recovery and new backup');
  await stopped();
  });
} finally {
  if (restoreSubjects) k(['patch','rolebinding',application+'-controller','--type=merge','-p',JSON.stringify({subjects:restoreSubjects})],{failure:true});
  if (transfer && !transfer.ended) transfer.child.kill('SIGTERM');
  for (const [kind,name] of owned.reverse()) k(['delete',kind,name,'--wait=true','--timeout=3m'],{failure:true});
}
