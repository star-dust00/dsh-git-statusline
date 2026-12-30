// 生成真实 Client 组件的隔离预览；RPC 数据为示例，不是完整 DSH 截图。
import assert from 'node:assert/strict'
import { mkdir, readdir, writeFile, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve, join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
const root = fileURLToPath(new URL('../', import.meta.url))
assert.ok(process.env.DSH_TARGET_PACKAGES_DIR, '请指定 DSH_TARGET_PACKAGES_DIR')
const reactRoot = resolve(process.env.DSH_TARGET_PACKAGES_DIR, 'node_modules/@deepseek-ai/dsh-client-ui-react/lib')
const scripts = (await readdir(reactRoot)).filter(name => /^client(?:\..+)?\.js$/.test(name)).map(name => pathToFileURL(join(reactRoot, name)).href)
scripts.push(pathToFileURL(join(root, 'lib/client.js')).href)
const bootstrap = () => {
  const records = new Map(), cache = new Map()
  const react = '@deepseek-ai/dsh-client-ui-react'
  const aliases = { react: `${react}/client.react.js`, 'react-dom/client': `${react}/client.react-dom-client.js`, 'react-dom': `${react}/client.react-dom.js`, 'react/jsx-runtime': `${react}/client.react-jsx-runtime.js` }
  window.__ModuleLoader__ = {
    load(row) { records.set(row.chunk ? `${row.id}/${row.chunk}` : row.id, row) },
    get(name) {
      name = aliases[name] ?? name
      if (cache.has(name)) return cache.get(name)
      const row = records.get(name)
      if (!row) throw new Error(`Missing preview module ${name}`)
      const value = row.factory(dep => window.__ModuleLoader__.get(dep.startsWith('./') ? `${row.id}/${dep.slice(2)}` : dep))
      cache.set(name, value)
      return value
    },
  }
}
const render = () => {
  const loader = window.__ModuleLoader__
  const React = loader.get('react'), { createRoot } = loader.get('react-dom/client')
  const h = React.createElement
  const registrations = new Map(), dictionaries = new Map()
  const data = {
    repositories: [
      { name: 'frontend', path: '/example/frontend', branch: 'feat/dashboard', upstream: 'origin/feat/dashboard', ahead: 2, behind: 0, insertions: 48, deletions: 12, changesAt: Date.now(), countsSource: 'remote', refresh: { protocol: 'https', credentialMode: 'system', state: 'ready', lastSuccess: Date.now(), nextAttempt: Date.now() + 300000 } },
      { name: 'backend', path: '/example/backend', branch: 'main', upstream: 'origin/main', ahead: 0, behind: 3, insertions: 0, deletions: 0, changesAt: Date.now(), countsSource: 'remote', refresh: { protocol: 'https', credentialMode: 'system', state: 'ready' } },
      { name: 'tools', path: '/example/tools', branch: 'main', upstream: null, ahead: null, behind: null, insertions: 6, deletions: 1, changesAt: Date.now(), refresh: {} },
    ], errors: [], truncated: false,
  }
  const state = { byId: { preview: { sessionId: 'preview', retainedBy: { mainView: 1 }, cwd: '/example' } }, order: ['preview'] }
  const props = { wide: true, sessionId: 'preview', close() {}, useSessions: selector => selector(state) }
  window.localStorage.setItem('dsh-git-statusline-plus:config', JSON.stringify({ position: 'sidebar', rotate: false, rotateSec: 5 }))
  loader.get('dsh-git-statusline-plus').apply({
    slots: {
      inject(_slot, callback) { return callback() },
      register(row, component) { registrations.set(row.name, component); return () => registrations.delete(row.name) },
    },
    locale: {
      register(_namespace, locale, dictionary) { dictionaries.set(locale, dictionary); return () => {} },
      bind() { return key => dictionaries.get('zh')?.[key] ?? key },
    },
    effect(callback) { callback() },
    connection: { rpc: { async call() { return { ok: true, value: data } } } },
  })
  const Sidebar = registrations.get('sidebar.footer.action')
  const Settings = registrations.get('settings.section')
  createRoot(document.getElementById('sidebar')).render(h(Sidebar, props))
  createRoot(document.getElementById('settings')).render(h(Settings, props))
  window.previewReady = true
}
const html = [
  '<!doctype html><html lang="zh"><meta charset="utf-8"><title>Git statusline Plus — component preview</title>',
  '<style>:root{color-scheme:dark;--dsw-alias-bg-layer-1:#20262e;--dsw-alias-bg-overlay:#252c35;--dsw-alias-label-primary:#e7ecf2;--dsw-alias-label-secondary:#a4b0c0;--dsw-alias-border-l1:#3b4551;--dsw-alias-success-primary:#62c79b;--dsw-alias-success-secondary:#82dba9;--dsw-alias-warning-primary:#e9b968;--dsw-alias-error-primary:#ee8990}*{box-sizing:border-box}body{margin:0;background:#151a21;color:#e7ecf2;font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif;padding:34px}h1{margin:0;font-size:26px}p{margin:6px 0 22px;color:#a4b0c0}.layout{display:grid;grid-template-columns:440px 1fr;gap:24px}.panel{border:1px solid #3b4551;border-radius:12px;padding:20px;background:#1b2129}h2{font-size:15px;margin:0 0 12px}.sidebar-panel{height:350px;display:flex;flex-direction:column;justify-content:space-between}#sidebar{position:relative;margin-bottom:8px}#settings{font-size:12px}.caption{font-size:11px;color:#8896a9}.settings-panel{max-height:none}button,select,input{font:inherit}a{color:#93b6f5}</style>',
  '<h1>Git 状态栏增强版</h1><p>组件预览 · 示例仓库数据 · 目标发布版 React 渲染</p>',
  '<div class="layout"><section class="panel sidebar-panel"><div><h2>多仓库菜单</h2><div class="caption">使用真实 Client 组件；非完整 DSH 界面验收截图</div></div><div id="sidebar"></div></section><section class="panel settings-panel"><h2>设置与诊断</h2><div id="settings"></div></section></div>',
  `<script>(${bootstrap.toString()})()</script>`,
  ...scripts.map((_src, index) => `<script src="/preview-script/${index}.js"></script>`),
  `<script>(${render.toString()})()</script></html>`,
].join('\n')
const output = join(root, '.dsh/tmp/statusline-plus-preview.html')
await mkdir(join(root, '.dsh/tmp'), { recursive: true })
await writeFile(output, html)
console.log(output)
if (process.argv.includes('--serve')) {
  // 仅提供已知预览文档与选定源码，不暴露仓库目录或其他本机文件。
  const resources = new Map([['/', { body: html, type: 'text/html; charset=utf-8' }]])
  for (const [index, src] of scripts.entries()) {
    resources.set(`/preview-script/${index}.js`, { body: await readFile(new URL(src)), type: 'text/javascript; charset=utf-8' })
  }
  const server = createServer((req, res) => {
    const item = req.method === 'GET' && resources.get(req.url)
    if (!item) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'Content-Type': item.type, 'Cache-Control': 'no-store' })
    res.end(item.body)
  })
  server.listen(0, '127.0.0.1', () => console.log(`PREVIEW http://127.0.0.1:${server.address().port}/`))
  const stop = () => server.close(() => process.exit(0))
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}
