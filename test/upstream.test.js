import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm, writeFile, readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createUpstreamService } from '../lib/upstream.js'

const exec = promisify(execFile)
const git = async (cwd, args) => (await exec('git', ['-C', cwd, ...args], { timeout: 5000, maxBuffer: 65536 })).stdout
let serial = 0
const tick = () => new Promise((accept) => setImmediate(accept))
const gitError = (message) => Object.assign(new Error(message), { code: 'git-error' })

function fake(t, options = {}) {
  const path = resolve(tmpdir(), `dsh-upstream-fake-${process.pid}-${++serial}`)
  const calls = []
  const state = { branch: 'main', remote: 'origin', merge: 'refs/heads/main', url: 'https://example.test/project.git', effective: null, shallow: false, counts: '2\t3\n', fetch: async () => '', ...options }
  const runGit = async (cwd, args, context) => {
    calls.push({ cwd, args, context })
    if (args.includes('fetch')) return state.fetch(args, context)
    if (args[0] === 'check-ref-format') return ''
    if (args[0] === 'symbolic-ref') return state.detached ? Promise.reject(gitError('detached')) : state.branch
    if (args[0] === 'config') {
      const key = args.at(-1)
      if (key.endsWith('.remote')) return state.remote
      if (key.endsWith('.merge')) return state.merge
      if (key.endsWith('.url')) return state.url
      if (key === 'core.sshCommand') return state.sshCommand || ''
      return state.rewrites || ''
    }
    if (args[0] === 'remote') return state.effective || state.url
    if (args[0] === 'rev-parse') {
      if (state.rootError && args[1] === '--show-toplevel') throw state.rootError
      if (args[1] === '--show-toplevel' || args[1] === '--git-common-dir') return path
      if (args[1] === '--short') return 'abc1234'
      if (args[1] === '--is-shallow-repository') return String(state.shallow)
      if (args[1] === '--verify') return 'a'.repeat(40)
      return 'origin/main'
    }
    if (args[0] === 'rev-list') return state.counts
    if (args[0] === 'diff') return state.numstat || ''
    throw new Error(`Unexpected Git args: ${JSON.stringify(args)}`)
  }
  let clock = 1_000_000
  const service = createUpstreamService({ runGit, now: () => clock, random: () => 0.5, resolveEnvironment: state.resolveEnvironment })
  t.after(() => service.dispose())
  return { service, path, calls, state, runGit, advance(ms) { clock += ms }, now: () => clock }
}

async function settle(service, path, options = {}) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await service.status(path, { ...options, auto: false })
    if (!result.repositories.some((repo) => repo.refresh.state === 'refreshing')) return result
    await tick()
  }
  assert.fail('background fetch did not settle')
}

