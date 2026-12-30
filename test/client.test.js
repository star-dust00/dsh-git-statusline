import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const CONFIG_KEY = 'dsh-git-statusline-plus:config'
const LEGACY_CONFIG_KEY = 'dsh-git-statusline:config'
function harness({ config = null, legacyConfig = null, result = null, confirmImpl = () => false, rpcImpl = async () => ({ ok: true, value: { repositories: [], truncated: false } }) } = {}) {
  const registrations = new Map(), disposers = [], effects = [], changes = [], slotOptions = [], localeCalls = [], effectTags = []
  const windowListeners = new Map(), documentListeners = new Map(), timers = new Map()
  let module, moduleId, serial = 0, rpcCalls = 0
  const storage = new Map([[CONFIG_KEY, config], [LEGACY_CONFIG_KEY, legacyConfig]])
  const storageReads = [], storageWrites = []
  const runtime = { current: null }
  const stateValues = [result]
  let stateIndex = 0
  const React = {
    createElement(type, props, ...children) { return { type, props: { ...props, children } } },
    useCallback: fn => fn,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState: (initial) => {
      const index = stateIndex++
      if (!(index in stateValues)) stateValues[index] = initial
      return [stateValues[index], value => {
        const next = typeof value === 'function' ? value(stateValues[index]) : value
        stateValues[index] = next; changes.push(next)
      }]
    },
    useRef: () => runtime,
    useEffect(fn, deps) { fn.deps = deps; effects.push(fn) },
  }
  const win = {
    __ModuleLoader__: { load: value => { moduleId = value.id; module = value.factory(id => { assert.equal(id, 'react'); return React }) } },
    localStorage: {
      getItem: key => { storageReads.push(key); return storage.get(key) ?? null },
      setItem: (key, value) => { storageWrites.push({ key, value }); storage.set(key, value) },
      removeItem: () => assert.fail('Configuration migration must not delete stored preferences'),
    },
    confirm: confirmImpl,
    setInterval(fn) { const id = ++serial; timers.set(id, fn); return id },
    clearInterval: id => timers.delete(id),
    addEventListener: (key, fn) => {
      if (!windowListeners.has(key)) windowListeners.set(key, new Set())
      windowListeners.get(key).add(fn)
    },
    removeEventListener: (key, fn) => windowListeners.get(key)?.delete(fn),
    document: {
      hidden: false,
      addEventListener: (key, fn) => {
        if (!documentListeners.has(key)) documentListeners.set(key, new Set())
        documentListeners.get(key).add(fn)
      },
      removeEventListener: (key, fn) => documentListeners.get(key)?.delete(fn),
      __listeners: key => documentListeners.get(key) ?? new Set(),
    },
  }
  vm.runInNewContext(source, {
    window: win, AbortController, console,
    fetch: () => assert.fail('Client must use the connection RPC, never global fetch'),
  })
  const ctx = {
    connection: { rpc: { call: (route, operation, data, signal) => {
      assert.equal(route, '/git-statusline-plus')
      assert.match(operation, /^git-statusline-plus\/(status|diagnostics|refresh|http-permission|clear-errors)$/)
      assert.ok(signal instanceof AbortSignal)
      rpcCalls++
      return rpcImpl(operation, { data, signal })
    } } },
    locale: { bind: ns => { localeCalls.push(['bind', ns]); return key => key }, register: (...args) => { localeCalls.push(['register', ...args]); return () => {} } },
    effect(fn, tag) { effectTags.push(tag); disposers.push(fn()) },
    slots: {
      inject(_key, fn) { const dispose = fn(); return dispose },
      register(options, component) {
        slotOptions.push(options)
        registrations.set(options.name, component)
        return () => registrations.delete(options.name)
      },
    },
  }
  module.apply(ctx)
  function render(state, position = 'sidebar.footer.action', props = {}) {
    const entry = registrations.get(position)
    assert.ok(entry)
    stateIndex = 0
    const element = entry({ useSessions: selector => selector(state), wide: true, ...props })
    return element && typeof element.type === 'function' ? element.type(element.props) : element
  }
  return { module, moduleId, registrations, slotOptions, localeCalls, effectTags, effects, changes, timers, win, render,
    storage, storageReads, storageWrites, stored: () => storage.get(CONFIG_KEY), rpcCalls: () => rpcCalls,
    dispose() { for (const fn of disposers) fn?.() } }
}
const state = { byId: { current: { id: 'current', cwd: '/project', retainedBy: { mainView: 1 } } } }
const POSITION_COUNT = 5
// 定位 inspection effect：其 deps 为 [sessionId, cwd, kind]，不受新增轮换 effect 干扰。
function inspectionEffect(effects, offset = 0) {
  const matches = effects.filter(e => Array.isArray(e.deps) && e.deps.length === 3
    && (e.deps[2] === 'status' || e.deps[2] === 'diagnostics'))
  assert.ok(matches.length > offset)
  return matches[offset]
}

