// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const block = (heading, marker) => {
  const start = readme.indexOf(`### ${heading}\n`);
  assert.ok(start >= 0);
  const end = readme.indexOf('\n### ', start + 1);
  const section = readme.slice(start, end < 0 ? undefined : end);
  const matches = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map(m => m[1]).filter(s => s.includes(marker));
  assert.equal(matches.length, 1);
  return matches[0];
};
const run = (script, env = {}, input) => spawnSync('bash', ['-c', script], { env: { ...process.env, ...env }, encoding: 'utf8', input });
const ok = result => assert.equal(result.status, 0, result.stderr);
const put = (path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
const fixture = t => {
  const path = mkdtempSync(join(tmpdir(), 'restic-inputs-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const values = join(path, 'installation.yaml');
  const env = { INSTALL_DIR: path, VALUES: values, INSTANCE: 'backup', REPOSITORY: 'alpha' };
  put(values, JSON.stringify({ services: { backup: { repositories: [{ name: 'alpha' }, { name: 'beta' }] } },
    protectedInputs: { 'backup-alpha-password': { credential: { passEntry: 'retained/not-a-directory-convention' } } } }));
  put(join(path, 'restic-connections.yaml'), JSON.stringify({ backup: { providers: { backup: { repositories: {
    alpha: { username: 'alpha', passwordSecret: 'alpha-key' }, beta: { username: 'beta', passwordSecret: 'beta-key' },
  } } } } }));
  for (const name of ['alpha', 'beta']) {
    put(join(path, `protected/repositories/${name}/password`), `${name}-retained-encryption`);
    put(join(path, `protected/repositories/${name}/restPassword`), `${name}-retained-transport`);
  }
  return { path, values, env };
};

test('store handoff preserves explicit references and declares all repository inputs', t => {
  const { env } = fixture(t);
  const select = block('Prepare repository inputs', 'INPUT_ID=');
  const result = run(`${select}\nprintf '%s|%s|%s' "$INPUT_ID" "$INPUT_ENTRY" "$INPUT_FILE"`, env);
  ok(result);
  assert.equal(result.stdout, `backup-alpha-password|retained/not-a-directory-convention|${env.INSTALL_DIR}/protected/repositories/alpha/password`);
  const missing = run(`${select}\nprintf '%s' "$INPUT_ENTRY"`, { ...env, INPUT_KEY: 'restPassword' });
  ok(missing);
  assert.equal(missing.stdout, '');
  assert.notEqual(run(select, { ...env, INPUT_KEY: 'guess' }).status, 0);
  const required = run(`${block('Prepare repository inputs', 'REQUIRED_INPUTS=')}\nprintf '%s\\n' "\${REQUIRED_INPUTS[@]}"`, env);
  ok(required);
  assert.deepEqual(required.stdout.trim().split('\n'), ['backup-alpha-password', 'backup-alpha-rest-password', 'backup-beta-password', 'backup-beta-rest-password']);
});

test('standalone generation preserves byte format, refuses supplied files and propagates generator failure', t => {
  const { path, env } = fixture(t);
  const bin = join(path, 'bin');
  put(join(bin, 'openssl'), '#!/bin/bash\nprintf "%064d\\n" 8\nexit "${FAIL_RANDOM:-0}"\n');
  chmodSync(join(bin, 'openssl'), 0o700);
  const selected = { ...env, REPOSITORY: 'new', PATH: `${bin}:${process.env.PATH}` };
  const script = block('Prepare repository inputs', 'openssl rand');
  ok(run(script, selected));
  for (const key of ['password', 'restPassword']) {
    const bytes = readFileSync(join(path, `protected/repositories/new/${key}`));
    assert.equal(bytes.length, 64);
    assert.match(bytes.toString(), /^[0-9a-f]{64}$/);
  }
  assert.notEqual(run(script, selected).status, 0);
  assert.notEqual(run(script, { ...selected, REPOSITORY: 'failure', FAIL_RANDOM: '1' }).status, 0);
  assert.equal(existsSync(join(path, 'protected/repositories/failure/restPassword')), false);
});

test('authentication reconstruction retains selected access, survives rotation, and fails without replacing good output', t => {
  const { path, values, env } = fixture(t);
  const script = block('Reconstruct endpoint authentication', 'TEMP_AUTH=');
  const auth = join(path, 'protected/htpasswd');
  const encryption = readFileSync(join(path, 'protected/repositories/alpha/password'));
  ok(run(script, env));
  const verify = (user, password) => run('printf "%s" "$PASSWORD" | htpasswd -vi "$AUTH" "$USER"', { AUTH: auth, USER: user, PASSWORD: password });
  ok(verify('alpha', 'alpha-retained-transport'));
  ok(verify('beta', 'beta-retained-transport'));
  put(join(path, 'protected/repositories/alpha/restPassword'), '0'.repeat(64));
  ok(run(script, env));
  ok(verify('alpha', '0'.repeat(64)));
  assert.notEqual(verify('alpha', 'alpha-retained-transport').status, 0);
  ok(verify('beta', 'beta-retained-transport'));
  assert.deepEqual(readFileSync(join(path, 'protected/repositories/alpha/password')), encryption);
  const before = readFileSync(auth);
  rmSync(join(path, 'protected/repositories/beta/restPassword'));
  assert.notEqual(run(script, env).status, 0);
  assert.deepEqual(readFileSync(auth), before);
  assert.equal(readdirSync(join(path, 'protected')).filter(n => n.startsWith('htpasswd.')).length, 0);
  put(values, JSON.stringify({ services: { backup: { repositories: [] } } }));
  ok(run(script, env));
  assert.equal(readFileSync(auth).length, 0);
});

test('runtime Secret handoff reads exact retained encryption bytes without generating credentials', t => {
  const { path, env } = fixture(t);
  const bin = join(path, 'bin');
  put(join(bin, 'kubectl'), `#!/bin/bash
for arg in "$@"; do
  case "$arg" in --from-file=password=*) cat "\${arg#--from-file=password=}" >> "$CAPTURE" ;; esac
done
`);
  chmodSync(join(bin, 'kubectl'), 0o700);
  const capture = join(path, 'captured');
  const result = run(`${block('Create runtime credential copies', 'while IFS=')}\nprintf '%s' "$REPOSITORY"`, { ...env, PATH: `${bin}:${process.env.PATH}`, KUBE_CONTEXT: 'selected', NS: 'backup', CAPTURE: capture });
  ok(result);
  assert.equal(result.stdout, 'alpha', 'secondary preparation keeps its selected repository');
  assert.equal(readFileSync(capture, 'utf8'), 'alpha-retained-encryptionbeta-retained-encryption');
});