test('auto returns local counts before fetch and later compares HEAD with the dedicated ref', async (t) => {
  let release
  const gate = new Promise((accept) => { release = accept })
  const f = fake(t, { fetch: () => gate })
  const initial = await f.service.status(f.path)
  assert.equal(initial.repositories[0].countsSource, 'local')
  assert.equal(initial.repositories[0].refresh.state, 'refreshing')
  await tick()
  assert.equal(f.calls.filter((call) => call.args.includes('fetch')).length, 1)
  f.state.counts = '4\t1'
  release('')
  const result = await settle(f.service, f.path)
  assert.equal(result.repositories[0].countsSource, 'remote')
  assert.deepEqual([result.repositories[0].ahead, result.repositories[0].behind], [4, 1])
  assert.equal(result.repositories[0].refresh.lastSuccess, f.now())
  assert.equal(result.repositories[0].refresh.nextAttempt, f.now() + 300_000)
  const fetch = f.calls.find((call) => call.args.includes('fetch'))
  assert.ok(fetch.args.includes('--no-write-fetch-head'))
  assert.ok(fetch.args.includes('--no-tags'))
  assert.ok(fetch.args.includes('--no-recurse-submodules'))
  assert.match(fetch.args.at(-1), /^\+refs\/heads\/main:refs\/dsh-git-statusline-plus\/[a-f0-9]{64}$/)
  assert.equal(fetch.context.env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(fetch.context.timeoutMs, 30_000)
  assert.ok(fetch.args.includes('http.followRedirects=false'))
  assert.ok(fetch.args.includes('http.sslVerify=true'))
})

test('auto=false never fetches; HTTP authorization is exact, project-scoped and URL-rechecked', async (t) => {
  const f = fake(t, { url: 'http://example.test/repo.git' })
  let result = await f.service.status(f.path, { projectPathKey: 'one', auto: false })
  const id = result.repositories[0].refresh.targetId
  assert.equal(result.repositories[0].refresh.code, 'unsafe-http')
  assert.ok(id)
  assert.equal(f.calls.filter((call) => call.args.includes('fetch')).length, 0)
  await assert.rejects(f.service.setHttpPermission(f.path, id, true, { projectPathKey: 'two' }), { code: 'target-changed' })
  assert.equal(await f.service.setHttpPermission(f.path, id, true, { projectPathKey: 'one' }), true)
  result = await f.service.status(f.path, { projectPathKey: 'one' })
  assert.equal(result.repositories[0].refresh.httpAllowed, true)
  await settle(f.service, f.path, { projectPathKey: 'one' })
  f.state.url = 'http://other.test/repo.git'
  result = await f.service.status(f.path, { projectPathKey: 'one' })
  assert.equal(result.repositories[0].refresh.httpAllowed, false)
  assert.notEqual(result.repositories[0].refresh.targetId, id)
  await assert.rejects(f.service.setHttpPermission(f.path, id, true, { projectPathKey: 'one' }), { code: 'target-changed' })
})

test('rejects helpers, local files, URL credentials, query/fragment and silent protocol rewriting', async (t) => {
  for (const url of ['ext::command', 'file:///tmp/repo', 'C:/repo', 'https://user:unsafe@example.test/repo', 'https://user@example.test/repo', 'ssh://git:unsafe@example.test/repo', 'https://example.test/repo?token=hidden', 'https://example.test/repo#fragment']) {
    const f = fake(t, { url })
    const result = await f.service.status(f.path)
    assert.equal(result.repositories[0].refresh.state, 'error', url)
    assert.equal(f.calls.filter((call) => call.args.includes('fetch')).length, 0, url)
  }
  const f = fake(t, { effective: 'http://example.test/repo.git' })
  assert.equal((await f.service.status(f.path)).repositories[0].refresh.code, 'url-rewrite')
  assert.equal(f.calls.filter((call) => call.args.includes('fetch')).length, 0)
  const chain = fake(t, { rewrites: 'url.http://other.test/.insteadof https://example.test/' })
  assert.equal((await chain.service.status(chain.path)).repositories[0].refresh.code, 'url-rewrite')
  assert.equal(chain.calls.filter((call) => call.args.includes('fetch')).length, 0)
})

test('HTTP revocation and target changes while resolving credentials prevent networking', async (t) => {
  for (const change of ['revoke', 'url', 'branch']) {
    let release
    const gate = new Promise((accept) => { release = accept })
    const f = fake(t, { url: 'http://example.test/repo.git', resolveEnvironment: () => gate })
    const id = (await f.service.status(f.path, { auto: false })).repositories[0].refresh.targetId
    await f.service.setHttpPermission(f.path, id, true, {})
    await f.service.status(f.path)
    await tick()
    if (change === 'revoke') await f.service.setHttpPermission(f.path, id, false, {})
    else if (change === 'url') f.state.url = 'http://other.test/repo.git'
    else f.state.branch = 'feature'
    release({ env: {}, mode: 'test' })
    // Changed targets have a new state; tick lets the old queued job complete.
    await tick()
    await settle(f.service, f.path)
    assert.equal(f.calls.filter((call) => call.args.includes('fetch')).length, 0, change)
  }
})

test('30-second watchdog aborts an unresponsive injected fetch process', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fake(t, { fetch: () => new Promise(() => {}) })
  await f.service.status(f.path)
  await tick()
  const fetch = f.calls.find((call) => call.args.includes('fetch'))
  assert.ok(fetch)
  t.mock.timers.tick(30_000)
  await tick()
  const result = await settle(f.service, f.path)
  assert.equal(fetch.context.signal.aborted, true)
  assert.equal(result.repositories[0].refresh.code, 'timeout')
  assert.equal(result.repositories[0].refresh.nextAttempt, f.now() + 300_000)
})