test('多仓库自动轮换：定时切换、展开暂停、单仓库不轮换、配置边界', () => {
  const repos = [
    { name: 'frontend', path: '/frontend', branch: 'main' },
    { name: 'backend', path: '/backend', branch: 'develop' },
  ]
  const f = harness({ config: '{"position":"sidebar","rotate":true,"rotateSec":5}', result: { value: { repositories: repos, truncated: false } } })
  // 初始显示第一个仓库。
  let row = f.render(state)
  const currentName = tree => textOf(elements(tree).find(n => n.props?.key === 'name')?.props.children)
  assert.equal(currentName(row.props.children[0]), 'frontend: ')
  // 5 秒定时器已注册（除 inspection 的 5s 轮询外，多一个轮换定时器）。
  const rotateEffect = f.effects.find(e => Array.isArray(e.deps) && e.deps.length === 4 && e.deps[0] === true)
  assert.ok(rotateEffect, '轮换 effect 已注册')
  const initialTimers = f.timers.size
  const stopRotate = rotateEffect() // 手动执行 effect：注册一个轮换定时器
  assert.equal(f.timers.size, initialTimers + 1, '执行时注册轮换定时器')
  stopRotate() // 清理
  assert.equal(f.timers.size, initialTimers, '清理时移除轮换定时器')
  f.dispose()

  // 单仓库：轮换 effect 的仓库数为 1，effect 内部早返回不注册定时器。
  const single = harness({ config: '{"position":"sidebar","rotate":true,"rotateSec":5}', result: { value: { repositories: [repos[0]], truncated: false } } })
  single.render(state)
  const singleRotate = single.effects.find(e => Array.isArray(e.deps) && e.deps.length === 4 && e.deps[0] === true)
  assert.ok(singleRotate && singleRotate.deps[2] === 1, '单仓库仓库数为 1')
  const before = single.timers.size
  assert.equal(singleRotate(), undefined, '单仓库不注册定时器')
  assert.equal(single.timers.size, before)
  single.dispose()

  // 关闭轮换：effect 内部早返回不注册定时器。
  const off = harness({ config: '{"position":"sidebar","rotate":false,"rotateSec":5}', result: { value: { repositories: repos, truncated: false } } })
  off.render(state)
  const offRotate = off.effects.find(e => Array.isArray(e.deps) && e.deps.length === 4 && e.deps[0] === false)
  assert.ok(offRotate, '关闭轮换的 effect 存在')
  const offBefore = off.timers.size
  assert.equal(offRotate(), undefined, '关闭时不注册定时器')
  assert.equal(off.timers.size, offBefore)
  off.dispose()
})

test('轮换定时器到点切换显示下一个仓库并循环', () => {
  const repos = [
    { name: 'frontend', path: '/frontend', branch: 'main' },
    { name: 'backend', path: '/backend', branch: 'develop' },
    { name: 'tools', path: '/tools', branch: 'next' },
  ]
  const f = harness({ config: '{"position":"sidebar","rotate":true,"rotateSec":5}', result: { value: { repositories: repos, truncated: false } } })
  f.render(state)
  const rotateEffect = f.effects.find(e => Array.isArray(e.deps) && e.deps.length === 4 && e.deps[0] === true)
  const stop = rotateEffect()
  // 找到轮换定时器（最后注册的那个）。
  const tickRotate = [...f.timers.values()].at(-1)
  const currentName = tree => textOf(elements(tree).find(n => n.props?.key === 'name')?.props.children)
  // 执行一次回调 -> 切到 backend。
  tickRotate()
  let row = f.render(state)
  assert.equal(currentName(row.props.children[0]), 'backend: ')
  // 再两次 -> tools -> 回到 frontend（循环）。
  tickRotate(); row = f.render(state)
  assert.equal(currentName(row.props.children[0]), 'tools: ')
  tickRotate(); row = f.render(state)
  assert.equal(currentName(row.props.children[0]), 'frontend: ')
  stop(); f.dispose()
})

test('轮换配置边界：非法值钳制到 2-60 秒', () => {
  const cases = [
    ['{"position":"sidebar","rotate":true,"rotateSec":0}', 2],
    ['{"position":"sidebar","rotate":true,"rotateSec":999}', 60],
    ['{"position":"sidebar","rotate":true,"rotateSec":"abc"}', 5],
    ['{"position":"sidebar","rotate":true,"rotateSec":-10}', 2],
    ['{"position":"sidebar","rotate":true}', 5],
  ]
  for (const [config, expected] of cases) {
    const f = harness({ config })
    const settings = f.registrations.get('settings.section')({ close() {} })
    const numberInput = elements(settings).find(n => n.props?.type === 'number')
    assert.ok(numberInput, `配置 ${config} 应渲染间隔输入`)
    assert.equal(numberInput.props.value, expected, `配置 ${config} 应钳制到 ${expected}`)
    f.dispose()
  }
})

test('根目录Git不可用仍显示简洁错误而不是空隐藏', () => {
  const f = harness({ result: { value: { repositories: [], truncated: false, unavailable: true } } })
  const row = f.render(state)
  assert.equal(textOf(row.props.children[0]), 'unavailable')
  f.dispose()
})
const flush = () => new Promise(resolve => setImmediate(resolve))
// 把 React 节点树展平成纯文本，用于断言可见文案（分段着色后不再是一个字符串）。
function textOf(tree) {
  if (tree === null || tree === undefined || tree === false) return ''
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(textOf).join('')
  return textOf(tree.props?.children)
}
function elements(tree) {
  if (!tree || typeof tree !== 'object') return []
  if (Array.isArray(tree)) return tree.flatMap(elements)
  return [tree, ...elements(tree.props?.children)]
}
const button = (tree, label) => elements(tree).find(node => node.type === 'button' && node.props.children[0] === label)
const response = value => ({ ok: true, value })
const httpRepo = {
  name: 'project', path: '/project', branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0,
  countsSource: 'local', refresh: { state: 'error', protocol: 'http', credentialMode: 'system',
    lastSuccess: 1700000000000, nextAttempt: 1700000300000, targetId: 'exact-target',
    remoteLabel: 'http://git.example:8080/team/project.git', httpAllowed: false },
}

test('非法位置回退，关闭位置不注册状态也不请求', () => {
  const f = harness({ config: '{"position":"unknown"}' })
  assert.ok(f.registrations.has('sidebar.footer.action'))
  f.dispose(); assert.equal(f.registrations.has('sidebar.footer.action'), false)
  const off = harness({ config: '{"position":"off"}' })
  assert.deepEqual([...off.registrations.keys()], ['settings.section'])
  assert.equal(off.rpcCalls(), 0)
})

