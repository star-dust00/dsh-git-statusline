import test from 'node:test'
import assert from 'node:assert/strict'
import { createStatusHandler, createApiHandler, attachApi, apply, name, inject, attachSessionStatusListener, attachSessionAddedListener } from '../lib/index.js'

const owner = { principal: { kind: 'owner' } }
const endpoint = action => `git-statusline-plus/${action}`

function fixture({ peer = owner, body = { sessionId: 'session-test' }, exists = true, remote = false, fails = false, signal } = {}) {
  let queried
  const session = { id: 'session-test', header: { cwd: '/obsolete' } }
  const ctx = {
    sessions: { get: id => exists && id === session.id ? session : undefined },
    workingDirectory: { get: value => { assert.equal(value, session); return '/committed-project' }, host: () => remote ? { id: 'ssh', cwd: '/remote' } : undefined },
  }
  let result
  return {
    result: () => result,
    ctx,
    queried: () => queried,
    run: async () => result = await createStatusHandler(ctx, async cwd => {
      queried = cwd
      if (fails) throw new Error('sensitive filesystem path')
      return { repositories: [{ name: 'frontend', branch: 'main' }], truncated: false }
    })(endpoint('status'), body, signal, peer),
  }
}

test('仅根据已提交的会话目录读取，不使用旧 header 路径', async () => {
  const f = fixture(); await f.run()
  assert.equal(f.result().ok, true)
  assert.equal(f.queried(), '/committed-project')
  assert.equal(f.result().value.repositories[0].branch, 'main')
})

for (const [title, options, code] of [
  ['未认证访问', { peer: null }, 'forbidden'],
  ['分享读者', { peer: { principal: { kind: 'viewer' } } }, 'forbidden'],
  ['任意客户端目录', { body: { sessionId: 'session-test', cwd: '/private' } }, 'invalid-request'],
  ['远端地址', { body: { sessionId: 'session-test', url: 'https://example.com' } }, 'invalid-request'],
  ['非对象 JSON', { body: null }, 'invalid-request'],
  ['字符串', { body: '{' }, 'invalid-request'],
  ['数组', { body: [] }, 'invalid-request'],
  ['缺失标识', { body: {} }, 'invalid-request'],
  ['空标识', { body: { sessionId: ' ' } }, 'invalid-request'],
  ['超长标识', { body: { sessionId: 's'.repeat(257) } }, 'invalid-request'],
  ['未活动会话', { exists: false }, 'session-not-active'],
  ['远程执行主机', { remote: true }, 'remote-host-unsupported'],
  ['预先取消', { signal: AbortSignal.abort() }, 'cancelled'],
]) {
  test(`${title}被拒绝且不会启动 Git`, async () => {
    const f = fixture(options); await f.run()
    assert.equal(f.result().ok, false)
    assert.equal(f.result().error.code, code)
    assert.deepEqual(f.result().error.details, {})
    assert.equal(f.queried(), undefined)
  })
}

test('读取失败报告原因类别而不泄露底层路径', async () => {
  const f = fixture({ fails: true }); await f.run()
  assert.deepEqual(f.result(), { ok: false, error: { code: 'unavailable', message: 'Git branches unavailable', details: {} } })
})

test('Host 只注册自己的精确 RPC 端点，卸载清理注册与事件', async () => {
  const routes = []
  const listeners = new Map()
  let disposed = 0, cleanup, eventOff = false
  apply({
    effect(fn) { cleanup = fn() },
    connection: { rpc: { handle(...args) { routes.push(args); return async () => { disposed++ } } } },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => { eventOff = true }
    },
    sessions: { get() { return undefined } },
    workingDirectory: { get() { return '/x' }, host() { return undefined } },
  })
  assert.equal(routes.length, 1)
  const [channel, handler] = routes[0]
  assert.equal(channel, '/git-statusline-plus')
  for (const action of ['status', 'diagnostics', 'refresh', 'http-permission', 'clear-errors']) {
    assert.equal((await handler(endpoint(action), {}, undefined, owner)).error.code, 'invalid-request')
  }
  for (const other of ['/git-statusline/status', 'git-statusline-plus/status/extra', 'git-statusline-plus/status?x=1', 'git-statusline-plus/unknown', 'other/status', '', undefined]) {
    assert.equal((await handler(other, {}, undefined, owner)).error.code, 'unknown-endpoint')
  }
  assert.equal((await handler(endpoint('status'), {}, undefined, null)).error.code, 'forbidden')
  assert.equal(name, 'dsh-git-statusline-plus')
  assert.deepEqual(inject, ['connection', 'sessions', 'workingDirectory'])
  assert.ok(listeners.has('api-session/status'), '监听会话运行状态事件')
  assert.ok(listeners.has('api-session/added'), '监听会话首次打开事件')
  await cleanup()
  assert.equal(disposed, 1)
  assert.equal(eventOff, true, '卸载时注销事件监听')
})

