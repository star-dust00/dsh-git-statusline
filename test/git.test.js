import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createProjectBranchesReader, getProjectBranches, GitQueryError, parseNumstat, createChangeReader } from '../lib/git.js'

const exec = promisify(execFile)
const prefix = 'dsh-branches-test-'
const git = async (cwd, args) => (await exec('git', ['-C', cwd, ...args], { timeout: 5000 })).stdout

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  t.after(async () => {
    // 清理仅限本测试创建、位于系统临时目录下的绝对路径。
    const absolute = resolve(directory)
    assert.equal(dirname(absolute), resolve(tmpdir()))
    assert.ok(basename(absolute).startsWith(prefix))
    await rm(absolute, { recursive: true, force: true })
  })
  return directory
}

async function repository(path, commit = false) {
  await mkdir(path, { recursive: true })
  await git(path, ['init', '-q', '-b', 'main'])
  await git(path, ['config', 'user.name', 'Test'])
  await git(path, ['config', 'user.email', 'test@example.com'])
  if (commit) await git(path, ['commit', '--allow-empty', '-qm', 'initial'])
  return path
}

function expected(path, branch = 'main') {
  return { name: basename(path), path: resolve(path), branch, upstream: null, ahead: null, behind: null }
}

test('cwd inside a repository reports its root and unborn branch', async (t) => {
  const root = await fixture(t)
  const repo = await repository(join(root, 'project'))
  const nested = join(repo, 'src', 'nested')
  await mkdir(nested, { recursive: true })
  assert.deepEqual(await getProjectBranches(nested), { repositories: [expected(repo)], truncated: false })
})

test('branch switches are fresh even while discovery remains cached', async (t) => {
  const repo = await repository(await fixture(t))
  const read = createProjectBranchesReader()
  assert.equal((await read(repo)).repositories[0].branch, 'main')
  await git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/feature/new'])
  assert.equal((await read(repo)).repositories[0].branch, 'feature/new')
})

test('detached HEAD reports short SHA and unknown tracking counts', async (t) => {
  const repo = await repository(await fixture(t), true)
  await git(repo, ['checkout', '--detach', '-q'])
  const sha = (await git(repo, ['rev-parse', '--short', 'HEAD'])).trim()
  assert.deepEqual((await getProjectBranches(repo)).repositories, [{ ...expected(repo, sha), detached: true }])
})

test('worktree .git files are recognized as independent projects', async (t) => {
  const root = await fixture(t)
  const repo = await repository(join(root, 'original'), true)
  const worktree = join(root, 'worktree')
  await git(repo, ['worktree', 'add', '-q', '-b', 'feature/worktree', worktree])
  assert.deepEqual((await getProjectBranches(root)).repositories, [expected(repo), expected(worktree, 'feature/worktree')])
})

test('local upstream counts preserve ahead/behind direction and unknown states', async (t) => {
  const repo = await repository(await fixture(t), true)
  const read = createProjectBranchesReader()
  assert.deepEqual((await read(repo)).repositories[0], expected(repo))
  await git(repo, ['branch', 'base'])
  await git(repo, ['branch', '--set-upstream-to=base', 'main'])
  let result = (await read(repo)).repositories[0]
  assert.deepEqual([result.upstream, result.ahead, result.behind], ['base', 0, 0])
  await git(repo, ['commit', '--allow-empty', '-qm', 'ahead'])
  result = (await read(repo)).repositories[0]
  assert.deepEqual([result.ahead, result.behind], [1, 0])
  await git(repo, ['checkout', '-q', 'base'])
  await git(repo, ['commit', '--allow-empty', '-qm', 'behind'])
  await git(repo, ['checkout', '-q', 'main'])
  result = (await read(repo)).repositories[0]
  assert.deepEqual([result.ahead, result.behind], [1, 1])
  await git(repo, ['reset', '--hard', '-q', 'main~1'])
  result = (await read(repo)).repositories[0]
  assert.deepEqual([result.ahead, result.behind], [0, 1])
})

