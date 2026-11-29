// Uses the existing observation fixture and its external artifact helpers only.
import { spawn } from 'node:child_process';

export async function qualifyDrain({ k, get, shell, assert, until, namespace, name = 'primary', host }) {
  const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
  const application = `${name}-restic`;
  const client = `${name}-client`;
  const hostname = host(name);
  const directory = `/tmp/endpoint-drain-${Date.now()}`;
  const pods = get('pods', null, { record: false }).items;
  const pod = pods.find(object => object.metadata.labels?.['app.kubernetes.io/name'] === application &&
    !object.metadata.deletionTimestamp && object.status.containerStatuses?.some(container => container.name === 'https' && container.ready));
  assert('drain fixture has a ready native nginx endpoint', !!pod && !!pod.status.podIP, { namespace });
  const ip = pod.status.podIP;
  const connect = `--noproxy '*' --http1.1 --connect-to ${quote(`${hostname}:443:${ip.includes(':') ? `[${ip}]` : ip}:8443`)}`;
  const auth = '--cacert /credentials/reader/ca.crt --user "$(cat /credentials/reader/username):$(cat /credentials/reader/restPassword)"';
  const curl = `curl --silent --show-error ${connect} ${auth}`;
  const native = operation => shell(client, 'restic',
    `export RESTIC_REPOSITORY='rest:https://${hostname}/alpha/' RESTIC_PASSWORD_FILE=/credentials/reader/password; export RESTIC_REST_USERNAME="$(cat /credentials/reader/username)" RESTIC_REST_PASSWORD="$(cat /credentials/reader/restPassword)"; restic --cacert /credentials/reader/ca.crt ${operation}`, { record: false, timeout: 600000 });
  const repositoryIdentity = JSON.parse(native('cat config').stdout);
  const snapshots = JSON.parse(native('snapshots --json').stdout);
  const history = snapshots.map(snapshot => snapshot.id).sort();
  const restoreSnapshot = snapshots.sort((left, right) => Date.parse(right.time) - Date.parse(left.time))[0]?.id;
  assert('drain fixture has a complete snapshot to restore', !!restoreSnapshot);
  const expectedFiles = shell(client, 'restic', 'cd /fixture; sha256sum *', { record: false }).stdout.trim();
  const listing = shell(client, 'curl', `${curl} --fail --header 'Accept: application/vnd.x.restic.rest.v2' ${quote(`https://${hostname}/alpha/data/`)}`, { record: false });
  const packs = JSON.parse(listing.stdout).filter(object => /^[a-f0-9]{64}$/.test(object.name) &&
    Number.isSafeInteger(object.size) && object.size >= 8 * 1024 * 1024 && object.size <= 20 * 1024 * 1024);
  const pack = packs.sort((left, right) => right.size - left.size)[0];
  assert('native REST listing supplies a substantial SHA256-named pack', !!pack, { candidates: packs.length });
  const url = `https://${hostname}/alpha/data/${pack.name}`;
  // Deliberately exceed the graceful bound: ordinary stop may safely end work.
  const rate = Math.ceil(pack.size / 60);
  const clientState = () => {
    const result = shell(client, 'curl', `bytes=0; if test -f ${quote(`${directory}/pack`)}; then bytes=$(wc -c < ${quote(`${directory}/pack`)}); fi; printf 'bytes=%s\n' "$bytes"; if test -f ${quote(`${directory}/done`)}; then cat ${quote(`${directory}/done`)}; else printf 'pending=1\n'; fi`, { record: false });
    return Object.fromEntries(result.stdout.trim().split('\n').map(line => line.split('=')));
  };
  const processState = () => shell(pod.metadata.name, 'https', `
for p in /proc/[0-9]*; do
  test -r "$p/comm" || continue
  test "$(cat "$p/comm" 2>/dev/null)" = nginx || continue
  printf 'nginx '; tr '\\000' ' ' < "$p/cmdline"; printf '\\n'
done
for table in /proc/net/tcp /proc/net/tcp6; do
  while read -r slot local remote state queues timer retry uid timeout socket rest; do
    case "$local" in *:20FB) if test "$state" = 01; then printf 'accepted=%s remote=%s\\n' "$socket" "$remote"; fi;; esac
  done < "$table"
done`, { record: false, allowFailure: true });
  // Retain actual PID-1 termination before Kubernetes removes the drained Pod.
  const terminations = new Map();
  let watchBuffer = '', watchError = '';
  const watch = spawn('kubectl', ['--namespace', namespace, 'get', 'pod', pod.metadata.name, '--watch',
    '--output=jsonpath={.status.containerStatuses}{"\\n"}']);
  watch.on('error', error => { watchError = error.message; });
  watch.stderr.on('data', chunk => { watchError += chunk; });
  watch.stdout.on('data', chunk => {
    watchBuffer += chunk;
    let newline;
    while ((newline = watchBuffer.indexOf('\n')) >= 0) {
      const line = watchBuffer.slice(0, newline); watchBuffer = watchBuffer.slice(newline + 1);
      if (!line.trim()) continue;
      try {
        for (const status of JSON.parse(line)) {
          if (!status.state?.terminated || terminations.has(status.name)) continue;
          terminations.set(status.name, status.state.terminated);
          assert('native Pod termination observed', true, { container: status.name, termination: status.state.terminated });
        }
      } catch (error) { watchError = error.message; }
    }
  });
  try {
    shell(client, 'curl', `mkdir -p ${quote(directory)}; (
      set +e
      ${curl} --fail --limit-rate ${rate} --max-time 30 --output ${quote(`${directory}/pack`)} --write-out '%{http_code}\\n' ${quote(url)} > ${quote(`${directory}/http`)} 2> ${quote(`${directory}/stderr`)}
      code=$?
      printf 'exit=%s\\nhttp=%s\\nsha256=%s\\n' "$code" "$(cat ${quote(`${directory}/http`)})" "$(sha256sum ${quote(`${directory}/pack`)} | cut -d ' ' -f 1)" > ${quote(`${directory}/result`)}
      mv ${quote(`${directory}/result`)} ${quote(`${directory}/done`)}
    ) </dev/null >/dev/null 2>&1 &`, { record: false });
    const flowing = await until('native pack download is still flowing before stop', () => {
      const transfer = clientState();
      return transfer.pending === '1' && Number(transfer.bytes) >= 65536 && Number(transfer.bytes) < pack.size ? transfer : null;
    }, 8000);
    const accepted = processState();
    assert('real incomplete download has an accepted endpoint TLS socket and active nginx worker before stop', /accepted=\d+/.test(accepted.stdout) && /nginx: worker process/.test(accepted.stdout),
      { pack: pack.name, size: pack.size, bytes: Number(flowing.bytes), processes: accepted.stdout });
    const stoppedAt = Date.now();
    k(['patch', 'resticapplication', application, '--type=merge', '-p', JSON.stringify({ spec: { running: false } })]);
    const stopping = await until('controller withdraws Service access while actual drainage is pending', () => {
      const object = get('resticapplication', application, { record: false });
      const service = get('service', application, { record: false });
      return object.status?.state === 'Stopping' && object.status.observedGeneration === object.metadata.generation &&
        service.spec.selector?.['restic.bartl.sh/application'] === `stopped-${object.metadata.uid}` ? object : null;
    }, 10000);
    assert('current-generation Stopped is not claimed during an incomplete transfer',
      clientState().pending === '1' && !stopping.status.conditions?.some(condition =>
        condition.type === 'Stopped' && condition.status === 'True' && condition.observedGeneration === stopping.metadata.generation));
    let gracefulObservedAt;
    const refused = await until('controller termination refuses a new direct PodIP connection during native drain', () => {
      const probe = shell(client, 'curl', `${curl} --connect-timeout 1 --max-time 1 --output /dev/null ${quote(url)}`, { record: false, allowFailure: true, timeout: 5000 });
      if (probe.status !== 7) return null;
      const transfer = clientState();
      const processes = processState();
      assert('new direct connection refused while prior download and graceful nginx worker remain active',
        transfer.pending === '1' && Number(transfer.bytes) > Number(flowing.bytes) && Number(transfer.bytes) < pack.size &&
          /worker process is shutting down/.test(processes.stdout),
        { curlExit: probe.status, bytes: Number(transfer.bytes), size: pack.size, processes: processes.stdout, sinceStopMs: Date.now() - stoppedAt });
      gracefulObservedAt = Date.now();
      return { transfer, processes };
    }, 10000);
    assert('controller withdraws Service access and endpoint replica intent before drainage completes',
      get('deployment', application, { record: false }).spec.replicas === 0 &&
      get('service', application, { record: false }).spec.selector?.['restic.bartl.sh/application'] === `stopped-${stopping.metadata.uid}`,
      { podIP: ip, bytesAtRefusal: Number(refused.transfer.bytes) });
    const completed = await until('slow transfer ends with an explicit client outcome', () => {
      const transfer = clientState();
      return transfer.pending !== '1' ? transfer : null;
    }, Math.max(1000, 35000 - (Date.now() - stoppedAt)));
    assert('interrupted transfer is not reported as a successful complete download', completed.exit !== '0' &&
      Number(completed.bytes) > 0 && Number(completed.bytes) < pack.size && completed.sha256 !== pack.name,
      { curlExit: completed.exit, http: completed.http, pack: pack.name, expectedBytes: pack.size,
        actualBytes: Number(completed.bytes), sha256: completed.sha256, elapsedMs: Date.now() - stoppedAt });
    const stopped = await until('drain fixture reaches current-generation Stopped', () => {
      const object = get('resticapplication', application, { record: false });
      return object.spec.running === false && object.status?.state === 'Stopped' && object.status.observedGeneration === object.metadata.generation &&
        object.status.conditions?.some(condition => condition.type === 'Stopped' && condition.status === 'True' &&
          condition.observedGeneration === object.metadata.generation) ? object : null;
    }, Math.max(1000, 50000 - (Date.now() - stoppedAt)));
    await until('actual native terminations retained from Pod watch', () => ['https', 'repository', 'writer'].every(name => terminations.has(name)), 5000);
    const termination = terminations.get('https');
    const exitAfterStopMs = Date.parse(termination.finishedAt) - stoppedAt;
    assert('actual worker handles image stop signal without Go fatal exit or PID-1 forced kill', termination.exitCode === 1 &&
      !termination.signal && Date.parse(termination.finishedAt) - gracefulObservedAt < 21000,
      { termination, stopToExitMs: exitAfterStopMs, gracefulObservedToExitMs: Date.parse(termination.finishedAt) - gracefulObservedAt,
        watchError, nativeContainerTerminations: Object.fromEntries(terminations) });
    const deployment = get('deployment', application, { record: false });
    const replicasets = get('replicasets', null, { record: false }).items.filter(object =>
      object.metadata.ownerReferences?.some(owner => owner.uid === deployment.metadata.uid));
    assert('controller acknowledges fully drained endpoint while durable stopped intent remains false',
      stopped.spec.running === false && deployment.spec.replicas === 0 && (deployment.status?.replicas || 0) === 0 &&
      replicasets.every(object => object.spec.replicas === 0 && (object.status?.replicas || 0) === 0) &&
      !get('pods', null, { record: false }).items.some(object => object.metadata.labels?.['app.kubernetes.io/name'] === application),
      { generation: stopped.metadata.generation });
    assert('all native endpoint components have confirmed terminal status',
      ['https', 'repository', 'writer'].every(name => terminations.has(name)),
      { nativeContainerTerminations: Object.fromEntries(terminations), stopToDrainMs: Date.now() - stoppedAt });
    k(['patch', 'resticapplication', application, '--type=merge', '-p', JSON.stringify({ spec: { running: true } })]);
    await until('ordinary restart preserves current-generation Ready', () => {
      const object = get('resticapplication', application, { record: false });
      return object.status?.state === 'Ready' && object.status.observedGeneration === object.metadata.generation;
    }, 180000);
    assert('repository identity and complete snapshot history survive interrupted transfer and stop',
      JSON.stringify(JSON.parse(native('cat config').stdout)) === JSON.stringify(repositoryIdentity) &&
      JSON.stringify(JSON.parse(native('snapshots --json').stdout).map(snapshot => snapshot.id).sort()) === JSON.stringify(history),
      { repositoryID: repositoryIdentity.id, snapshotIDs: history });
    native('check --read-data');
    assert('native full-data integrity check succeeds after ordinary restart', true);
    const restoreDirectory = `/restore-drain-${Date.now()}`;
    native(`--no-cache restore ${restoreSnapshot} --target ${restoreDirectory}`);
    const restoredFiles = shell(client, 'restic', `cd ${restoreDirectory}/fixture; sha256sum *`, { record: false }).stdout.trim();
    assert('full native restore after interrupted transfer preserves every fixture file',
      restoredFiles === expectedFiles, { snapshot: restoreSnapshot, hashes: restoredFiles });
    k(['patch', 'resticapplication', application, '--type=merge', '-p', JSON.stringify({ spec: { running: false } })]);
    await until('final ordinary stop acknowledges current-generation Stopped', () => {
      const object = get('resticapplication', application, { record: false });
      return object.status?.state === 'Stopped' && object.status.observedGeneration === object.metadata.generation &&
        object.status.conditions?.some(condition => condition.type === 'Stopped' && condition.status === 'True' &&
          condition.observedGeneration === object.metadata.generation);
    }, 180000);
  } finally {
    watch.kill();
  }
}