test('首次打开事件补位缓存，远程会话跳过', () => {
  const calls = []
  let listener
  const off = attachSessionAddedListener({
    on(name, fn) { listener = fn; return () => {} },
    sessions: { get: id => ({ id }) },
    workingDirectory: {
      get: () => '/project',
      host: session => session.id === 'remote' ? { id: 'ssh' } : undefined,
    },
  }, { refreshOnOpen: async cwd => { calls.push(cwd) } })
  listener({ sessionId: 'local' })
  assert.deepEqual(calls, ['/project'])
  listener({ sessionId: 'remote' })
  assert.deepEqual(calls, ['/project'], '远程会话不补位')
  off()
})

test('只在对话结束时刷新改动，开始/非活动/远程会话都不查', () => {
  const calls = []
  let listener
  const service = { refreshChanges: async cwd => { calls.push(cwd) } }
  const off = attachSessionStatusListener({
    on(name, fn) { listener = fn; return () => {} },
    sessions: { get: id => id === 'active' ? { id } : undefined },
    workingDirectory: { get: () => '/project', host: () => undefined },
  }, service)
  assert.ok(listener)
  listener('active', true) // 对话开始：不查
  assert.deepEqual(calls, [])
  listener('inactive', false) // 非活动：不查
  assert.deepEqual(calls, [])
  listener('active', false) // 对话结束：查一次
  assert.deepEqual(calls, ['/project'])
  off()
})

test('远程执行主机的会话不触发本地改动查询', () => {
  const calls = []
  let listener
  attachSessionStatusListener({
    on(name, fn) { listener = fn; return () => {} },
    sessions: { get: id => ({ id }) },
    workingDirectory: { get: () => '/local', host: () => ({ id: 'ssh' }) },
  }, { refreshChanges: async cwd => { calls.push(cwd) } })
  listener('any', false)
  assert.deepEqual(calls, [])
})

function apiFixture(action, body = { sessionId: 'session-test' }, peer = owner, { signal, bindProject } = {}) {
  const calls = []
  const service = {
    async status(cwd, options) { calls.push(['status', cwd, options]); return { repositories: [], truncated: false, errors: [{ message: 'sanitized detail' }] } },
    async setHttpPermission(...args) { calls.push(['permission', ...args]) },
    clearErrors() { calls.push(['clear']) },
  }
  const session = { id: 'session-test', header: { cwd: '/original' } }
  const ctx = {
    sessions: { get: id => id === session.id ? session : undefined },
    workingDirectory: { get: () => '/committed', host: () => undefined },
  }
  let result
  return { calls, service, ctx, result: () => result, run: async (target = endpoint(action)) => result = await createApiHandler(ctx, service, action, bindProject)(target, body, signal, peer) }
}

test('状态栏不暴露具体错误，设置页仅读取不触发fetch', async () => {
  const status = apiFixture('status'); await status.run()
  assert.equal(status.result().value.errors, undefined)
  assert.equal(status.calls[0][2].auto, true)
  const diagnostics = apiFixture('diagnostics'); await diagnostics.run()
  assert.equal(diagnostics.result().value.errors[0].message, 'sanitized detail')
  assert.equal(diagnostics.calls[0][2].auto, false)
  assert.equal(diagnostics.calls[0][2].force, false)
})