test('oversized stdout is rejected without disk spill', async (t) => {
  const f = fake(t, { fetch: async () => 'x'.repeat(65_537) })
  await f.service.status(f.path)
  const result = await settle(f.service, f.path)
  assert.equal(result.repositories[0].refresh.code, 'output-limit')
  assert.equal(result.errors[0].message, 'Git output exceeded 64 KiB')
})

test('SSH scp and ssh URLs use strict known-host checks and noninteractive authentication', async (t) => {
  for (const url of ['git@example.test:org/repo.git', 'ssh://git@example.test/org/repo.git']) {
    let credentials
    const f = fake(t, { url, resolveEnvironment: async (input) => { credentials = input; return { env: {}, mode: 'system-ssh' } } })
    await f.service.status(f.path)
    const result = await settle(f.service, f.path)
    assert.equal(result.repositories[0].refresh.protocol, 'ssh')
    assert.equal(result.repositories[0].refresh.credentialMode, 'system-ssh')
    assert.equal(credentials.remoteURL, url)
    const fetch = f.calls.find((call) => call.args.includes('fetch'))
    assert.match(fetch.context.env.GIT_SSH_COMMAND, /StrictHostKeyChecking=yes/)
    assert.match(fetch.context.env.GIT_SSH_COMMAND, /BatchMode=yes/)
    assert.ok(fetch.args.includes('protocol.ssh.allow=always'))
  }
})

test('force obeys 30-second cooldown and automatic failures back off 5/10/20/30 minutes', async (t) => {
  const f = fake(t, { fetch: async () => { throw gitError('network unavailable') } })
  await f.service.status(f.path)
  let result = await settle(f.service, f.path)
  assert.equal(result.repositories[0].refresh.nextAttempt, f.now() + 300_000)
  await f.service.status(f.path, { force: true })
  assert.equal(f.calls.filter((call) => call.args.includes('fetch')).length, 1)
  f.advance(30_000)
  await f.service.status(f.path, { force: true, auto: false })
  result = await settle(f.service, f.path)
  assert.equal(result.repositories[0].refresh.nextAttempt, f.now() + 600_000)
  for (const delay of [1_200_000, 1_800_000, 1_800_000]) {
    f.advance(result.repositories[0].refresh.nextAttempt - f.now())
    await f.service.status(f.path)
    result = await settle(f.service, f.path)
    assert.equal(result.repositories[0].refresh.nextAttempt, f.now() + delay)
  }
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].count, 5)
})

test('auth, TLS and SSH trust failures are classified and retry no sooner than 30 minutes', async (t) => {
  for (const [message, code] of [['Authentication failed', 'auth'], ['SSL certificate problem', 'tls'], ['Host key verification failed', 'ssh-trust'], ['Git timed out', 'timeout']]) {
    const f = fake(t, { fetch: async () => { throw gitError(message) } })
    await f.service.status(f.path)
    const result = await settle(f.service, f.path)
    assert.equal(result.repositories[0].refresh.code, code)
    assert.equal(result.repositories[0].refresh.nextAttempt, f.now() + (code === 'timeout' ? 300_000 : 1_800_000))
  }
})

test('shallow counts are unknown; detached and unconfigured branches never fetch', async (t) => {
  const shallow = fake(t, { shallow: true })
  await shallow.service.status(shallow.path)
  const result = await settle(shallow.service, shallow.path)
  assert.equal(result.repositories[0].countsSource, 'unknown')
  assert.equal(result.repositories[0].ahead, null)
  for (const options of [{ detached: true }, { remote: '' }, { merge: '' }]) {
    const f = fake(t, options)
    assert.equal((await f.service.status(f.path)).repositories[0].refresh.state, 'unconfigured')
    assert.equal(f.calls.filter((call) => call.args.includes('fetch')).length, 0)
  }
})

test('branch and remote changes do not reuse old successful remote counts', async (t) => {
  const f = fake(t)
  await f.service.status(f.path)
  const previous = (await settle(f.service, f.path)).repositories[0]
  f.state.branch = 'feature'
  let current = (await f.service.status(f.path, { auto: false })).repositories[0]
  assert.notEqual(current.refresh.targetId, previous.refresh.targetId)
  assert.equal(current.refresh.lastSuccess, null)
  assert.equal(current.countsSource, 'local')
  f.state.branch = 'main'; f.state.remote = 'new-origin'
  current = (await f.service.status(f.path, { auto: false })).repositories[0]
  assert.equal(current.refresh.lastSuccess, null)
})

