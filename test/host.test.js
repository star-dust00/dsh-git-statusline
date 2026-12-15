import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createStatusHandler, createApiHandler, apply, inject, attachSessionStatusListener, attachSessionAddedListener } from '../lib/index.js'

function fixture({ peer = { principal: { kind: 'owner' } }, method = 'POST', body = '{"sessionId":"session-test"}', contentType = 'application/json', exists = true, remote = false, fails = false } = {}) {
  let queried
  const session = { id: 'session-test', header: { cwd: '/obsolete' } }
  const ctx = {
    sessions: { get: id => exists && id === session.id ? session : undefined },
    workingDirectory: { get: value => { assert.equal(value, session); return '/committed-project' }, host: () => remote ? { id: 'ssh', cwd: '/remote' } : undefined },
  }
  const req = Readable.from([Buffer.from(body)])
  req.method = method
  req.headers = { 'content-type': contentType }
  const res = {
    headers: {}, setHeader(key, value) { this.headers[key] = value },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers) },
    end(value) { this.body = JSON.parse(value) },
  }
  return {
    res,
    queried: () => queried,
    run: () => createStatusHandler(ctx, async cwd => {
      queried = cwd
      if (fails) throw new Error('sensitive filesystem path')
      return { repositories: [{ name: 'frontend', branch: 'main' }], truncated: false }
    })(req, res, peer),
  }
}

test('仅根据已提交的会话目录读取，不使用旧 header 路径', async () => {
  const f = fixture(); await f.run()
  assert.equal(f.res.status, 200)
  assert.equal(f.queried(), '/committed-project')
  assert.equal(f.res.headers['cache-control'], 'no-store')
  assert.equal(f.res.body.value.repositories[0].branch, 'main')
})

for (const [title, options, status] of [
  ['未认证访问', { peer: null }, 403],
  ['分享读者', { peer: { principal: { kind: 'viewer' } } }, 403],
  ['错误方法', { method: 'GET' }, 405],
  ['跨站简单请求', { contentType: 'text/plain' }, 415],
  ['任意客户端目录', { body: '{"sessionId":"session-test","cwd":"/private"}' }, 400],
  ['非对象 JSON', { body: 'null' }, 400],
  ['非法 JSON', { body: '{' }, 400],
  ['空标识', { body: '{"sessionId":" "}' }, 400],
  ['超大请求', { body: ' '.repeat(8193) }, 400],
  ['未活动会话', { exists: false }, 404],
  ['远程执行主机', { remote: true }, 409],
]) {
  test(`${title}被拒绝且不会启动 Git`, async () => {
    const f = fixture(options); await f.run()
    assert.equal(f.res.status, status)
    assert.equal(f.queried(), undefined)
  })
}

test('读取失败报告原因类别而不泄露底层路径', async () => {
  const f = fixture({ fails: true }); await f.run()
  assert.equal(f.res.status, 503)
  assert.equal(f.res.body.error, 'Git branches unavailable')
})

test('Host 全部路由声明认证，卸载清理全部注册、事件与后台服务', async () => {
  const routes = []
  const listeners = new Map()
  let disposed = 0, cleanup, eventOff = false
  apply({
    effect(fn) { cleanup = fn() },
    webServer: { register(value) { routes.push(value); return () => { disposed++ } } },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(fn)
      return () => { eventOff = true }
    },
    sessions: { get() { return undefined } },
    workingDirectory: { get() { return '/x' }, host() { return undefined } },
  })
  assert.equal(routes.length, 5)
  assert.ok(routes.every(route => route.auth === 'required'))
  assert.deepEqual(routes.map(route => route.path), [
    '/git-statusline/status', '/git-statusline/diagnostics', '/git-statusline/refresh',
    '/git-statusline/http-permission', '/git-statusline/clear-errors',
  ])
  assert.deepEqual(inject, ['webServer', 'sessions', 'workingDirectory'])
  assert.ok(listeners.has('api-session/status'), '监听会话运行状态事件')
  assert.ok(listeners.has('api-session/added'), '监听会话首次打开事件')
  await cleanup()
  assert.equal(disposed, 5)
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
  }, { refreshChangesIfEmpty: async cwd => { calls.push(cwd) } })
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

function apiFixture(action, body = { sessionId: 'session-test' }, peer = { principal: { kind: 'owner' } }) {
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
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.method = 'POST'; req.headers = { 'content-type': 'application/json' }
  const res = { setHeader() {}, writeHead(status) { this.status = status }, end(text) { this.body = JSON.parse(text) } }
  return { calls, res, run: () => createApiHandler(ctx, service, action)(req, res, peer) }
}

test('状态栏不暴露具体错误，设置页仅读取不触发fetch', async () => {
  const status = apiFixture('status'); await status.run()
  assert.equal(status.res.body.value.errors, undefined)
  assert.equal(status.calls[0][2].auto, true)
  const diagnostics = apiFixture('diagnostics'); await diagnostics.run()
  assert.equal(diagnostics.res.body.value.errors[0].message, 'sanitized detail')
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
  assert.equal(bad.res.status, 400); assert.equal(bad.calls.length, 0)
  const forged = apiFixture('http-permission', { sessionId: 'session-test', targetId: 'invalid', allowed: true }); await forged.run()
  assert.equal(forged.res.status, 400)
})

test('清空最近错误不启动fetch，非owner不能授权HTTP', async () => {
  const clear = apiFixture('clear-errors'); await clear.run()
  assert.equal(clear.calls[0][0], 'clear')
  assert.equal(clear.calls[1][2].auto, false)
  const denied = apiFixture('http-permission', { sessionId: 'session-test', targetId: 'a'.repeat(64), allowed: true }, { principal: { kind: 'viewer' } })
  await denied.run(); assert.equal(denied.res.status, 403); assert.equal(denied.calls.length, 0)
})
