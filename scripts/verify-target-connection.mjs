// 使用已校验的目标发布包，不安装软件、不修改 profile；不能替代完整 DSH 界面验收。
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'

const target = process.env.DSH_TARGET_PACKAGES_DIR
assert.ok(target, '请用 DSH_TARGET_PACKAGES_DIR 指定隔离目标目录；该目录下应包含 node_modules')
const targetRoot = resolve(target)
const actualPlugin = await import(process.env.DSH_PLUGIN_ENTRY
  ? pathToFileURL(resolve(process.env.DSH_PLUGIN_ENTRY)).href
  : new URL('../lib/index.js', import.meta.url).href)
const targetRequire = createRequire(join(targetRoot, 'package.json'))
const expected = {
  '@deepseek-ai/cordis': '4.3.0',
  '@deepseek-ai/cordis-plugin-loader': '1.3.0',
  '@deepseek-ai/dsh-client-connection': '0.4.0-rc.2',
}
for (const [name, version] of Object.entries(expected)) {
  const pkg = JSON.parse(await readFile(targetRequire.resolve(`${name}/package.json`), 'utf8'))
  assert.equal(pkg.version, version, `${name} 不是指定目标版本`)
}
const load = name => import(pathToFileURL(targetRequire.resolve(name)).href)
const { Context, Service } = await load('@deepseek-ai/cordis')
const { Loader } = await load('@deepseek-ai/cordis-plugin-loader')
const connectionPlugin = await load('@deepseek-ai/dsh-client-connection')
const { installConnection } = await load('@deepseek-ai/dsh-client-connection/client')
const repo = await mkdtemp(join(tmpdir(), 'dsh-statusline-plus-target-'))
const git = args => execFileSync('git', ['-C', repo, ...args], { windowsHide: true, encoding: 'utf8' })
git(['init', '-b', 'target-smoke'])
await writeFile(join(repo, 'probe.txt'), 'target integration\n')
git(['add', 'probe.txt'])
git(['-c', 'user.name=Integration Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', '测试目标连接'])
assert.equal(git(['remote']), '')
const host = new Context()
const routes = new Map()
const session = { id: 'local', header: { cwd: repo } }
let remote = false
class Sessions extends Service {
  constructor(ctx) { super(ctx, 'sessions') }
  get(id) { return id === session.id ? session : undefined }
}
class WorkingDirectory extends Service {
  constructor(ctx) { super(ctx, 'workingDirectory') }
  get() { return repo }
  host() { return remote ? 'remote-fixture' : undefined }
}
// 只替代 WebServer 注册表；Connection 的 Node HTTP 桥及解码逻辑均为目标发布代码。
class WebServer extends Service {
  constructor(ctx) { super(ctx, 'webServer'); this.host = '127.0.0.1'; this.protocol = 'http:' }
  register(route) {
    assert.equal(routes.has(route.path), false)
    routes.set(route.path, route)
    return async () => { routes.delete(route.path) }
  }
}
let server, client, gateway
try {
  host.plugin(Sessions)
  host.plugin(WorkingDirectory)
  host.plugin(WebServer)
  host.plugin(connectionPlugin)
  await new Promise(resolve => setImmediate(resolve))
  gateway = host.connection.rpc.intercept('/api', () => true, async () => ({ ok: true, value: 'gateway' }))
  let peer = host.connection.browserPeer
  server = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname
      const route = [...routes.values()].find(row => pathname.startsWith(`${row.path}/`))
      if (!route) { res.writeHead(404); res.end(); return }
      await route.handler(req, res, peer)
    } catch { res.writeHead(500); res.end('fixture failure') }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/`
  client = new Context()
  installConnection(client, { transport: { fetch: (route, init) => fetch(new URL(route, base), init) } })
  host.plugin(Loader, { baseUrl: import.meta.url })
  await new Promise(resolve => setImmediate(resolve))
  const loader = host.loader
  loader.commit = () => {}
  loader.builtins.actual = actualPlugin
  const mount = async () => {
    await loader.root.create({ id: 'actual', name: 'cordis:actual' })
    await loader.await()
    assert.ok(routes.has('/git-statusline-plus'))
  }
  const call = (action, payload = { sessionId: 'local' }) => client.connection.rpc.call(
    '/git-statusline-plus', `git-statusline-plus/${action}`, payload,
  )
  await mount()
  const status = await call('status')
  assert.equal(status.ok, true)
  assert.equal(status.value.repositories[0].branch, 'target-smoke')
  console.log('PASS 真实目标 Client → HTTP → Host → 生产插件 → 本地 Git')
  assert.equal((await call('status', { sessionId: 'local', cwd: repo })).error.code, 'invalid-request')
  assert.equal((await call('status', { sessionId: 'local', extra: true })).error.code, 'invalid-request')
  console.log('PASS 目录注入和额外字段拒绝')
  peer = { principal: { kind: 'guest' } }
  assert.equal((await call('status')).error.code, 'forbidden')
  peer = host.connection.browserPeer
  remote = true
  assert.equal((await call('status')).error.code, 'remote-host-unsupported')
  remote = false
  console.log('PASS 非 owner 与远程执行主机拒绝')
  assert.deepEqual(await client.connection.rpc.call('/api', 'gateway/probe', {}), { ok: true, value: 'gateway' })
  console.log('PASS 不占用 Gateway /api interceptor')
  const fiber = loader.store.actual.fiber
  loader.root.remove('actual')
  await fiber.await()
  assert.equal(routes.has('/git-statusline-plus'), false)
  assert.ok(routes.has('/api'))
  await mount()
  assert.equal((await call('status')).ok, true)
  console.log('PASS 真实 Loader 卸载清理、重挂载与状态请求')
} finally {
  // 先停止业务，最后关闭仅本脚本创建的环回测试监听器。
  const disposals = await Promise.allSettled([
    async () => { await gateway?.() },
    async () => { await client?.fiber.dispose() },
    async () => { await host.fiber.dispose() },
  ].map(dispose => dispose()))
  if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  await rm(repo, { recursive: true, force: true })
  const errors = disposals.filter(item => item.status === 'rejected').map(item => item.reason)
  if (errors.length) throw new AggregateError(errors, '目标测试清理失败')
}
console.log('PASS 目标发布包集成；sessions、workingDirectory、WebServer 为 fixture，未验证完整 DSH/Desktop UI')