test('missing remote branch preserves last successful counts with an explicit error', async (t) => {
  const f = fake(t)
  await f.service.status(f.path)
  const before = (await settle(f.service, f.path)).repositories[0]
  f.state.fetch = async () => { throw gitError("fatal: couldn't find remote ref refs/heads/main") }
  f.advance(30_000)
  await f.service.status(f.path, { force: true })
  const after = (await settle(f.service, f.path)).repositories[0]
  assert.equal(after.refresh.code, 'missing-branch')
  assert.equal(after.refresh.lastSuccess, before.refresh.lastSuccess)
  assert.equal(after.countsSource, 'remote')
  assert.deepEqual([after.ahead, after.behind], [before.ahead, before.behind])
})

test('errors are redacted, truncated, limited to five in memory and clearable', async (t) => {
  let attempt = 0
  const secret = 'not-for-diagnostics'
  const privateKey = ['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' ') + `\n${secret}\n` + ['-----END', 'OPENSSH', 'PRIVATE KEY-----'].join(' ')
  const f = fake(t, { fetch: async () => {
    attempt += 1
    throw gitError(`error ${attempt} https://name:${secret}@example.test/repo?token=${secret}\nAuthorization: Bearer ${secret}\ntoken=${secret}\n${privateKey}\n${'x'.repeat(2000)}`)
  } })
  for (let index = 0; index < 7; index += 1) {
    await f.service.status(f.path, { force: true })
    await settle(f.service, f.path)
    f.advance(30_000)
  }
  const result = await f.service.status(f.path, { auto: false })
  assert.equal(result.errors.length, 5)
  assert.match(result.errors[0].message, /error 7/)
  for (const entry of result.errors) {
    assert.ok(entry.message.length <= 1024)
    assert.ok(!entry.message.includes(secret))
  }
  f.service.clearErrors()
  assert.deepEqual((await f.service.status(f.path, { auto: false })).errors, [])
})

test('改动统计只在 refreshChanges 后进入 status，失败不写缓存', async t => {
  const f = fake(t, { numstat: '4\t1\ta.txt\n' })
  // 未刷新前不带改动数据。
  let result = await f.service.status(f.path, { auto: false })
  assert.equal(result.repositories[0].insertions, null)
  assert.equal(result.repositories[0].deletions, null)
  assert.equal(result.repositories[0].changesAt, null)
  // 事件触发刷新后带上统计（两条 diff 均返回同一 numstat -> 8/2）。
  assert.equal(await f.service.refreshChanges(f.path), true)
  result = await f.service.status(f.path, { auto: false })
  assert.equal(result.repositories[0].insertions, 8)
  assert.equal(result.repositories[0].deletions, 2)
  assert.equal(typeof result.repositories[0].changesAt, 'number')
  // 改动查询失败不写缓存：新服务实例，发现正常但 diff 抛错。
  const failService = createUpstreamService({ runGit: async (cwd, args) => {
    if (args[0] === 'diff') throw new Error('diff failed')
    return f.runGit(cwd, args)
  }, now: f.now, random: () => 0.5 })
  assert.equal(await failService.refreshChanges(f.path), false, '全部仓库查询失败时返回 false')
  const fresh = await failService.status(f.path, { auto: false })
  assert.equal(fresh.repositories[0].insertions, null)
  await failService.dispose()
})

test('进入工作区有在途复用无在途新查，失败后冷却不反复重试', async t => {
  let diffCalls = 0
  const gates = []
  const f = fake(t, { numstat: '2\t0\ta.txt\n' })
  const service = createUpstreamService({ now: f.now, random: () => 0.5, runGit: async (cwd, args) => {
    if (args[0] === 'diff') { diffCalls += 1; return new Promise(r => gates.push(r)) }
    return f.runGit(cwd, args)
  } })
  // 进入工作区：发起一轮查询（两条 numstat 挂起）。
  service.refreshOnOpen(f.path)
  await tick()
  assert.equal(gates.length, 2)
  // 重复进入且有在途：复用，不新发起。
  service.refreshOnOpen(f.path)
  await tick()
  assert.equal(gates.length, 2, '在途复用')
  gates[0]('2\t0\ta.txt\n'); gates[1]('2\t0\ta.txt\n')
  await tick()
  let result = await service.status(f.path, { auto: false })
  assert.equal(result.repositories[0].insertions, 4)
  // 查询结束后再次进入：没有在途，发起新一轮。
  service.refreshOnOpen(f.path)
  await tick()
  assert.equal(gates.length, 4, '无在途则新查')
  gates[2]('2\t0\ta.txt\n'); gates[3]('2\t0\ta.txt\n')
  await tick()
  await service.dispose()

  // 失败场景：冷却期内重复进入不重试。
  let failCalls = 0
  const failService = createUpstreamService({ now: f.now, random: () => 0.5, runGit: async (cwd, args) => {
    if (args[0] === 'diff') { failCalls += 1; throw new Error('diff failed') }
    return f.runGit(cwd, args)
  } })
  failService.refreshOnOpen(f.path)
  for (let i = 0; i < 100; i += 1) { await tick() }
  assert.equal(failCalls, 2, '失败查询跑两条 numstat 一次')
  failService.refreshOnOpen(f.path)
  await tick()
  assert.equal(failCalls, 2, '冷却期内不重复')
  result = await failService.status(f.path, { auto: false })
  assert.equal(result.repositories[0].insertions, null)
  await failService.dispose()
})

test('多会话共享工作区复用在途查询，不重复发起', async t => {
  let diffCalls = 0
  const gates = []
  const f = fake(t)
  const service = createUpstreamService({ now: f.now, random: () => 0.5, runGit: async (cwd, args) => {
    if (args[0] === 'diff') {
      diffCalls += 1
      return new Promise(resolve => gates.push(resolve))
    }
    return f.runGit(cwd, args)
  } })
  // 会话 A 触发查询（两条 diff 挂起）。
  const first = service.refreshChanges(f.path)
  await tick()
  assert.equal(gates.length, 2)
  // 会话 B 在 A 完成前触发：复用同一个在途查询，不再发起 diff。
  const second = service.refreshChanges(f.path)
  await tick()
  assert.equal(gates.length, 2, '未启动第二批查询，复用在途查询')
  // 完成唯一一批查询，两个调用都拿到结果。
  gates[0]('5\t0\ta.txt\n'); gates[1]('5\t0\ta.txt\n')
  await Promise.all([first, second]); await tick()
  const result = await service.status(f.path, { auto: false })
  assert.equal(result.repositories[0].insertions, 10)
  assert.equal(diffCalls, 2, '总共只跑了两条 numstat')
  await service.dispose()
})

test('对话结束触发在首次打开查询在途时补查，最终值不被旧快照覆盖', async t => {
  let diffCalls = 0
  const gates = []
  const f = fake(t)
  const service = createUpstreamService({ now: f.now, random: () => 0.5, runGit: async (cwd, args) => {
    if (args[0] === 'diff') {
      diffCalls += 1
      return new Promise(resolve => gates.push(resolve))
    }
    return f.runGit(cwd, args)
  } })
  // 首次打开查询在途（baseline）。
  const baseline = service.refreshChanges(f.path)
  await tick()
  assert.equal(gates.length, 2)
  // 对话结束触发（final）：复用在途查询，但登记待补查。
  const finalFirst = service.refreshChanges(f.path, { final: true })
  await tick()
  assert.equal(gates.length, 2, '不并存第二个查询')
  // baseline 完成（旧值）。
  gates[0]('1\t0\ta.txt\n'); gates[1]('1\t0\ta.txt\n')
  await baseline; await finalFirst; await tick()
  // 待补查的 final 已启动并完成（新值）。
  for (let i = 0; i < 100 && gates.length < 4; i += 1) { await tick() }
  assert.ok(gates.length >= 4, 'final 补查已启动')
  gates[2]('5\t0\ta.txt\n'); gates[3]('5\t0\ta.txt\n')
  await tick()
  const result = await service.status(f.path, { auto: false })
  assert.equal(result.repositories[0].insertions, 10, '最终值为对话结束时的改动')
  assert.equal(diffCalls, 4, '共两次查询，各两条 numstat')
  await service.dispose()
})

test('不同工作区包含同一仓库时共享在途查询，不重复 diff', async t => {
  let diffCalls = 0
  const gates = []
  const sharedRepo = resolve(tmpdir(), 'dsh-shared-repo')
  const f = fake(t)
  const runGit = async (cwd, args) => {
    // 两个不同 cwd 都归属同一个仓库根。
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return sharedRepo
    if (args[0] === 'diff') { diffCalls += 1; return new Promise(r => gates.push(r)) }
    return f.runGit(cwd, args)
  }
  const service = createUpstreamService({ now: f.now, random: () => 0.5, runGit })
  const first = service.refreshChanges(resolve(tmpdir(), 'cwd-a'))
  await tick()
  assert.equal(gates.length, 2)
  const second = service.refreshChanges(resolve(tmpdir(), 'cwd-b'))
  await tick()
  assert.equal(gates.length, 2, '同一仓库不重复查询')
  gates[0]('3\t0\ta.txt\n'); gates[1]('3\t0\ta.txt\n')
  await Promise.all([first, second]); await tick()
  assert.equal(diffCalls, 2)
  await service.dispose()
})

test('HTTP confirmation receives the exact origin port and repository path', async t => {
  const f = fake(t, { url: 'http://internal.test:8080/team/backend.git' })
  const result = await f.service.status(f.path, { auto: false })
  assert.equal(result.repositories[0].refresh.remoteLabel, 'http://internal.test:8080/team/backend.git')
})

test('root Git failures are visible and have only sanitized in-memory diagnostics', async t => {
  const f = fake(t, { rootError: Object.assign(new Error('cannot run Git'), { code: 'unavailable' }) })
  const result = await f.service.status(f.path, { auto: false })
  assert.equal(result.unavailable, true)
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].stage, 'discovery')
  assert.equal(result.errors[0].code, 'unavailable')
  assert.equal(f.calls.filter(call => call.args.includes('fetch')).length, 0)
})

