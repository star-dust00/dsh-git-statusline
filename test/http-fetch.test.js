import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { createUpstreamService } from '../lib/upstream.js'

const exec = promisify(execFile)
const git = async (cwd, args) => (await exec('git', ['-C', cwd, ...args], { timeout: 10000 })).stdout.trim()

test('真实本地HTTP获取未知远程提交，不修改普通upstream引用或工作树', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-http-fetch-'))
  const source = join(root, 'source'), client = join(root, 'client'), remote = join(root, 'remote.git')
  let server, service
  t.after(async () => {
    await service?.dispose()
    if (server) await new Promise(accept => { server.closeAllConnections(); server.close(accept) })
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep) && root.includes('dsh-http-fetch-'))
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(source)
  await git(source, ['init', '-b', 'main'])
  await git(source, ['config', 'user.name', 'Fixture'])
  await git(source, ['config', 'user.email', 'fixture@example.invalid'])
  await writeFile(join(source, 'file.txt'), 'one\n')
  await git(source, ['add', 'file.txt']); await git(source, ['commit', '-m', 'one'])
  await writeFile(join(source, 'file.txt'), 'two\n')
  await git(source, ['commit', '-am', 'two'])
  await git(root, ['clone', source, client])
  await git(client, ['reset', '--hard', 'HEAD~1'])
  const originalHead = await git(client, ['rev-parse', 'HEAD'])
  const originalUpstream = await git(client, ['rev-parse', 'refs/remotes/origin/main'])
  const originalWorktree = await readFile(join(client, 'file.txt'), 'utf8')
  await writeFile(join(source, 'file.txt'), 'three\n')
  await git(source, ['commit', '-am', 'three'])
  await git(root, ['clone', '--bare', source, remote])
  await git(remote, ['update-server-info'])

  let requests = 0
  server = createServer(async (req, res) => {
    requests++
    assert.equal(req.headers.authorization, undefined)
    const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
    const file = resolve(remote, `.${path}`)
    if (!file.startsWith(resolve(remote) + sep)) { res.writeHead(403); res.end(); return }
    try {
      const content = await readFile(file)
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': content.length })
      res.end(content)
    } catch { res.writeHead(404); res.end() }
  })
  await new Promise(accept => server.listen(0, '127.0.0.1', accept))
  const url = `http://127.0.0.1:${server.address().port}/`
  await git(client, ['remote', 'set-url', 'origin', url])
  const emptyGlobal = join(root, 'empty-gitconfig')
  await writeFile(emptyGlobal, '')
  service = createUpstreamService({ resolveEnvironment: async () => ({
    env: { GIT_CONFIG_GLOBAL: emptyGlobal, GIT_CONFIG_NOSYSTEM: '1', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' },
    args: ['-c', 'http.proxy='], mode: 'system-anonymous',
  }) })
  const before = await service.status(client, { auto: false, projectPathKey: root })
  assert.equal(before.repositories[0].refresh.code, 'unsafe-http')
  assert.equal(requests, 0)
  await service.setHttpPermission(client, before.repositories[0].refresh.targetId, true, { projectPathKey: root })
  await service.status(client, { projectPathKey: root })
  // 等实际后台任务完成；无人为 sleep，元数据读取本身是有界 Git 操作。
  let result
  for (let attempt = 0; attempt < 100; attempt++) {
    result = await service.status(client, { auto: false, projectPathKey: root })
    if (result.repositories[0].refresh.state !== 'refreshing') break
  }
  assert.equal(result.repositories[0].refresh.state, 'ready', JSON.stringify(result.errors))
  assert.equal(result.repositories[0].countsSource, 'remote')
  assert.equal(result.repositories[0].ahead, 0)
  assert.equal(result.repositories[0].behind, 2)
  assert.ok(requests > 0)
  assert.equal(await git(client, ['rev-parse', 'HEAD']), originalHead)
  assert.equal(await git(client, ['rev-parse', 'refs/remotes/origin/main']), originalUpstream)
  assert.equal(await readFile(join(client, 'file.txt'), 'utf8'), originalWorktree)
})