test('各项目分支与领先落后在底部下拉中分别显示，无 upstream 不冒充已推送', () => {
  const f = harness({ result: { value: { repositories: [
    { name: 'frontend', path: '/frontend', branch: 'main', upstream: 'origin/main', ahead: 2, behind: 0 },
    { name: 'backend', path: '/backend', branch: 'develop', upstream: null, ahead: null, behind: null },
  ], truncated: false } } })
  const row = f.render(state)
  // 底栏直接显示第一个仓库，不显示"N个仓库"摘要、不横排全部。
  const trigger = row.props.children[0]
  assert.equal(textOf(trigger.props.children[0]), 'frontend: main ↑2')
  assert.equal(textOf(trigger.props.children[1]), ' +1')
  assert.ok(trigger.props.title.includes('backend: develop'))
  assert.ok(trigger.props.title.includes('noUpstream'))
  assert.equal(trigger.props.title.includes('✓'), false)
  // 点击按钮展开：传入带 currentTarget/stopPropagation 的事件对象。
  const anchor = { contains: target => target === anchor || target === buttonNode }
  const buttonNode = { id: 'trigger' }
  trigger.props.onClick({ currentTarget: anchor, stopPropagation() {} })
  const expanded = f.render(state)
  // 轮换开启时末尾还会挂一段动画样式节点，按 role 定位菜单而非固定索引。
  const menu = elements(expanded).find(node => node.props?.role === 'menu')
  assert.ok(menu)
  assert.equal(menu.props.style.bottom, 'calc(100% + 8px)')
  // 面板有标题头 + 结构化仓库行（圆点/名称/分支chip/徽章）。
  assert.ok(elements(menu).some(node => node.props?.style?.textTransform === 'uppercase'))
  const items = elements(menu).filter(node => node.props?.role === 'menuitem')
  assert.equal(items.length, 2)
  assert.equal(textOf(items[0]), 'frontendmain ↑2')
  assert.equal(textOf(items[1]), 'backenddevelop')
  assert.ok(elements(items[0]).some(node => node.props?.style?.width === '7px'), '有状态圆点')
  // apply 层注册的 document 监听：点击锚点内不关闭，点击外部关闭，Escape 关闭。
  const onPointer = [...f.win.document.__listeners('pointerdown')].at(-1)
  const onKey = [...f.win.document.__listeners('keydown')].at(-1)
  assert.ok(onPointer && onKey)
  onPointer({ target: buttonNode })
  assert.ok(f.render(state).props.children[1], '点击按钮内不应关闭')
  onPointer({ target: { outside: true } })
  assert.equal(f.render(state).props.children[1], null, '点击外部应关闭')
  // 再次展开后用 Escape 关闭。
  const trigger2 = f.render(state).props.children[0]
  trigger2.props.onClick({ currentTarget: anchor, stopPropagation() {} })
  assert.ok(f.render(state).props.children[1])
  onKey({ key: 'Escape' })
  assert.equal(f.render(state).props.children[1], null, 'Escape 应关闭')
  f.dispose()
})

test('单个仓库直接显示该仓库，不显示数量摘要且无下拉', () => {
  const f = harness({ result: { value: { repositories: [
    { name: 'backend', path: '/backend', branch: 'develop', upstream: 'origin/develop', ahead: 1, behind: 0 },
  ], truncated: false } } })
  const row = f.render(state)
  const trigger = row.props.children[0]
  assert.equal(textOf(trigger.props.children[0]), 'backend: develop ↑1')
  assert.equal(trigger.props.children[1], null)
  trigger.props.onClick({ currentTarget: {}, stopPropagation() {} })
  const afterClick = f.render(state)
  assert.equal(afterClick.props.children[1], null)
  f.dispose()
})