test('HTTP permissions and successful counts are cleared on service reload', async t => {
  const f = fake(t, { url: 'http://internal.test/repo.git' })
  const id = (await f.service.status(f.path, { auto: false })).repositories[0].refresh.targetId
  await f.service.setHttpPermission(f.path, id, true, {})
  await f.service.status(f.path)
  await settle(f.service, f.path)
  await f.service.dispose()
  const reload = createUpstreamService({ runGit: f.runGit, now: f.now })
  t.after(() => reload.dispose())
  const result = await reload.status(f.path)
  assert.equal(result.repositories[0].refresh.httpAllowed, false)
  assert.equal(result.repositories[0].refresh.lastSuccess, null)
  assert.equal(result.repositories[0].countsSource, 'local')
})

test('credential failure and backoff do not contaminate another workspace', async t => {
  const f = fake(t, { resolveEnvironment: async ({ projectPathKey }) => {
    if (projectPathKey === 'denied') throw Object.assign(new Error('policy denied'), { code: 'credential-policy' })
    return { env: {}, mode: 'system' }
  } })
  await f.service.status(f.path, { projectPathKey: 'denied' })
  assert.equal((await settle(f.service, f.path, { projectPathKey: 'denied' })).repositories[0].refresh.code, 'credential-policy')
  await f.service.status(f.path, { projectPathKey: 'allowed' })
  const allowed = await settle(f.service, f.path, { projectPathKey: 'allowed' })
  assert.equal(allowed.repositories[0].refresh.code, null)
  assert.equal(allowed.repositories[0].countsSource, 'remote')
  assert.equal(f.calls.filter(call => call.args.includes('fetch')).length, 1)
})

