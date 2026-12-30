// 静态契约、模拟版本矩阵与真实目标验收分开，避免把旧宿主通过当成新版兼容。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const TARGET = '0.4.0-rc.2'
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const host = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

function installedProbe() {
  const script = [
    "const fs = require('node:fs');",
    "const {createRequire} = require('node:module');",
    "const {pathToFileURL} = require('node:url');",
    "const path = require('node:path');",
    "const anchor = process.env.DSH_COMPAT_INSTALL_DIR || process.env.DSH_INSTALL_DIR;",
    "const resolve = createRequire(path.join(anchor, 'package.json'));",
    "const installed = JSON.parse(fs.readFileSync(path.join(anchor, 'package.json'), 'utf8'));",
    "const manifest = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));",
    "(async () => {",
    "  const app = await import(pathToFileURL(resolve.resolve('@deepseek-ai/dsh-app-boot')).href);",
    "  const checked = ['0.3.0-rc.5', '0.3.0', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.9', '0.5.0-alpha.1', '0.5.0'].map(version => ({",
    "    version, accepted: app.evaluatePluginCompatibility(manifest, {}, version) === undefined,",
    "  }));",
    "  const runtime = app.evaluatePluginCompatibility(manifest, {}, installed.version);",
    `  const modules = installed.version === '${TARGET}' ? manifest.dsh.client.inject.map(id => {`,
    "    const pkg = JSON.parse(fs.readFileSync(resolve.resolve(id + '/package.json'), 'utf8'));",
    "    const entry = resolve.resolve(id + '/client');",
    "    return {id, version: pkg.version, web: pkg.dsh?.client?.platform === 'web', exists: fs.existsSync(entry)};",
    "  }) : [];",
    "  const cordis = JSON.parse(fs.readFileSync(resolve.resolve('@deepseek-ai/cordis/package.json'), 'utf8'));",
    "  console.log(JSON.stringify({name: installed.name, version: installed.version, cordis: cordis.version, checked, runtime: runtime ?? null, modules}));",
    "})().catch(error => { console.error(error); process.exitCode = 1; });",
  ].join('\n')
  const executable = process.env.DSH_COMPAT_NODE_EXECUTABLE || process.env.DSH_NODE_EXECUTABLE || process.execPath
  return JSON.parse(execFileSync(executable, ['-e', script, fileURLToPath(new URL('../package.json', import.meta.url))], {
    encoding: 'utf8', timeout: 20000, windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  }).trim())
}

let probe
function getProbe() { return probe ??= installedProbe() }
const hasInstall = Boolean(process.env.DSH_COMPAT_INSTALL_DIR || process.env.DSH_INSTALL_DIR)

test('清单声明增强版独立身份与 DSH 0.4 rc2 契约', () => {
  assert.equal(manifest.name, 'dsh-git-statusline-plus')
  assert.equal(manifest.version, '0.5.0')
  assert.equal(manifest.engines.dsh, '>=0.4.0-rc.2 <0.5.0-0')
  assert.equal(manifest.peerDependencies.react, '^19.3.1')
  assert.equal(manifest.peerDependencies['@deepseek-ai/cordis'], '~4.3.0')
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-connection'))
  assert.ok(manifest.repository.url.includes('star-dust00/'))
})

test('客户端模块与包名一致，共享 React；两端使用 Connection 而非 WebServer', () => {
  const match = source.match(/__ModuleLoader__\.load\(\s*\{\s*id:\s*['"]([^'"]+)['"]/)
  assert.ok(match)
  assert.equal(match[1], manifest.name)
  assert.deepEqual([...source.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(item => item[1]), ['react'])
  assert.equal(source.includes('ctx.uiSession'), false)
  assert.equal(source.includes('ctx.sessions.list'), false)
  assert.ok(source.includes('props.useSessions'))
  assert.ok(source.includes('ctx.connection.rpc.call'))
  assert.equal(/\bfetch\s*\(/.test(source), false)
  assert.equal(host.includes('ctx.webServer'), false)
  assert.ok(host.includes('ctx.connection.rpc.handle'))
})

test('使用宿主闸门模拟版本矩阵（不代表目标运行验收）', {
  skip: !hasInstall ? '未指定 DSH 安装位置；未执行官方版本闸门' : false,
}, () => {
  assert.deepEqual(getProbe().checked.map(item => item.accepted), [false, false, false, true, true, true, false, false])
})

test('真实目标 DSH 0.4.0-rc.2 的版本闸门与模块导出（不等于界面验收）', t => {
  if (!hasInstall) {
    assert.notEqual(process.env.DSH_REQUIRE_TARGET, '1', '要求目标验收但没有 DSH 安装位置')
    t.skip('未指定目标安装位置；未验证真实目标 DSH')
    return
  }
  const result = getProbe()
  assert.equal(result.name, '@deepseek-ai/dsh')
  if (result.version !== TARGET) {
    assert.notEqual(process.env.DSH_REQUIRE_TARGET, '1', `要求 ${TARGET}，实际是 ${result.version}`)
    t.skip(`实际宿主 ${result.version}，不是目标 ${TARGET}；未验证目标兼容`)
    return
  }
  assert.equal(result.runtime, null, JSON.stringify(result.runtime))
  assert.match(result.cordis, /^4\.3\./)
  assert.equal(result.modules.length, manifest.dsh.client.inject.length)
  assert.ok(result.modules.every(item => item.version === TARGET && item.web && item.exists), JSON.stringify(result.modules))
})