test('手动刷新显式force，HTTP授权只接受当前targetId而非URL', async () => {
  const refresh = apiFixture('refresh'); await refresh.run()
  assert.equal(refresh.calls[0][2].force, true)
  const targetId = 'a'.repeat(64)
  const grant = apiFixture('http-permission', { sessionId: 'session-test', targetId, allowed: true }); await grant.run()
  assert.deepEqual(grant.calls[0], ['permission', '/committed', targetId, true, { projectPathKey: '/original' }])
  assert.equal(grant.calls[1][2].auto, false)
  const bad = apiFixture('http-permission', { sessionId: 'session-test', targetId, allowed: true, url: 'http://arbitrary' }); await bad.run()
  assert.equal(bad.result().error.code, 'invalid-request'); assert.equal(bad.calls.length, 0)
  const forged = apiFixture('http-permission', { sessionId: 'session-test', targetId: 'invalid', allowed: true }); await forged.run()
  assert.equal(forged.result().error.code, 'invalid-request')
})

test('清空最近错误不启动fetch，非owner不能授权HTTP', async () => {
  const clear = apiFixture('clear-errors'); await clear.run()
  assert.equal(clear.calls[0][0], 'clear')
  assert.equal(clear.calls[1][2].auto, false)
  const denied = apiFixture('http-permission', { sessionId: 'session-test', targetId: 'a'.repeat(64), allowed: true }, { principal: { kind: 'viewer' } })
  await denied.run(); assert.equal(denied.result().error.code, 'forbidden'); assert.equal(denied.calls.length, 0)
})

test('RPC payload 维持8192字节上限，按UTF-8字节而非字符计数', async () => {
  const { ctx } = fixture()
  let calls = 0
  const handler = createStatusHandler(ctx, async () => { calls++; return {} }, { fields: ['sessionId', 'padding'] })
  const body = { sessionId: 'session-test', padding: '' }
  const overhead = Buffer.byteLength(JSON.stringify(body))
  body.padding = 'a'.repeat(8192 - overhead)
  assert.equal((await handler(endpoint('status'), body, undefined, owner)).ok, true)
  body.padding += 'a'
  assert.equal((await handler(endpoint('status'), body, undefined, owner)).error.code, 'invalid-request')
  body.padding = '中'.repeat(3000)
  assert.equal((await handler(endpoint('status'), body, undefined, owner)).error.code, 'invalid-request')
  assert.equal(calls, 1)
})

test('拒绝缺失payload、异常原型和非JSON字段', async () => {
  const { ctx } = fixture()
  const handler = createStatusHandler(ctx, () => assert.fail('不能查询Git'))
  const symbol = { sessionId: 'session-test', [Symbol('secret')]: 1 }
  const getter = { get sessionId() { throw new Error('/private/token') } }
  for (const payload of [undefined, new Date(), Object.create({ sessionId: 'session-test' }), symbol, getter]) {
    const result = await handler(endpoint('status'), payload, undefined, owner)
    assert.equal(result.error.code, 'invalid-request')
    assert.equal(JSON.stringify(result).includes('/private'), false)
  }
})

test('全部业务端点独立拒绝非owner与额外字段', async () => {
  for (const action of ['status', 'diagnostics', 'refresh', 'http-permission', 'clear-errors']) {
    const body = { sessionId: 'session-test', ...(action === 'http-permission' ? { targetId: 'a'.repeat(64), allowed: true } : {}) }
    for (const peer of [null, {}, { principal: { kind: 'viewer' } }, { principal: { kind: 'agent' } }]) {
      const f = apiFixture(action, body, peer)
      await f.run()
      assert.equal(f.result().error.code, 'forbidden')
      assert.deepEqual(f.calls, [])
    }
    const f = apiFixture(action, { ...body, args: ['fetch'] })
    await f.run()
    assert.equal(f.result().error.code, 'invalid-request')
    assert.deepEqual(f.calls, [])
  }
})

test('HTTP授权必须包含合法targetId与布尔allowed', async () => {
  for (const patch of [{ targetId: undefined }, { targetId: 'A'.repeat(64) }, { allowed: undefined }, { allowed: 'true' }, { allowed: 1 }]) {
    const f = apiFixture('http-permission', { sessionId: 'session-test', targetId: 'a'.repeat(64), allowed: true, ...patch })
    await f.run()
    assert.equal(f.result().error.code, 'invalid-request')
    assert.deepEqual(f.calls, [])
  }
})