test('unresponsive credential resolver is cancelled on disposal and releases the global queue', async t => {
  const first = fake(t, { resolveEnvironment: () => new Promise(() => {}) })
  const second = fake(t)
  await first.service.status(first.path)
  await second.service.status(second.path)
  await tick()
  await first.service.dispose()
  const next = await settle(second.service, second.path)
  assert.equal(next.repositories[0].refresh.code, null)
  assert.equal(second.calls.filter(call => call.args.includes('fetch')).length, 1)
})

test('credential resolver has its own bounded deadline before network fetch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fake(t, { resolveEnvironment: () => new Promise(() => {}) })
  await f.service.status(f.path)
  await tick()
  t.mock.timers.tick(10_000)
  await tick()
  const result = await settle(f.service, f.path)
  assert.equal(result.repositories[0].refresh.code, 'credential-timeout')
  assert.equal(f.calls.filter(call => call.args.includes('fetch')).length, 0)
})

test('OpenSSH preserves custom identity and proxy options while enforcing noninteractive trust', async t => {
  const f = fake(t, { url: 'git@internal.test:repo.git', sshCommand: 'ssh -i "/keys/company key" -oProxyCommand="proxy-command" -oBatchMode=no' })
  await f.service.status(f.path)
  await settle(f.service, f.path)
  const call = f.calls.find(call => call.args.includes('fetch'))
  assert.ok(call.context.env.GIT_SSH_COMMAND.startsWith('ssh -oBatchMode=yes -oStrictHostKeyChecking=yes'))
  assert.ok(call.context.env.GIT_SSH_COMMAND.includes('-i "/keys/company key"'))
  assert.ok(call.context.env.GIT_SSH_COMMAND.includes('-oProxyCommand="proxy-command"'))
})

