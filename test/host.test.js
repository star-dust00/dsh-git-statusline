import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createStatusHandler, apply, inject } from '../lib/index.js'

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

test('Host 路由声明认证，并把 disposer 交给 effect', () => {
  let route, disposed = false, cleanup
  apply({
    effect(fn) { cleanup = fn() },
    webServer: { register(value) { route = value; return () => { disposed = true } } },
  })
  assert.equal(route.auth, 'required')
  assert.equal(route.path, '/git-statusline/status')
  assert.deepEqual(inject, ['webServer', 'sessions', 'workingDirectory'])
  cleanup(); assert.equal(disposed, true)
})