test('领先/落后/未知/错误/额外仓库使用不同宿主语义色且不写死颜色', () => {
  const f = harness({ result: { value: { repositories: [
    { name: 'frontend', path: '/frontend', branch: 'main', upstream: 'origin/main', ahead: 2, behind: 3 },
    { name: 'backend', path: '/backend', branch: 'dev', upstream: null, ahead: null, behind: null,
      refresh: { state: 'error', protocol: 'ssh', credentialMode: 'system' } },
    { name: 'tools', path: '/tools', branch: 'next', upstream: 'origin/next', ahead: null, behind: null },
  ], truncated: false } } })
  const row = f.render(state)
  const trigger = row.props.children[0]
  // 轮换开启时触发按钮内会多一层带 rot- 前缀key的动画span，只取状态色徽章的key。
  const spans = elements(trigger).filter(node => node.type === 'span'
    && ['branch', 'ahead', 'behind', 'extra'].includes(node.props.key))
  const byKey = Object.fromEntries(spans.map(span => [span.props.key, span.props.style?.color]))
  // 四类状态色互不相同，且都以宿主语义令牌开头（可带兜底色）。
  assert.match(byKey.branch, /^var\(--dsw-alias-label-primary/)
  assert.match(byKey.ahead, /^var\(--dsw-alias-state-success-primary/)
  assert.match(byKey.behind, /^var\(--dsw-alias-state-warn-primary/)
  assert.match(byKey.extra, /^var\(--dsw-alias-brand-primary/)
  assert.equal(new Set([byKey.branch, byKey.ahead, byKey.behind, byKey.extra]).size, 4)
  for (const color of Object.values(byKey)) {
    assert.match(color, /^var\(--dsw-alias-[a-z0-9-]+\s*,/, `必须使用宿主令牌+兜底色：${color}`)
  }
  // 额外仓库是醒目徽章：带底色、边框、圆角。
  const extra = elements(trigger).find(node => node.props?.key === 'extra')
  assert.ok(extra.props.style.background)
  assert.ok(extra.props.style.border)
  assert.ok(extra.props.style.borderRadius)
  // 展开后是结构化面板：状态与状态栏一致用纯文字彩色，不带背景色。
  trigger.props.onClick({ currentTarget: {}, stopPropagation() {} })
  const menu = f.render(state).props.children[1]
  const stateColored = elements(menu)
    .filter(node => node.type === 'span' && /^var\(--dsw-alias-state-/.test(node.props?.style?.color ?? ''))
  const stateColors = stateColored.map(node => node.props.style.color)
  assert.ok(stateColors.some(c => c.startsWith('var(--dsw-alias-state-success-primary')), '领先用成功色')
  assert.ok(stateColors.some(c => c.startsWith('var(--dsw-alias-state-warn-primary')), '落后用警告色')
  assert.ok(stateColors.some(c => c.startsWith('var(--dsw-alias-state-error-primary')), '错误用错误色')
  for (const node of stateColored) {
    assert.equal(node.props.style.background, undefined, '下拉状态不使用背景色')
  }
  f.dispose()
})

test('领先用 success-primary 绿、增加用 success-secondary 绿，两种绿有区分', () => {
  const f = harness({ result: { value: { repositories: [
    { name: 'app', path: '/app', branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1,
      insertions: 16, deletions: 2, changesAt: 1000 },
  ], truncated: false } } })
  const trigger = f.render(state).props.children[0]
  const spans = elements(trigger).filter(node => node.type === 'span')
  const ahead = spans.find(node => node.props?.key === 'ahead')
  const add = spans.find(node => node.props?.key === 'add')
  const del = spans.find(node => node.props?.key === 'del')
  assert.match(ahead.props.style.color, /^var\(--dsw-alias-state-success-primary/)
  assert.match(add.props.style.color, /^var\(--dsw-alias-state-success-secondary/)
  assert.notEqual(ahead.props.style.color, add.props.style.color)
  assert.match(del.props.style.color, /^var\(--dsw-alias-state-error-primary/)
  f.dispose()
})

test('下拉菜单用括号显示 (+x,-y) 且状态文字不带背景色', () => {
  const f = harness({ result: { value: { repositories: [
    { name: 'app', path: '/app', branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1,
      insertions: 16, deletions: 2, changesAt: 1000 },
    { name: 'web', path: '/web', branch: 'dev', upstream: null, ahead: null, behind: null },
  ], truncated: false } } })
  const trigger = f.render(state).props.children[0]
  trigger.props.onClick({ currentTarget: {}, stopPropagation() {} })
  const menu = f.render(state).props.children[1]
  const coloredSpans = elements(menu).filter(node => node.type === 'span' && node.props?.style?.color)
  assert.ok(coloredSpans.some(node => textOf([node]) === ' (+16,-2)'), '改动合并成一个括号段')
  const addNode = elements(menu).find(node => node.props?.key === 'add')
  const delNode = elements(menu).find(node => node.props?.key === 'del')
  assert.match(addNode.props.style.color, /^var\(--dsw-alias-state-success-secondary/, '+ 号用增加绿')
  assert.match(delNode.props.style.color, /^var\(--dsw-alias-state-error-primary/, '- 号用删除红')
  assert.equal(textOf([addNode]), '+16')
  assert.equal(textOf([delNode]), '-2')
  const stateSpans = coloredSpans.filter(node => /^var\(--dsw-alias-state-/.test(node.props.style.color))
  for (const node of stateSpans) {
    assert.equal(node.props.style.background, undefined, '状态样式无背景')
    assert.equal(node.props.style.border, undefined, '状态样式无边框')
  }
  // 下拉菜单箭头使用紧凑字号/字重，避免抢过仓库名
  const ahead = stateSpans.find(node => node.props?.key === 'ahead')
  assert.equal(ahead.props.style.fontSize, '11px')
  assert.equal(ahead.props.style.fontWeight, 700)
  f.dispose()
})

test('下拉菜单加宽并把状态段包成不换行的紧凑整段，状态栏字号不变', () => {
  const f = harness({ result: { value: { repositories: [
    { name: 'very-long-repo-name-example', path: '/app', branch: 'feature/very-long-branch-name',
      upstream: 'origin/feature/very-long-branch-name', ahead: 2, behind: 1,
      insertions: 1234, deletions: 567, changesAt: 1000 },
    { name: 'web', path: '/web', branch: 'dev', upstream: null, ahead: null, behind: null },
  ], truncated: false } } })
  const trigger = f.render(state).props.children[0]
  const barAhead = elements(trigger.props.children[0]).find(node => node.props?.key === 'ahead')
  assert.equal(barAhead.props.style.fontSize, '13px', '状态栏箭头保持原字号')
  assert.equal(barAhead.props.style.fontWeight, 800, '状态栏箭头保持原字重')

  trigger.props.onClick({ currentTarget: {}, stopPropagation() {} })
  const menu = elements(f.render(state)).find(node => node.props?.role === 'menu')
  assert.equal(menu.props.style.minWidth, '320px')
  assert.equal(menu.props.style.maxWidth, '440px')
  const item = elements(menu).find(node => node.props?.role === 'menuitem')
  assert.equal(item.props.style.flexWrap, 'nowrap')
  assert.equal(item.props.style.whiteSpace, 'nowrap')
  const stats = elements(item).find(node => node.props?.key === 'stats')
  assert.ok(stats, '状态段包成单个 flex 项')
  assert.equal(stats.props.style.flexShrink, 0)
  assert.equal(stats.props.style.whiteSpace, 'nowrap')
  assert.equal(stats.props.style.marginLeft, 'auto')
  for (const key of ['changes', 'add', 'del', 'ahead', 'behind']) {
    const node = elements(stats).find(n => n.props?.key === key)
    assert.equal(node.props.style.fontSize, '11px', `${key} 用紧凑字号`)
  }
  f.dispose()
})

test('会话顶部与输入框上方位置同样按状态着色', () => {
  const f = harness({ config: '{"position":"header"}', result: { value: { repositories: [
    { name: 'frontend', path: '/frontend', branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 },
  ], truncated: false } } })
  const header = f.render(state, 'conversation.session.header.actions')
  const colored = elements(header).filter(node => node.type === 'span' && node.props.style?.color)
  const colors = colored.map(node => node.props.style.color)
  assert.ok(colors.some(color => color.startsWith('var(--dsw-alias-label-primary')), '分支名用主文字色')
  assert.ok(colors.some(color => color.startsWith('var(--dsw-alias-state-success-primary')), '领先用成功色')
  assert.ok(colors.some(color => color.startsWith('var(--dsw-alias-state-warn-primary')), '落后用警告色')
  assert.ok(colors.every(color => /^var\(--dsw-alias-/.test(color)))
  f.dispose()
})

test('改动数据刷新后显示 (+x,-y)，严格口径下才显示 ✓', () => {
  const base = { name: 'app', path: '/app', branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0 }
  // 数据未刷新：不显示 (+x,-y) 也不显示 ✓。
  let f = harness({ result: { value: { repositories: [{ ...base }], truncated: false } } })
  let trigger = f.render(state).props.children[0]
  assert.equal(textOf(trigger.props.children[0]), 'app: main')
  f.dispose()
  // 已刷新且有改动：显示 (+16,-2)，不显示 ✓。
  f = harness({ result: { value: { repositories: [{ ...base, insertions: 16, deletions: 2, changesAt: 1000 }], truncated: false } } })
  trigger = f.render(state).props.children[0]
  assert.equal(textOf(trigger.props.children[0]), 'app: main (+16,-2)')
  f.dispose()
  // 已刷新、无改动、↑↓=0、有 upstream：显示 ✓。
  f = harness({ result: { value: { repositories: [{ ...base, insertions: 0, deletions: 0, changesAt: 1000 }], truncated: false } } })
  trigger = f.render(state).props.children[0]
  assert.equal(textOf(trigger.props.children[0]), 'app: main ✓')
  f.dispose()
  // 无 upstream：即使无改动也不显示 ✓。
  f = harness({ result: { value: { repositories: [{ ...base, upstream: null, insertions: 0, deletions: 0, changesAt: 1000 }], truncated: false } } })
  trigger = f.render(state).props.children[0]
  assert.equal(textOf(trigger.props.children[0]), 'app: main')
  f.dispose()
  // 数据未刷新（changesAt 缺失）但 insertions=0：不显示 ✓。
  f = harness({ result: { value: { repositories: [{ ...base, insertions: 0, deletions: 0 }], truncated: false } } })
  trigger = f.render(state).props.children[0]
  assert.equal(textOf(trigger.props.children[0]), 'app: main')
  f.dispose()
})

test('悬停提示包含改动明细与统计时间', () => {
  const f = harness({ result: { value: { repositories: [
    { name: 'app', path: '/app', branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0,
      insertions: 16, deletions: 2, changesAt: 1700000000000 },
  ], truncated: false } } })
  const title = f.render(state).props.children[0].props.title
  assert.ok(title.includes('app: main (+16,-2)'), '首行含摘要')
  assert.ok(title.includes('changes: +16,-2'), '含改动明细')
  assert.ok(title.includes('changesAt'), '含统计时间')
  f.dispose()
})

test('无主视图或多个主视图时不错误选择第一条会话', () => {
  const f = harness({ result: { error: true } })
  assert.equal(f.render({ byId: {} }), null)
  assert.equal(f.render({ byId: { a: { id: 'a', retainedBy: { mainView: 1 } }, b: { id: 'b', retainedBy: { mainView: 1 } } } }), null)
  assert.ok(f.render({ byId: {} }, 'sidebar.footer.action', { sessionId: 'explicit' }))
  f.dispose()
})

test('轮询去重，卸载中止请求并拒绝旧会话结果', async () => {
  let finish, request
  const f = harness({ rpcImpl: (_url, options) => {
    request = options
    return new Promise(resolve => { finish = resolve })
  } })
  f.render(state)
  const stop = f.effects[0]()
  assert.equal(f.rpcCalls(), 1)
  const tick = [...f.timers.values()][0]
  tick(); assert.equal(f.rpcCalls(), 1)
  assert.equal(JSON.stringify(request.data), '{"sessionId":"current"}')
  stop()
  assert.equal(request.signal.aborted, true)
  assert.equal(f.timers.size, 0)
  assert.equal(f.win.document.hidden, false)
  finish(response({ repositories: [{ name: 'old', branch: 'old' }] }))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.changes.filter(value => value !== null).length, 0)
  f.dispose()
})

test('设置页下拉选项显式设置宿主主题色，修复深色模式看不清', () => {
  const f = harness()
  const settings = f.registrations.get('settings.section')({ close() {} })
  const select = settings.props.children[1].props.children[2]
  assert.ok(select.props.style.colorScheme)
  assert.equal(select.props.style.background, 'var(--dsw-alias-bg-layer-1)')
  const options = elements(select).filter(node => node.type === 'option')
  assert.equal(options.length, POSITION_COUNT)
  for (const option of options) {
    assert.equal(option.props.style.background, 'var(--dsw-alias-bg-layer-1)')
    assert.equal(option.props.style.color, 'var(--dsw-alias-label-primary)')
  }
  f.dispose()
})

test('位置切换需点击完成后才写入配置并清理旧插槽', () => {
  const f = harness()
  let closed = false
  const props = { close: () => { closed = true } }
  let settings = f.render(state, 'settings.section', props)
  const select = settings.props.children[1].props.children[2]
  select.props.onChange({ target: { value: 'header' } })
  // 未点击完成前配置与插槽都不变。
  assert.equal(f.stored(), null)
  assert.ok(f.registrations.has('sidebar.footer.action'))
  // 重新渲染拿到更新后的草稿与完成按钮。
  settings = f.render(state, 'settings.section', props)
  button(settings, 'done').props.onClick()
  assert.equal(closed, true, '完成后调用 close 关闭设置页')
  assert.equal(f.registrations.has('sidebar.footer.action'), false)
  assert.ok(f.registrations.has('conversation.session.header.actions'))
  assert.equal(f.stored(), '{"position":"header","rotate":true,"rotateSec":5}')
  f.dispose()
})

test('同会话目录投影变化中止旧查询，迟到结果不能覆盖新目录', async () => {
  const requests = []
  const f = harness({ rpcImpl: (_url, options) => new Promise(resolve => requests.push({ options, resolve })) })
  f.render(state)
  const oldEffect = inspectionEffect(f.effects, 0)
  const stopOld = oldEffect()
  f.render({ ...state, projectionsBySession: { current: { values: { workingDirectory: '/new-project' } } } })
  const newEffect = inspectionEffect(f.effects, 1)
  assert.equal(oldEffect.deps[1], '/project')
  assert.equal(newEffect.deps[1], '/new-project')
  // 模拟 React 对依赖变化的 effect 清理/重建顺序。
  stopOld()
  const stopNew = newEffect()
  assert.equal(requests[0].options.signal.aborted, true)
  requests[1].resolve(response({ repositories: [{ name: 'new', branch: 'main' }] }))
  await new Promise(resolve => setImmediate(resolve))
  requests[0].resolve(response({ repositories: [{ name: 'old', branch: 'old' }] }))
  await new Promise(resolve => setImmediate(resolve))
  const values = f.changes.filter(value => value !== null)
  assert.equal(values.length, 1)
  assert.equal(values[0].value.repositories[0].name, 'new')
  stopNew(); f.dispose()
})

test('会话切换立即使用新 sessionId，旧请求被中止', () => {
  const requests = []
  const f = harness({ rpcImpl: (_url, options) => { requests.push(options); return new Promise(() => {}) } })
  f.render(state)
  const stopOld = inspectionEffect(f.effects, 0)()
  f.render({ byId: { next: { id: 'next', cwd: '/next', retainedBy: { mainView: 1 } } } })
  assert.equal(inspectionEffect(f.effects, 1).deps[0], 'next')
  stopOld()
  const stopNext = inspectionEffect(f.effects, 1)()
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(JSON.stringify(requests[1].data), '{"sessionId":"next"}')
  stopNext(); f.dispose()
})

test('状态栏标识未知上游与刷新失败，悬停注明旧计数及重试时间', () => {
  const f = harness({ result: { value: { repositories: [{ ...httpRepo, ahead: null, behind: null }] } } })
  const row = f.render(state)
  const trigger = row.props.children[0]
  assert.ok(trigger.props.title.includes('project: main ↕? !'))
  for (const label of ['localCounts', 'lastSuccess', 'nextAttempt', 'protocol: http', 'credentials: system']) {
    assert.ok(trigger.props.title.includes(label), label)
  }
  f.dispose()
})

test('无 upstream 的仓库悬停只显示本地统计说明，不出现协议/凭据/刷新占位', () => {
  const f = harness({ result: { value: { repositories: [{ name: 'local', path: '/local',
    branch: 'main', upstream: null, ahead: null, behind: null,
    insertions: 16, deletions: 2, changesAt: 1700000000000,
    refresh: { state: 'unconfigured', protocol: null, credentialMode: 'system',
      lastSuccess: null, nextAttempt: null } }], truncated: false } } })
  const title = f.render(state).props.children[0].props.title
  assert.ok(title.includes('noUpstreamNote'), '无 upstream 给出合并说明')
  assert.ok(title.includes('changes:'), '仍显示本地改动统计')
  assert.equal(title.includes('protocol:'), false, '不显示协议占位')
  assert.equal(title.includes('credentials:'), false, '不显示凭据方式占位')
  assert.equal(title.includes('unconfigured'), false, '不显示刷新状态占位')
  f.dispose()
})

test('Settings 无唯一当前会话显示说明且不请求', () => {
  const f = harness()
  const tree = f.render({ byId: {} }, 'settings.section')
  assert.ok(elements(tree).some(node => node.props?.children?.includes('noSession')))
  const stop = f.effects[0]()
  assert.equal(f.rpcCalls(), 0)
  assert.equal(f.timers.size, 0)
  stop(); f.dispose()
})

test('HTTP 精确目标授权需显式确认，取消不得发送，确认文案包含目标与风险', async () => {
  const requests = [], confirmations = []
  let allowed = false
  const f = harness({ result: { value: { repositories: [httpRepo] } },
    confirmImpl: text => { confirmations.push(text); return allowed },
    rpcImpl: (url, options) => { requests.push({ url, options }); return Promise.resolve(response({ repositories: [httpRepo] })) },
  })
  const tree = f.render(state, 'settings.section')
  const stop = f.effects[0]()
  await flush()
  const grant = button(tree, 'allowHttp')
  assert.ok(grant)
  grant.props.onClick()
  assert.equal(requests.length, 1)
  assert.ok(confirmations[0].includes(httpRepo.refresh.remoteLabel))
  assert.ok(confirmations[0].includes('httpRisk'))
  assert.ok(confirmations[0].includes('httpConfirm'))
  allowed = true
  grant.props.onClick()
  await flush()
  assert.deepEqual(requests.map(request => request.url), ['git-statusline-plus/diagnostics', 'git-statusline-plus/http-permission', 'git-statusline-plus/diagnostics'])
  assert.deepEqual(JSON.parse(JSON.stringify(requests[1].options.data)), { sessionId: 'current', targetId: 'exact-target', allowed: true })
  assert.equal(f.stored(), null)
  stop(); f.dispose()
})

test('HTTP 已允许目标可撤销，无自动授权或本地持久化', async () => {
  const requests = []
  const f = harness({ result: { value: { repositories: [{ ...httpRepo, refresh: { ...httpRepo.refresh, httpAllowed: true } }] } },
    confirmImpl: () => assert.fail('Revocation does not need a grant confirmation'),
    rpcImpl: (url, options) => { requests.push({ url, options }); return Promise.resolve(response({ repositories: [] })) },
  })
  const tree = f.render(state, 'settings.section')
  const stop = f.effects[0]()
  await flush()
  assert.equal(requests.length, 1)
  button(tree, 'revokeHttp').props.onClick()
  await flush()
  assert.deepEqual(JSON.parse(JSON.stringify(requests[1].options.data)), { sessionId: 'current', targetId: 'exact-target', allowed: false })
  assert.equal(f.stored(), null)
  stop(); f.dispose()
})

test('最近错误限制五条且用 React 文本，不持久化；清空后重查', async () => {
  const requests = []
  const errors = Array.from({ length: 7 }, (_, index) => ({ time: 1700000000000, project: 'project', stage: 'fetch',
    code: 'NETWORK', message: `<img onerror=evil()> error-${index}`, count: 2 }))
  const f = harness({ result: { value: { repositories: [], errors } }, rpcImpl: (url, options) => {
    requests.push({ url, options }); return Promise.resolve(response({ repositories: [], errors: [] }))
  } })
  const tree = f.render(state, 'settings.section')
  const rows = elements(tree).filter(node => node.type === 'li')
  assert.equal(rows.length, 5)
  assert.ok(rows[0].props.children[0].includes('<img onerror=evil()> error-0'))
  assert.ok(elements(tree).every(node => !node.props?.dangerouslySetInnerHTML))
  const stop = f.effects[0]()
  await flush()
  button(tree, 'clearErrors').props.onClick()
  await flush()
  assert.deepEqual(requests.map(request => request.url), ['git-statusline-plus/diagnostics', 'git-statusline-plus/clear-errors', 'git-statusline-plus/diagnostics'])
  assert.equal(JSON.stringify(requests[1].options.data), '{"sessionId":"current"}')
  assert.equal(f.stored(), null)
  stop(); f.dispose()
})

test('手动刷新仅发送当前 sessionId，同种点击去重，完成后重查诊断', async () => {
  const requests = [], finishes = []
  const f = harness({ rpcImpl: (url, options) => {
    requests.push({ url, options })
    return new Promise(resolve => finishes.push(resolve))
  } })
  const tree = f.render(state, 'settings.section')
  const stop = f.effects[0]()
  button(tree, 'refreshNow').props.onClick()
  button(tree, 'refreshNow').props.onClick()
  assert.deepEqual(requests.map(request => request.url), ['git-statusline-plus/diagnostics', 'git-statusline-plus/refresh'])
  assert.equal(JSON.stringify(requests[1].options.data), '{"sessionId":"current"}')
  // 旧诊断仍在进行时，操作完成必须安排一次新的诊断，而非丢掉重查。
  finishes[1](response({ repositories: [] }))
  await flush()
  assert.equal(requests.length, 2)
  finishes[0](response({ repositories: [] }))
  await flush()
  assert.equal(requests[2].url, 'git-statusline-plus/diagnostics')
  stop()
  assert.equal(requests[2].options.signal.aborted, true)
  finishes[2](response({ repositories: [] }))
  await flush()
  f.dispose()
})

test('Settings 切换目录中止诊断与操作，迟到错误不显示或存储', async () => {
  const requests = []
  const f = harness({ rpcImpl: (url, options) => new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })) })
  const tree = f.render(state, 'settings.section')
  const stopOld = f.effects[0]()
  button(tree, 'refreshNow').props.onClick()
  f.render({ ...state, projectionsBySession: { current: { values: { workingDirectory: '/new' } } } }, 'settings.section')
  stopOld()
  const stopNew = f.effects[1]()
  assert.ok(requests[0].options.signal.aborted)
  assert.ok(requests[1].options.signal.aborted)
  assert.equal(f.effects[1].deps[1], '/new')
  requests[0].resolve(response({ repositories: [{ name: 'old' }] }))
  requests[1].reject(new Error('secret error'))
  await flush()
  assert.equal(f.changes.filter(value => value !== null).length, 0)
  assert.equal(f.stored(), null)
  stopNew(); f.dispose()
})

test('会话或目录切换在 effect 运行前也不渲染旧结果或旧 HTTP 目标', () => {
  const f = harness({ result: { value: { repositories: [httpRepo] }, sessionId: 'current', cwd: '/project' } })
  const changed = { ...state, projectionsBySession: { current: { values: { workingDirectory: '/new' } } } }
  assert.equal(f.render(changed), null)
  const settings = f.render(changed, 'settings.section')
  assert.equal(button(settings, 'allowHttp'), undefined)
  f.dispose()
})

test('Plus uses independent module, slot, locale, effect and animation namespaces', () => {
  const f = harness({ result: { value: { repositories: [{ name: 'a', branch: 'main' }, { name: 'b', branch: 'dev' }] } } })
  assert.equal(f.moduleId, 'dsh-git-statusline-plus')
  assert.deepEqual(Array.from(f.module.inject), ['slots', 'locale', 'connection'])
  assert.ok(f.slotOptions.every(options => options.id === 'git-statusline-plus'))
  assert.ok(f.localeCalls.every(call => call[1] === 'git-statusline-plus'))
  const dictionaries = f.localeCalls.filter(call => call[0] === 'register')
  assert.equal(dictionaries.find(call => call[2] === 'zh')[3].title, 'Git 状态栏增强版')
  assert.equal(dictionaries.find(call => call[2] === 'en')[3].title, 'Git statusline Plus')
  assert.ok(f.effectTags.every(tag => tag.startsWith('dsh-git-statusline-plus:')))
  const tree = f.render(state)
  const animation = elements(tree).find(node => node.props?.className)
  assert.equal(animation.props.className, 'dsh-statusline-plus-rotate')
  assert.match(animation.props.style.animation, /^dsh-statusline-plus-rotate-in /)
  const css = textOf(elements(tree).find(node => node.type === 'style'))
  assert.match(css, /@keyframes dsh-statusline-plus-rotate-in/)
  assert.match(css, /\.dsh-statusline-plus-rotate\{/)
  f.dispose()
})

test('legacy preferences migrate once as normalized Plus config without changing the old key', () => {
  const legacyConfig = '{"position":"header","rotate":false,"rotateSec":999,"extra":"discard"}'
  const f = harness({ legacyConfig })
  assert.equal(f.stored(), '{"position":"header","rotate":false,"rotateSec":60}')
  assert.equal(f.storage.get(LEGACY_CONFIG_KEY), legacyConfig)
  assert.deepEqual(f.storageReads, [CONFIG_KEY, LEGACY_CONFIG_KEY])
  assert.deepEqual(f.storageWrites.map(write => write.key), [CONFIG_KEY])
  assert.ok(f.registrations.has('conversation.session.header.actions'))
  f.dispose()
  const next = harness({ config: f.stored(), legacyConfig })
  assert.deepEqual(next.storageReads, [CONFIG_KEY])
  assert.equal(next.storageWrites.length, 0)
  next.dispose()
})

test('new config wins over legacy, and invalid new config never falls back to legacy', () => {
  for (const config of ['{"position":"above","rotateSec":3}', '{invalid', 'null', '[]', 'false', '']) {
    const legacyConfig = '{"position":"off","rotate":false,"rotateSec":59}'
    const f = harness({ config, legacyConfig })
    assert.deepEqual(f.storageReads, [CONFIG_KEY])
    assert.equal(f.storageWrites.length, 0)
    assert.equal(f.stored(), config)
    assert.equal(f.storage.get(LEGACY_CONFIG_KEY), legacyConfig)
    assert.ok(f.registrations.has(config.startsWith('{"position"') ? 'conversation.input.dock' : 'sidebar.footer.action'))
    f.dispose()
  }
})

test('invalid legacy config is normalized once and settings writes target only the Plus key', () => {
  for (const legacyConfig of ['{invalid', '[]', '{"position":"bogus","rotate":"no","rotateSec":-4}']) {
    const f = harness({ legacyConfig })
    assert.equal(f.stored(), legacyConfig.includes('rotateSec')
      ? '{"position":"sidebar","rotate":true,"rotateSec":2}'
      : '{"position":"sidebar","rotate":true,"rotateSec":5}')
    const settings = f.render(state, 'settings.section', { close() {} })
    button(settings, 'done').props.onClick()
    assert.ok(f.storageWrites.every(write => write.key === CONFIG_KEY))
    assert.equal(f.storage.get(LEGACY_CONFIG_KEY), legacyConfig)
    f.dispose()
  }
})

// rc.2 ui-slots PropsRuntime is OwnerOf & ScopeStandardProps (flattened),
// ui-sidebar SidebarFooterActionOwnerProps supplies wide, ui-settings supplies close.
test('rc.2 flattened standard and owner props preserve rail, explicit session and settings close', async () => {
  const requests = []
  const f = harness({ result: { value: { repositories: [{ name: 'app', branch: 'main' }] } },
    rpcImpl: (operation, options) => { requests.push({ operation, options }); return Promise.resolve(response({ repositories: [] })) },
  })
  const rail = f.render(state, 'sidebar.footer.action', { wide: false, sessionId: 'explicit' })
  assert.equal(textOf(rail.props.children[0].props.children[0]), '⑂')
  const stop = inspectionEffect(f.effects)()
  assert.equal(requests[0].options.data.sessionId, 'explicit')
  stop(); f.dispose()
  const settingsFixture = harness()
  let closed = false
  const settings = settingsFixture.render(state, 'settings.section', { close: () => { closed = true } })
  button(settings, 'done').props.onClick()
  assert.equal(closed, true)
  settingsFixture.dispose()
})

test('RPC error envelopes, invalid results and rejected calls show only a safe unavailable state', async () => {
  for (const rpcImpl of [
    async () => ({ ok: false, error: { code: 'DENIED', message: 'secret failure', details: {} } }),
    async () => ({ ok: true, value: {} }),
    async () => null,
    async () => { throw new Error('secret failure') },
  ]) {
    const f = harness({ rpcImpl })
    f.render(state)
    const stop = inspectionEffect(f.effects)()
    await flush()
    assert.equal(textOf(f.render(state)), 'unavailable')
    assert.equal(JSON.stringify(f.changes).includes('secret'), false)
    assert.equal(f.storageWrites.length, 0)
    stop(); f.dispose()
  }
})

test('a late RPC failure from the old session cannot overwrite the current successful result', async () => {
  const requests = []
  const f = harness({ rpcImpl: (operation, options) => new Promise((resolve, reject) => requests.push({ operation, options, resolve, reject })) })
  f.render(state)
  const stopOld = inspectionEffect(f.effects)()
  const nextState = { byId: { next: { id: 'next', cwd: '/next', retainedBy: { mainView: 1 } } } }
  f.render(nextState)
  stopOld()
  const stopNext = inspectionEffect(f.effects, 1)()
  requests[1].resolve(response({ repositories: [{ name: 'new', branch: 'main' }] }))
  await flush()
  requests[0].reject(new Error('old failure'))
  await flush()
  assert.equal(textOf(f.render(nextState)), 'new: main')
  assert.equal(f.changes.filter(value => value !== null).length, 1)
  stopNext(); f.dispose()
})