test('unknown SSH wrappers fail explicitly rather than silently changing identity', async t => {
  const f = fake(t, { url: 'git@internal.test:repo.git', sshCommand: 'plink -batch -i company.ppk' })
  await f.service.status(f.path)
  assert.equal((await settle(f.service, f.path)).repositories[0].refresh.code, 'ssh-config')
  assert.equal(f.calls.filter(call => call.args.includes('fetch')).length, 0)
})

test('final subprocess environment preserves explicit Git config and suppresses debug and lazy fetch', async t => {
  const original = process.env.DSH_HELPER_DEBUG
  process.env.DSH_HELPER_DEBUG = '1'
  t.after(() => { if (original === undefined) delete process.env.DSH_HELPER_DEBUG; else process.env.DSH_HELPER_DEBUG = original })
  const f = fake(t, { resolveEnvironment: async () => ({ env: { GIT_CONFIG_GLOBAL: '/safe/user-config', DSH_GIT_FORGE_HELPER_DEBUG: '1' }, mode: 'system' }) })
  await f.service.status(f.path)
  await settle(f.service, f.path)
  const call = f.calls.find(call => call.args.includes('fetch'))
  assert.equal(call.context.env.GIT_CONFIG_GLOBAL, '/safe/user-config')
  assert.equal(call.context.env.DSH_HELPER_DEBUG, undefined)
  assert.equal(call.context.env.DSH_GIT_FORGE_HELPER_DEBUG, '0')
  assert.ok(f.calls.every(call => call.context.env.GIT_NO_LAZY_FETCH === '1'))
})

test('global queue deduplicates sessions and runs at most one fetch; dispose aborts jobs', async (t) => {
  let release
  const gate = new Promise((accept) => { release = accept })
  const first = fake(t, { fetch: () => gate })
  const second = fake(t)
  const shared = createUpstreamService({ runGit: async (cwd, args, context) => {
    const call = first.calls
    // Reuse the first runner behavior without creating a second network operation.
    if (args.includes('fetch')) assert.fail('duplicate fetch')
    if (args[0] === 'check-ref-format') return ''
    if (args[0] === 'symbolic-ref') return 'main'
    if (args[0] === 'config') return args.at(-1).endsWith('.remote') ? 'origin' : args.at(-1).endsWith('.merge') ? 'refs/heads/main' : args.at(-1).endsWith('.url') ? first.state.url : ''
    if (args[0] === 'remote') return first.state.url
    if (args[0] === 'rev-list') return '2 3'
    if (args[1] === '--show-toplevel' || args[1] === '--git-common-dir') return first.path
    if (args[1] === '--is-shallow-repository') return 'false'
    if (args[1] === '--verify') return 'a'.repeat(40)
    call.push({ cwd, args, context })
    return 'origin/main'
  }, now: first.now })
  t.after(() => shared.dispose())
  await first.service.status(first.path)
  await shared.status(first.path)
  await second.service.status(second.path)
  await tick()
  assert.equal(first.calls.filter((call) => call.args.includes('fetch')).length, 1)
  assert.equal(second.calls.filter((call) => call.args.includes('fetch')).length, 0)
  release('')
  await settle(first.service, first.path)
  await settle(second.service, second.path)
  assert.equal(second.calls.filter((call) => call.args.includes('fetch')).length, 1)
  const pending = fake(t, { fetch: (_args, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(gitError('aborted')), { once: true })) })
  await pending.service.status(pending.path)
  await tick()
  const fetch = pending.calls.find((call) => call.args.includes('fetch'))
  await pending.service.dispose()
  assert.equal(fetch.context.signal.aborted, true)
})

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'dsh-upstream-real-'))
  t.after(async () => {
    const absolute = resolve(path)
    assert.equal(dirname(absolute), resolve(tmpdir()))
    assert.ok(basename(absolute).startsWith('dsh-upstream-real-'))
    await rm(absolute, { recursive: true, force: true })
  })
  return path
}

