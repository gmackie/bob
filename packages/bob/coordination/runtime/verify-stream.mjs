// Invoke Verify's real collector with unchanged argv and mirror only test progress to Bob.
// The collector remains responsible for report upload, provenance, timeouts and exit status.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { constants } from 'node:os';

const progress =
  /^\s*(?:[✓✔×✗✖❯]|(?:pass|fail|error|skip|tests?|suites?|test files|test suites|test case|time|duration|test result|starting|running|finished|ok|not ok|# (?:tests|pass|fail|duration_ms)|\d+ (?:passed|failed|skipped))\b)/i;
const sensitive =
  /authorization|bearer\s|token|secret|password|api[_-]?key|cookie|-----BEGIN|(?:gh[oprsu]|github_pat|sk)[_-][\w-]{12,}|https?:\/\/\S+@/i;
function settings(args, env) {
  const endpoint = new URL(env.BOB_VERIFY_STREAM_URL);
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.pathname !== '/api/sdlc/verify-output' ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !env.BOB_VERIFY_STREAM_TOKEN ||
    env.BOB_VERIFY_STREAM_TOKEN.length < 32
  )
    throw Error();
  const flags = args.slice(2, args.indexOf('--'));
  const flag = (name) =>
    flags.indexOf(name) >= 0 && flags.indexOf(name) === flags.lastIndexOf(name)
      ? flags[flags.indexOf(name) + 1]
      : null;
  const sha = flag('--revision'),
    runId = flag('--run-id');
  if (
    args[1] !== 'run' ||
    !args.includes('--') ||
    !sha ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    !runId ||
    runId.length > 256
  )
    throw Error();
  const { repositoryId, scopeId } = JSON.parse(
    readFileSync(flag('--config') ?? '.verify/config.json', 'utf8'),
  );
  if (!repositoryId || !scopeId) throw Error();
  return { endpoint: endpoint.href, identity: { repositoryId, scopeId, sha, runId } };
}

export async function runVerify(
  args,
  {
    env = process.env,
    send = fetch,
    interval = 1000,
    write = (fd, data) => process[fd].write(data),
  } = {},
) {
  if (!args[0] || args[1] !== 'run')
    throw new Error('Expected verify-ci.mjs run [Verify options] -- command');
  const { BOB_VERIFY_STREAM_TOKEN: token, BOB_VERIFY_STREAM_URL: _url, ...childEnv } = env;
  let config;
  try {
    config = settings(args, env);
  } catch {
    write('stderr', 'Bob live output disabled. Check stream settings, --revision and --run-id.\n');
  }
  let sequence = 0,
    dirty = true,
    last = 0,
    inflight;
  const lines = [];
  const post = async (status) => {
    if (!config) return;
    dirty = false;
    last = Date.now();
    try {
      const response = await send(config.endpoint, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(2500),
        body: JSON.stringify({ ...config.identity, sequence: ++sequence, status, lines }),
      });
      await response.body?.cancel();
      if (!response.ok) throw Error();
    } catch {
      dirty = true;
    }
  };
  const child = spawn(process.execPath, args, {
    env: childEnv,
    stdio: ['inherit', 'pipe', 'pipe'],
    shell: false,
  });
  for (const fd of ['stdout', 'stderr']) {
    let pending = '';
    const accept = (raw) => {
      const clean = stripVTControlCharacters(raw)
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
        .trim();
      if (!progress.test(clean) || sensitive.test(clean)) return;
      lines.push(clean.slice(0, 240));
      if (lines.length > 40) lines.shift();
      dirty = true;
    };
    child[fd].setEncoding('utf8');
    child[fd].on('data', (chunk) => {
      write(fd, chunk);
      const parts = (pending + chunk).split(/[\r\n]/);
      pending = parts.pop().slice(0, 4096);
      for (const part of parts) accept(part);
    });
    child[fd].on('end', () => {
      if (pending) accept(pending);
    });
  }
  const signals = ['SIGINT', 'SIGTERM'];
  const forward = (signal) => child.kill(signal);
  for (const signal of signals) process.on(signal, forward);
  const tick = () => {
    if (!inflight && (dirty || Date.now() - last > 20000))
      inflight = post('running').finally(() => {
        inflight = undefined;
      });
  };
  const timer = setInterval(tick, interval);
  tick();
  try {
    const { code, signal } = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code, signal) => resolve({ code, signal }));
    });
    clearInterval(timer);
    await inflight;
    await post(signal ? 'interrupted' : 'finished');
    if (config && dirty) write('stderr', 'Bob did not acknowledge the last Verify output frame.\n');
    return code ?? 128 + (constants.signals[signal] ?? 1);
  } finally {
    clearInterval(timer);
    for (const signal of signals) process.off(signal, forward);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runVerify(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      console.error('Cannot launch Verify collector.');
      process.exitCode = 2;
    });
}