test('未知或不匹配端点返回failure，不能误执行另一业务', async () => {
  for (const action of ['status', 'unknown', 'toString']) {
    const f = apiFixture(action)
    await f.run(endpoint('refresh'))
    assert.equal(f.result().error.code, 'unknown-endpoint')
    assert.deepEqual(f.calls, [])
  }
})

test('会话服务、目录服务、绑定、授权和状态异常均不泄露细节', async () => {
  for (const stage of ['session', 'host', 'cwd', 'bind', 'permission', 'status']) {
    const secret = '/private/token=secret'
    const fail = () => { throw new Error(secret) }
    const f = apiFixture('http-permission', { sessionId: 'session-test', targetId: 'a'.repeat(64), allowed: true }, owner,
      stage === 'bind' ? { bindProject: fail } : {})
    if (stage === 'session') f.ctx.sessions.get = fail
    if (stage === 'host') f.ctx.workingDirectory.host = fail
    if (stage === 'cwd') f.ctx.workingDirectory.get = fail
    if (stage === 'permission') f.service.setHttpPermission = fail
    if (stage === 'status') f.service.status = fail
    await f.run()
    assert.equal(f.result().error.code, 'unavailable')
    assert.equal(JSON.stringify(f.result()).includes(secret), false)
  }
  for (const code of ['invalid-permission', 'target-changed']) {
    const f = apiFixture('status')
    f.service.status = () => { throw Object.assign(new Error('/private'), { code }) }
    await f.run()
    assert.equal(f.result().error.code, 'target-changed')
    assert.equal(JSON.stringify(f.result()).includes('/private'), false)
  }
})

test('请求取消后不启动绑定或后续业务，且不把取消结果当成功', async () => {
  for (const stage of ['before', 'bind', 'permission', 'status']) {
    const controller = new AbortController()
    let binds = 0
    const f = apiFixture('http-permission', { sessionId: 'session-test', targetId: 'a'.repeat(64), allowed: true }, owner, {
      signal: controller.signal,
      bindProject: async () => { binds++; if (stage === 'bind') controller.abort(); return '/trusted-forge-project' },
    })
    if (stage === 'before') controller.abort()
    if (stage === 'permission') f.service.setHttpPermission = async () => { controller.abort() }
    if (stage === 'status') f.service.status = async () => { controller.abort(); return {} }
    await f.run()
    assert.equal(f.result().error.code, 'cancelled')
    assert.equal(binds, stage === 'before' ? 0 : 1)
    if (['before', 'bind', 'permission'].includes(stage)) assert.deepEqual(f.calls, [])
  }
})

test('可信绑定路径只用于Forge项目身份，实际查询仍使用Host会话目录', async () => {
  const f = apiFixture('refresh', undefined, owner, { bindProject: async () => '/trusted-forge-project' })
  await f.run()
  assert.equal(f.calls[0][1], '/committed')
  assert.equal(f.calls[0][2].projectPathKey, '/trusted-forge-project')
})

test('清理等待异步RPC与服务，单个同步或异步失败不跳过其他清理', async () => {
  const events = []
  let releaseRpc, releaseService
  const rpcDone = new Promise(resolve => { releaseRpc = resolve })
  const serviceDone = new Promise(resolve => { releaseService = resolve })
  const ctx = {
    connection: { rpc: { handle: () => async () => { events.push('rpc-start'); await rpcDone; events.push('rpc-end'); throw new Error('rpc-off') } } },
    on(event) { return () => { events.push(event); if (event === 'api-session/added') throw new Error('listener-off') } },
  }
  const dispose = attachApi(ctx, { dispose: async () => { events.push('service-start'); await serviceDone; events.push('service-end') } })
  let settled = false
  const cleaning = dispose().finally(() => { settled = true })
  const rejection = assert.rejects(cleaning, error => error instanceof AggregateError && error.errors.length === 2)
  await Promise.resolve()
  assert.equal(settled, false)
  assert.ok(events.includes('api-session/status'))
  assert.ok(events.includes('service-start'))
  releaseRpc()
  await Promise.resolve()
  assert.equal(settled, false)
  releaseService()
  await rejection
  assert.ok(events.includes('rpc-end'))
  assert.ok(events.includes('service-end'))
})
