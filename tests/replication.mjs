#!/usr/bin/env node
// After README installation of primary and secondary alpha repositories and a suspended copy.
// Operates only the explicitly selected disposable lab; emits results, not evidence archives.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {randomBytes} from 'node:crypto';
const required = name => { const v=process.env[name]; assert(v,`Supply ${name}`); return v; };
assert.equal(process.platform,'linux');
assert.equal(required('BARTL_RESTIC_LAB'),'hetzner');
assert.equal(required('BARTL_RESTIC_DISPOSABLE'),'yes');
const base=['--kubeconfig',resolve(required('KUBECONFIG')),'--context',required('BARTL_RESTIC_CONTEXT')];
const ns=required('BARTL_RESTIC_NAMESPACE'), app=required('BARTL_RESTIC_APPLICATION');
const secondaryNS=required('BARTL_RESTIC_SECONDARY_NAMESPACE'), secondaryApp=required('BARTL_RESTIC_SECONDARY_APPLICATION');
const host=required('BARTL_RESTIC_HOST'), secondaryHost=required('BARTL_RESTIC_SECONDARY_HOST');
const inputs=resolve(required('BARTL_RESTIC_INPUTS')), secondaryInputs=resolve(required('BARTL_RESTIC_SECONDARY_INPUTS'));
const copyName=required('BARTL_RESTIC_COPY');
const ca=readFileSync(resolve(required('CLIENT_CA_BUNDLE')),'utf8');
const image='docker.io/restic/restic:0.19.1@sha256:08916bcda4a4435f9d9828ebb4e91bb7ada3d2c8a53699788930e0ae1bd4fa67';
const client='native-copy-probe', objects=[];
const runTag='native-copy-'+randomBytes(6).toString('hex');
const q=v=>`'${String(v).replaceAll("'","'\\''")}'`;
function k(namespace,args,{input,failure=false}={}) {
 const r=spawnSync('kubectl',[...base,'-n',namespace,...args],{input,encoding:'utf8',timeout:600000,maxBuffer:8*1024*1024});
 if(!failure) assert.equal(r.status,0,r.error?.message||r.stderr);
 return {code:r.status,stdout:r.stdout||'',stderr:r.stderr||''};
}
const get=(namespace,kind,name)=>JSON.parse(k(namespace,['get',kind,...(name?[name]:[]),'-o','json']).stdout);
const create=(namespace,o)=>k(namespace,['create','-f','-'],{input:JSON.stringify(o)});
const exec=(script,options)=>k(ns,['exec',client,'--','/bin/sh','-ec',script],options);
const restic=(side,command)=>exec(`export RESTIC_REPOSITORY=${q(`rest:https://${side==='primary'?host:secondaryHost}/alpha/`)} RESTIC_PASSWORD_FILE=/credentials/${side}/password; export RESTIC_REST_USERNAME="$(cat /credentials/${side}/username)" RESTIC_REST_PASSWORD="$(cat /credentials/${side}/restPassword)"; restic --cacert /ca/ca.crt ${command}`);
const points=side=>JSON.parse(restic(side,'snapshots --json').stdout);
async function until(description,check) { const end=Date.now()+600000; while(Date.now()<end) {const v=check();if(v)return v;await new Promise(r=>setTimeout(r,1000));} throw Error('Timed out: '+description); }
async function state(namespace,name,expected) {
 return until(expected,()=>{const a=get(namespace,'resticapplication',name);return a.status?.observedGeneration===a.metadata.generation && a.status?.conditions?.some(c=>c.type===expected&&c.status==='True'&&c.observedGeneration===a.metadata.generation);});
}
async function copy(label) {
 const name=`native-copy-${label}`;
 k(ns,['create','job',name,'--from=cronjob/'+app+'-copy-'+copyName]);objects.push(['job',name]);
 await until('native copy terminal result',()=>{const j=get(ns,'job',name);const failed=j.status?.conditions?.some(c=>c.type==='Failed'&&c.status==='True');if(failed)throw Error(k(ns,['logs','job/'+name]).stdout);return j.status?.conditions?.some(c=>c.type==='Complete'&&c.status==='True');});
}
let restoredCredential;
function restoreTransportCredential() {
 if (!restoredCredential) return;
 const current=get(ns,'secret',restoredCredential.name);
 current.data.restPassword=restoredCredential.restPassword;
 // kubectl replace supports stdin directly; patch-file reopens a path and
 // cannot reopen Node's Unix-socket stdin as /dev/stdin on Linux.
 k(ns,['replace','-f','-'],{input:JSON.stringify(current)});
 restoredCredential=null;
}
try {
 assert.equal(get(ns,'namespace','kube-system').metadata.uid,required('BARTL_RESTIC_CLUSTER_UID'));
 await state(ns,app,'Ready'); await state(secondaryNS,secondaryApp,'Ready');
 const a=get(ns,'resticapplication',app), b=get(secondaryNS,'resticapplication',secondaryApp);
 const sourceClaim=get(ns,'pvc',a.spec.existingClaim), targetClaim=get(secondaryNS,'pvc',b.spec.existingClaim);
 assert.notEqual(sourceClaim.metadata.uid,targetClaim.metadata.uid);assert.notEqual(sourceClaim.spec.volumeName,targetClaim.spec.volumeName);
 const route=a.spec.replication.find(c=>c.name===copyName);
 assert(route && route.repository==='alpha' && route.destination.host===secondaryHost && route.destination.repository==='alpha');
 assert.equal(route.suspend,true,'Suspend automatic copies for this deliberate regression');
 for(const [side,dir] of [['primary',inputs],['secondary',secondaryInputs]]) {
  assert.equal(readFileSync(join(dir,'alpha','username'),'utf8').trim(),'alpha');
  k(ns,['create','secret','generic',client+'-'+side,'--from-file='+join(dir,'alpha')]);objects.push(['secret',client+'-'+side]);
 }
 create(ns,{apiVersion:'v1',kind:'Secret',metadata:{name:client+'-ca'},stringData:{'ca.crt':ca}});objects.push(['secret',client+'-ca']);
 create(ns,{apiVersion:'v1',kind:'Pod',metadata:{name:client},spec:{automountServiceAccountToken:false,restartPolicy:'Never',containers:[{name:'restic',image,command:['/bin/sh','-ec','while :; do sleep 3600; done'],volumeMounts:[...['primary','secondary'].map(side=>({name:side,mountPath:'/credentials/'+side,readOnly:true})),{name:'ca',mountPath:'/ca',readOnly:true}]}],volumes:[...['primary','secondary'].map(side=>({name:side,secret:{secretName:client+'-'+side}})),{name:'ca',secret:{secretName:client+'-ca'}}]}});objects.push(['pod',client]);
 k(ns,['wait','pod/'+client,'--for=condition=Ready','--timeout=5m']);
 const configs=Object.fromEntries(['primary','secondary'].map(side=>[side,JSON.parse(restic(side,'cat config').stdout)]));
 assert.notEqual(configs.primary.id,configs.secondary.id);assert.equal(configs.primary.chunker_polynomial,configs.secondary.chunker_polynomial);
 exec('mkdir /fixture; dd if=/dev/urandom of=/fixture/payload bs=1048576 count=8');
 const expected=exec('sha256sum /fixture/payload').stdout.split(/\s+/)[0];
 restic('primary',`backup /fixture --host native-copy --tag ${runTag}`);
 const source=points('primary').find(s=>s.tags?.includes(runTag));assert(source);
 await copy('first');
 const destination=points('secondary').find(s=>s.original===(source.original||source.id)&&s.tree===source.tree&&s.time===source.time);assert(destination);
 const ids=points('secondary').map(s=>s.id).sort();await copy('repeat');assert.deepEqual(points('secondary').map(s=>s.id).sort(),ids);
 console.log('PASS native append-only copy, independent keys, shared chunker parameters and idempotence');
 // A failed destination credential must be a failed copy, never an empty destination.
 const secretName=route.destination.credentialsSecret;
 const before=get(ns,'secret',secretName);
 restoredCredential={name:secretName,restPassword:before.data.restPassword};
 before.data.restPassword=Buffer.from('deliberately-wrong-test-password').toString('base64');
 k(ns,['replace','-f','-'],{input:JSON.stringify(before)});
 const failed='native-copy-wrong';k(ns,['create','job',failed,'--from=cronjob/'+app+'-copy-'+copyName]);objects.push(['job',failed]);
 await until('failed authenticated copy',()=>get(ns,'job',failed).status?.conditions?.some(c=>c.type==='Failed'&&c.status==='True'));
 assert.match(k(ns,['logs','job/'+failed]).stdout,/401|unauthorized|authentication/i);
 // Restore through stdin; credential values never appear in arguments.
 restoreTransportCredential();
 assert.deepEqual(points('secondary').map(s=>s.id).sort(),ids);
 k(ns,['patch','resticapplication',app,'--type=merge','-p','{"spec":{"running":false}}']);await state(ns,app,'Stopped');
 restic('secondary',`--no-cache restore ${destination.id} --target /restored`);
 assert.equal(exec('sha256sum /restored/fixture/payload').stdout.split(/\s+/)[0],expected);
 console.log('PASS failed transport authentication preserves history; secondary recovery needs no primary endpoint');
} finally {
 try { restoreTransportCredential(); }
 finally {
  for(const [kind,name] of objects.reverse()) k(ns,['delete',kind,name,'--cascade=foreground','--wait=true','--timeout=3m'],{failure:true});
 }
}
