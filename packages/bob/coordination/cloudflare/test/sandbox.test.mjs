import test from 'node:test';
import assert from 'node:assert/strict';
import { exec as execCb, execFileSync } from 'node:child_process';
import { mkdtemp, realpath, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { filesFor, verify } from '../sandbox.mjs';

test('the sandbox file tool confines paths and verification captures an applicable patch including new files', async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'bob-exec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'src');
  await mkdir(source);
  await writeFile(join(source, 'file'), 'before');
  await symlink('..', join(source, 'out'));
  const git = (...args) => execFileSync('git', args, { cwd: source });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base');
  const sandbox = { exec: async command => {
    try { return { ...await promisify(execCb)(command.replaceAll('/workspace/bob', source)), exitCode: 0 }; }
    catch (error) { return { stdout: error.stdout, stderr: error.stderr, exitCode: error.code }; }
  } };
  const files = filesFor(sandbox);
  for (const name of ['../file', 'out/bad', '/tmp/x', '.git/config', 'a/.git/hooks/test']) await assert.rejects(files.write(name, 'outside'));
  await files.write('file', 'edited');
  await files.write('dir/new file', 'added');
  assert.equal(await files.read('file'), 'edited');
  assert.match(await files.list('.'), /file/);
  const result = await verify(sandbox, { VERIFY: 'test -f file' });
  assert.equal(result.exitCode, 0);
  assert.match(result.patch, /edited/);
  assert.match(result.patch, /added/);
  assert.match(result.tree, /^[a-f0-9]{40}$/);
  git('reset', '--hard', '-q');
  execFileSync('git', ['apply', '--check', '-'], { cwd: source, input: result.patch });
});

test('checkout streams the pinned archive and keeps the read token outside the sandbox', async t => {
  const { checkout } = await import('../sandbox.mjs');
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'bob-archive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'project'));
  await writeFile(join(dir, 'project', 'hello.txt'), 'source');
  const archive = execFileSync('tar', ['-czf', '-', 'project'], { cwd: dir, env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const baseRevision = 'a'.repeat(40);
  const env = { FORGE_ORIGIN: 'https://forge.example', REPOSITORY: 'owner/repo', FORGE_TOKEN: 'confidential' };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://forge.example/api/v1/repos/owner/repo/archive/' + baseRevision + '.tar.gz');
    assert.equal(options.headers.Authorization, 'token confidential');
    assert.equal(options.redirect, 'error');
    return new Response(archive);
  });
  const local = path => path.replaceAll('/workspace/bob', join(dir, 'source'));
  const sandbox = {
    writeFile: async (path, data) => { await writeFile(local(path), data); return { success: true }; },
    exec: async command => {
      assert.ok(!command.includes('confidential'));
      return { ...await promisify(execCb)(local(command)), exitCode: 0 };
    },
  };
  await checkout(sandbox, env, { workspace: { baseRevision } });
  assert.equal(await filesFor(sandbox).read('hello.txt'), 'source');
  assert.equal((await verify(sandbox, { VERIFY: 'test -f hello.txt' })).patch, '');
});