test('missing upstream refs do not fabricate zero counts', async (t) => {
  const repo = await repository(await fixture(t), true)
  await git(repo, ['config', 'branch.main.remote', '.'])
  await git(repo, ['config', 'branch.main.merge', 'refs/heads/missing'])
  assert.deepEqual((await getProjectBranches(repo)).repositories, [expected(repo)])
})

test('tracking comparison errors retain known upstream with unknown counts', async (t) => {
  const repo = await repository(await fixture(t), true)
  await git(repo, ['branch', 'base'])
  await git(repo, ['branch', '--set-upstream-to=base', 'main'])
  const read = createProjectBranchesReader({ runGit: (cwd, args) => {
    if (args[0] === 'rev-list') throw new GitQueryError('comparison unavailable')
    return git(cwd, args)
  } })
  assert.deepEqual((await read(repo)).repositories, [{ ...expected(repo), upstream: 'base' }])
})

test('concurrent requests share a query and use only read-only Git commands', async (t) => {
  const repo = await repository(await fixture(t), true)
  await writeFile(join(repo, 'untracked.txt'), 'dirty worktree remains untouched')
  const calls = []
  const read = createProjectBranchesReader({ runGit: (cwd, args) => {
    calls.push(args)
    return git(cwd, args)
  } })
  const first = read(repo)
  const second = read(repo)
  assert.equal(first, second)
  assert.deepEqual(await first, await second)
  assert.equal(calls.filter((args) => args[0] === 'symbolic-ref').length, 1)
  assert.ok(calls.every((args) => ['rev-parse', 'symbolic-ref', 'rev-list'].includes(args[0])))
})

test('discovery is breadth-first and stops descending at repository boundaries', async (t) => {
  const root = await fixture(t)
  const repoA = await repository(join(root, 'a'))
  await repository(join(repoA, 'nested-repository'))
  const repoZ = await repository(join(root, 'z'))
  const deeper = await repository(join(root, 'group', 'deep'))
  assert.deepEqual((await getProjectBranches(root)).repositories, [expected(repoA), expected(repoZ), expected(deeper)])
})

test('hidden, dependency, build and vendor directories are ignored', async (t) => {
  const root = await fixture(t)
  for (const name of ['.hidden', 'node_modules', 'dist', 'build', 'target', 'vendor']) {
    await repository(join(root, name, 'ignored'))
  }
  const visible = await repository(join(root, 'visible'))
  assert.deepEqual(await getProjectBranches(root), { repositories: [expected(visible)], truncated: false })
})

