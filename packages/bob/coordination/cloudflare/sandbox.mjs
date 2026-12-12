import { Buffer } from 'node:buffer';

// Only fixed host scripts reach the shell. All model input is passed as encoded data.
const base = '/workspace/bob';
async function checked(sandbox, command) {
  const result = await sandbox.exec(command, { timeout: 60000 });
  if (result.exitCode !== 0) throw new Error('Sandbox operation failed');
  return result.stdout;
}
function python(source, input) {
  const data = Buffer.from(JSON.stringify(input)).toString('base64');
  return "python3 -I - '" + data + "' <<'BOB_PY'\n" + source + "\nBOB_PY";
}

export async function checkout(sandbox, env, request) {
  const { baseRevision } = request.workspace;
  const origin = new URL(env.FORGE_ORIGIN);
  if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/' ||
      !/^[\w.-]+\/[\w.-]+$/.test(env.REPOSITORY) || !/^[a-f0-9]{40}$/.test(baseRevision)) throw new Error('Invalid repository');
  // Worker-only read token. No remote, credential helper or network inside the container.
  const response = await fetch(origin.origin + '/api/v1/repos/' + env.REPOSITORY + '/archive/' + baseRevision + '.tar.gz', {
    redirect: 'error', signal: AbortSignal.timeout(60000),
    headers: env.FORGE_TOKEN ? { Authorization: 'token ' + env.FORGE_TOKEN } : {},
  });
  if (!response.ok || !response.body) throw new Error('Source unavailable');
  const saved = await sandbox.writeFile('/workspace/bob.tar.gz', response.body);
  if (!saved.success) throw new Error('Source transfer failed');
  await checked(sandbox, python(`
import pathlib, shutil, tarfile
root = pathlib.Path('/workspace/bob')
shutil.rmtree(root, ignore_errors=True)
root.mkdir()
with tarfile.open('/workspace/bob.tar.gz') as src:
    total = 0
    for member in src:
        total += member.size
        parts = pathlib.PurePosixPath(member.name).parts
        if total > 512 * 1024 * 1024 or '..' in parts or '.git' in parts or member.islnk():
            raise ValueError('unsafe archive')
        if len(parts) < 2:
            continue
        member.name = '/'.join(parts[1:])
        src.extract(member, root, filter='data')
`, null));
  await checked(sandbox, 'cd ' + base + ' && git init -q && git add -f . && git -c user.name=Bob -c user.email=bob@example.invalid commit -qm baseline');
}

const fileOperation = `
import base64, json, pathlib, sys
op, path, text = json.loads(base64.b64decode(sys.argv[1]))
root = pathlib.Path('/workspace/bob')
p = pathlib.Path(path)
if p.is_absolute() or '..' in p.parts or '.git' in p.parts or len(path) > 512:
    raise ValueError('invalid path')
p = root / p
if not p.resolve().is_relative_to(root) or any(d.is_symlink() for d in [p, *p.parents]):
    raise ValueError('invalid path')
if op == 'list':
    print(json.dumps(sorted(d.name for d in p.iterdir() if d.name != '.git')[:300]))
elif op == 'read':
    if not p.is_file() or p.stat().st_size > 65536:
        raise ValueError('file too large')
    print(json.dumps(p.read_text()))
else:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text)
    print('"saved"')
`;
export function filesFor(sandbox) {
  async function run(op, path, text = '') {
    if (!path || path.length > 512 || Buffer.byteLength(text) > 65536) throw new Error('File tool limit exceeded');
    return JSON.parse(await checked(sandbox, python(fileOperation, [op, path, text])));
  }
  return { list: async path => (await run('list', path)).join('\n'), read: path => run('read', path), write: (path, text) => run('write', path, text) };
}

export async function verify(sandbox, env) {
  if (!env.VERIFY?.trim()) throw new Error('Missing check profile');
  // Freeze the exact candidate before running any code from the repository.
  const prefix = 'cd ' + base + ' && ';
  const tree = (await checked(sandbox, prefix + 'git add -A && git write-tree')).trim();
  const patch = await checked(sandbox, prefix + 'git diff --no-color --no-ext-diff --cached --binary HEAD');
  if (Buffer.byteLength(patch) > 512000) throw new Error('Patch exceeds evidence limit');
  const check = await sandbox.exec(prefix + '(\n' + env.VERIFY + '\n)', { timeout: 120000 });
  return { tree, patch, exitCode: check.exitCode, stdout: check.stdout.slice(-32768), stderr: check.stderr.slice(-32768) };
}