test('real temporary repositories handle divergence, force-push and deletion without changing normal refs or worktree', async (t) => {
  const root = await directory(t)
  const source = join(root, 'source')
  const work = join(root, 'work')
  await mkdir(source)
  await git(source, ['init', '-q', '-b', 'main'])
  await git(source, ['config', 'user.name', 'Test'])
  await git(source, ['config', 'user.email', 'test@example.test'])
  await git(source, ['commit', '--allow-empty', '-qm', 'base'])
  await git(root, ['clone', '-q', source, work])
  await git(work, ['config', 'user.name', 'Test'])
  await git(work, ['config', 'user.email', 'test@example.test'])
  await git(work, ['remote', 'set-url', 'origin', 'https://example.test/isolated-fixture.git'])
  await git(work, ['commit', '--allow-empty', '-qm', 'local'])
  await git(source, ['commit', '--allow-empty', '-qm', 'remote'])
  await writeFile(join(work, 'dirty.txt'), 'unchanged dirty file')
  const normalRef = (await git(work, ['rev-parse', 'refs/remotes/origin/main'])).trim()
  const beforeStatus = await git(work, ['status', '--porcelain'])
  const beforeHead = await git(work, ['rev-parse', 'HEAD'])
  let clock = 1_000_000
  const fetches = []
  const service = createUpstreamService({ now: () => clock, random: () => 0.5, runGit: async (cwd, args) => {
    if (!args.includes('fetch')) return git(cwd, args)
    fetches.push(args)
    // The production transport is never used: replace it with this test-owned
    // local repository only inside the injected runner, leaving safe args audited.
    const index = args.indexOf('fetch')
    const fetchArgs = args.slice(index).map((arg) => arg === 'https://example.test/isolated-fixture.git' ? source : arg)
    return git(cwd, ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', ...fetchArgs])
  } })
  t.after(() => service.dispose())
  await service.status(work)
  let result = await settle(service, work)
  assert.deepEqual([result.repositories[0].ahead, result.repositories[0].behind], [1, 1])
  assert.equal(result.repositories[0].countsSource, 'remote')
  await git(source, ['reset', '--hard', '-q', 'HEAD~1'])
  clock += 30_000
  await service.status(work, { force: true })
  result = await settle(service, work)
  assert.deepEqual([result.repositories[0].ahead, result.repositories[0].behind], [1, 0])
  await git(source, ['checkout', '-q', '-b', 'other'])
  await git(source, ['branch', '-D', 'main'])
  clock += 30_000
  await service.status(work, { force: true })
  result = await settle(service, work)
  assert.equal(result.repositories[0].refresh.code, 'missing-branch')
  assert.deepEqual([result.repositories[0].ahead, result.repositories[0].behind], [1, 0])
  assert.equal((await git(work, ['rev-parse', 'refs/remotes/origin/main'])).trim(), normalRef)
  assert.equal(await git(work, ['status', '--porcelain']), beforeStatus)
  assert.equal(await git(work, ['rev-parse', 'HEAD']), beforeHead)
  assert.equal(await readFile(join(work, 'dirty.txt'), 'utf8'), 'unchanged dirty file')
  assert.ok(!(await readdir(join(work, '.git'))).includes('FETCH_HEAD'))
  assert.equal(fetches.length, 3)
  // Error ring has no on-disk representation.
  assert.ok(!(await readdir(work)).some((name) => /error|diagnostic/i.test(name)))
})