test('directory symlinks and Windows junctions are not followed', async (t) => {
  const root = await fixture(t)
  const outside = await fixture(t)
  await repository(join(outside, 'external'))
  await symlink(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.deepEqual(await getProjectBranches(root), { repositories: [], truncated: false })
})

test('Windows discovery tolerates different casing in cwd and Git root paths', { skip: process.platform !== 'win32' }, async (t) => {
  const root = await fixture(t)
  const repo = await repository(join(root, 'MixedCaseProject'))
  const result = await getProjectBranches(root.toLowerCase())
  assert.equal(result.repositories.length, 1)
  assert.equal(result.repositories[0].name, 'MixedCaseProject')
  assert.equal(result.repositories[0].path.toLowerCase(), resolve(repo).toLowerCase())
  assert.equal(result.repositories[0].branch, 'main')
})

test('depth three discovers repositories while deeper candidates mark truncation', async (t) => {
  const root = await fixture(t)
  const depthThree = await repository(join(root, 'a', 'b', 'c'))
  await repository(join(root, 'x', 'y', 'z', 'too-deep'))
  assert.deepEqual(await getProjectBranches(root), { repositories: [expected(depthThree)], truncated: true })
})

test('discovery scans at most 200 directories', async (t) => {
  const root = await fixture(t)
  await Promise.all(Array.from({ length: 205 }, (_, i) => mkdir(join(root, `folder-${String(i).padStart(3, '0')}`))))
  await repository(join(root, 'folder-198'))
  await repository(join(root, 'folder-199'))
  const result = await getProjectBranches(root)
  assert.deepEqual(result.repositories, [expected(join(root, 'folder-198'))])
  assert.equal(result.truncated, true)
})

test('discovery returns at most 20 repositories', async (t) => {
  const root = await fixture(t)
  for (let i = 0; i < 21; i++) await repository(join(root, `project-${String(i).padStart(2, '0')}`))
  const result = await getProjectBranches(root)
  assert.equal(result.repositories.length, 20)
  assert.equal(result.truncated, true)
})

test('discovery expires its short cache and finds newly created projects', async (t) => {
  const root = await fixture(t)
  let time = 0
  const read = createProjectBranchesReader({ now: () => time, discoveryTtlMs: 2000 })
  assert.deepEqual((await read(root)).repositories, [])
  const repo = await repository(join(root, 'new-project'))
  assert.deepEqual((await read(root)).repositories, [])
  time = 2000
  assert.deepEqual((await read(root)).repositories, [expected(repo)])
})

test('invalid paths and invalid cwd values return an empty result', async (t) => {
  const root = await fixture(t)
  for (const cwd of [undefined, null, '', '  ', join(root, 'missing')]) {
    assert.deepEqual(await getProjectBranches(cwd), { repositories: [], truncated: false })
  }
})

test('Git unavailable, timeout, output-limit and unexpected root errors reject instead of returning empty success', async (t) => {
  const root = await fixture(t)
  for (const code of ['unavailable', 'timeout', 'output-limit']) {
    const error = new GitQueryError(`failure: ${code}`, code)
    const read = createProjectBranchesReader({ runGit: async () => { throw error } })
    await assert.rejects(read(root), (actual) => actual === error)
  }
  const unexpected = new Error('unexpected injected failure')
  const read = createProjectBranchesReader({ runGit: async () => { throw unexpected } })
  await assert.rejects(read(root), (actual) => actual === unexpected)
})

test('system errors while reading branches or tracking refs reject instead of becoming unknown metadata', async (t) => {
  const repo = await repository(await fixture(t), true)
  await git(repo, ['branch', 'base'])
  await git(repo, ['branch', '--set-upstream-to=base', 'main'])
  for (const stage of ['symbolic-ref', 'upstream', 'rev-list']) {
    const error = new GitQueryError(`failure: ${stage}`, 'timeout')
    const read = createProjectBranchesReader({ runGit: (cwd, args) => {
      if (args[0] === stage || (stage === 'upstream' && args.includes('@{upstream}'))) throw error
      return git(cwd, args)
    } })
    await assert.rejects(read(repo), (actual) => actual === error)
  }
})

test('parseNumstat 累加数字列并跳过二进制与异常行', () => {
  assert.deepEqual(parseNumstat('10\t2\ta.txt\n-\t-\timg.png\n3\t0\tb.txt\nmalformed\n'), { insertions: 13, deletions: 2 })
  assert.deepEqual(parseNumstat(''), { insertions: 0, deletions: 0 })
})

test('createChangeReader 统计已暂存与未暂存改动，不依赖提交', async (t) => {
  const repo = await repository(await fixture(t), true)
  await writeFile(join(repo, 'work.txt'), 'line1\nline2\nline3\n')
  await git(repo, ['add', 'work.txt'])
  await writeFile(join(repo, 'staged.txt'), 'a\nb\n')
  await git(repo, ['add', 'staged.txt'])
  await git(repo, ['commit', '-qm', 'two files'])
  // 未暂存：work.txt 由 3 行变 2 行（+1/-2）；已暂存：new.txt 新增 2 行（+2/-0）。
  const fs = await import('node:fs/promises')
  await fs.writeFile(join(repo, 'work.txt'), 'line1\nchanged\n')
  await fs.writeFile(join(repo, 'new.txt'), 'x\ny\n')
  await git(repo, ['add', 'new.txt'])
  const counts = await createChangeReader()(repo)
  assert.equal(counts.insertions, 3)
  assert.equal(counts.deletions, 2)
})

test('createChangeReader 干净仓库返回零改动', async (t) => {
  const repo = await repository(await fixture(t), true)
  assert.deepEqual(await createChangeReader()(repo), { insertions: 0, deletions: 0 })
})
