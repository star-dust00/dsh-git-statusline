// 静态契约始终执行；已安装 DSH 的校验通过其运行时读取，兼容 Desktop ASAR。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

test('清单使用明确的 engines.dsh 与 React 19 契约', () => {
  assert.equal(manifest.engines.dsh, '>=0.3.0-rc.1 <0.4.0-0')
  assert.equal(manifest.peerDependencies.react, '^19.3.1')
  assert.equal(manifest.peerDependencies['@deepseek-ai/cordis'], '~4.2.0')
  assert.equal(manifest.dsh.client.platform, 'web')
})

test('客户端模块标识与包名一致，仅从模块表加载 React', () => {
  const match = source.match(/__ModuleLoader__\.load\(\s*\{\s*id:\s*['"]([^'"]+)['"]/)
  assert.ok(match)
  assert.equal(match[1], manifest.name)
  assert.deepEqual([...source.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(item => item[1]), ['react'])
  assert.equal(source.includes('ctx.uiSession'), false)
  assert.equal(source.includes('ctx.sessions.list'), false)
  assert.ok(source.includes('props.useSessions'))
})

test('使用已安装 DSH 验证版本闸门及实际注入模块（含 ASAR）', {
  skip: !process.env.DSH_INSTALL_DIR ? '未指定 DSH_INSTALL_DIR；本测试未验证实际 DSH' : false,
}, () => {
  const script = `
    const fs = require('node:fs');
    const {createRequire} = require('node:module');
    const {pathToFileURL} = require('node:url');
    const path = require('node:path');
    const resolve = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
    const manifest = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    (async () => {
      const app = await import(pathToFileURL(resolve.resolve('@deepseek-ai/dsh-app-boot')).href);
      const checked = ['0.2.2', '0.3.0-rc.1', '0.3.0', '0.3.9', '0.4.0'].map(version => ({
        version, accepted: app.evaluatePluginCompatibility(manifest, {}, version) === undefined,
      }));
      const runtime = app.evaluatePluginCompatibility(manifest);
      const modules = manifest.dsh.client.inject.map(id => {
        const file = resolve.resolve(id + '/package.json');
        const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
        const entry = resolve.resolve(id + '/client');
        return {id, web: pkg.dsh?.client?.platform === 'web', exists: fs.existsSync(entry)};
      });
      console.log(JSON.stringify({checked, runtime: runtime ?? null, modules}));
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `
  const executable = process.env.DSH_NODE_EXECUTABLE || process.execPath
  const output = execFileSync(executable, ['-e', script, fileURLToPath(new URL('../package.json', import.meta.url))], {
    encoding: 'utf8', timeout: 20000, windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  const result = JSON.parse(output.trim())
  assert.equal(result.runtime, null, JSON.stringify(result.runtime))
  assert.deepEqual(result.checked.map(item => item.accepted), [false, true, true, true, false])
  assert.ok(result.modules.every(item => item.web && item.exists), JSON.stringify(result.modules))
})
