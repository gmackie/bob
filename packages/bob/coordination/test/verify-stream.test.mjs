import test from 'node:test';
import assert from 'node:assert/strict';
import { runVerify } from '../runtime/verify-stream.mjs';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('mirrors progress during Verify, excludes credentials and keeps the collector exit code on upload failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bob-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'verify-ci.mjs'),
    config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ repositoryId: 'repo', scopeId: 'suite' }));
  writeFileSync(
    script,
    `
 if(process.env.BOB_VERIFY_STREAM_TOKEN) process.exit(88);
 console.log('not for viewers');
 console.log('PASS test.ts');
 console.error('FAIL token=secret');
 setTimeout(()=>{console.log('not ok 5 - fails');process.exitCode=7},200);
 `,
  );
  const frames = [],
    redirects = [];
  const code = await runVerify(
    [script, 'run', '--config', config, '--revision', 'a'.repeat(40), '--run-id', 'ci-1', '--', 'test'],
    {
      env: {
        BOB_VERIFY_STREAM_TOKEN: 'f'.repeat(40),
        BOB_VERIFY_STREAM_URL: 'https://bob.test/api/sdlc/verify-output',
      },
      send: async (url, init) => {
        redirects.push(init.redirect);
        frames.push(JSON.parse(init.body));
        throw Error('offline');
      },
      write: () => {},
      interval: 30,
    },
  );
  assert.equal(code, 7);
  assert.deepEqual([...new Set(redirects)], ['error']);
  assert.ok(frames.some((f) => f.status === 'running' && f.lines.includes('PASS test.ts')));
  assert.equal(frames.at(-1).status, 'finished');
  assert.equal(frames.at(-1).runId, 'ci-1');
  assert.ok(frames.at(-1).lines.includes('not ok 5 - fails'));
  assert.doesNotMatch(JSON.stringify(frames), /secret|not for viewers/);
});
