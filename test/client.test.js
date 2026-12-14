import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
function harness({ config = null, result = null, fetchImpl = async () => ({ ok: true, json: async () => ({ ok: true, value: { repositories: [], truncated: false } }) }) } = {}) {
  const registrations = new Map(), disposers = [], effects = [], changes = []
  const windowListeners = new Map(), documentListeners = new Map(), timers = new Map()
  let module, serial = 0, fetchCalls = 0, stored = config
  const React = {
    createElement(type, props, ...children) { return { type, props: { ...props, children } } },
    useCallback: fn => fn,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState: () => [result, value => changes.push(value)],
    useEffect(fn, deps) { fn.deps = deps; effects.push(fn) },
  }
  const win = {
    __ModuleLoader__: { load: value => { module = value.factory(id => { assert.equal(id, 'react'); return React }) } },
    localStorage: { getItem: () => stored, setItem: (_key, value) => { stored = value } },
    setInterval(fn) { const id = ++serial; timers.set(id, fn); return id },
    clearInterval: id => timers.delete(id),
    addEventListener: (key, fn) => windowListeners.set(key, fn),
    removeEventListener: key => windowListeners.delete(key),
    document: {
      hidden: false,
      addEventListener: (key, fn) => documentListeners.set(key, fn),
      removeEventListener: key => documentListeners.delete(key),
    },
  }
  vm.runInNewContext(source, {
    window: win, AbortController, console,
    fetch: (...args) => { fetchCalls++; return fetchImpl(...args) },
  })
  const ctx = {
    locale: { bind: () => key => key, register: () => () => {} },
    effect(fn) { disposers.push(fn()) },
    slots: {
      inject(_key, fn) { const dispose = fn(); return dispose },
      register(options, component) {
        registrations.set(options.name, component)
        return () => registrations.delete(options.name)
      },
    },
  }
  module.apply(ctx)
  function render(state, position = 'sidebar.footer.action', props = {}) {
    const entry = registrations.get(position)
    assert.ok(entry)
    const element = entry({ useSessions: selector => selector(state), wide: true, ...props })
    return typeof element.type === 'function' ? element.type(element.props) : element
  }
  return { module, registrations, effects, changes, timers, win, render, stored: () => stored, fetchCalls: () => fetchCalls,
    dispose() { for (const fn of disposers) fn?.() } }
}
const state = { byId: { current: { id: 'current', cwd: '/project', retainedBy: { mainView: 1 } } } }

test('非法位置回退，关闭位置不注册状态也不请求', () => {
  const f = harness({ config: '{"position":"unknown"}' })
  assert.ok(f.registrations.has('sidebar.footer.action'))
  f.dispose(); assert.equal(f.registrations.has('sidebar.footer.action'), false)
  const off = harness({ config: '{"position":"off"}' })
  assert.deepEqual([...off.registrations.keys()], ['settings.section'])
  assert.equal(off.fetchCalls(), 0)
})

test('各项目分支与领先落后分别显示，无 upstream 不冒充已推送', () => {
  const f = harness({ result: { value: { repositories: [
    { name: 'frontend', path: '/frontend', branch: 'main', upstream: 'origin/main', ahead: 2, behind: 0 },
    { name: 'backend', path: '/backend', branch: 'develop', upstream: null, ahead: null, behind: null },
  ], truncated: false } } })
  const row = f.render(state)
  assert.equal(row.props.children[0].props.children[0], 'frontend: main ↑2 · backend: develop')
  assert.ok(row.props.title.includes('noUpstream'))
  assert.equal(row.props.title.includes('✓'), false)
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
  const f = harness({ fetchImpl: (_url, options) => {
    request = options
    return new Promise(resolve => { finish = resolve })
  } })
  f.render(state)
  const stop = f.effects[0]()
  assert.equal(f.fetchCalls(), 1)
  const tick = [...f.timers.values()][0]
  tick(); assert.equal(f.fetchCalls(), 1)
  assert.equal(request.body, '{"sessionId":"current"}')
  assert.equal(request.credentials, 'same-origin')
  stop()
  assert.equal(request.signal.aborted, true)
  assert.equal(f.timers.size, 0)
  assert.equal(f.win.document.hidden, false)
  finish({ ok: true, json: async () => ({ ok: true, value: { repositories: [{ name: 'old', branch: 'old' }] } }) })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.changes.filter(value => value !== null).length, 0)
  f.dispose()
})

test('位置切换清理旧插槽，保留配置键', () => {
  const f = harness()
  const settings = f.registrations.get('settings.section')({ close() {} })
  const select = settings.props.children[1].props.children[2]
  select.props.onChange({ target: { value: 'header' } })
  assert.equal(f.registrations.has('sidebar.footer.action'), false)
  assert.ok(f.registrations.has('conversation.session.header.actions'))
  assert.equal(f.stored(), '{"position":"header"}')
  f.dispose()
})

test('同会话目录投影变化中止旧查询，迟到结果不能覆盖新目录', async () => {
  const requests = []
  const f = harness({ fetchImpl: (_url, options) => new Promise(resolve => requests.push({ options, resolve })) })
  f.render(state)
  const oldEffect = f.effects[0]
  const stopOld = oldEffect()
  f.render({ ...state, projectionsBySession: { current: { values: { workingDirectory: '/new-project' } } } })
  const newEffect = f.effects[1]
  assert.equal(oldEffect.deps[1], '/project')
  assert.equal(newEffect.deps[1], '/new-project')
  // 模拟 React 对依赖变化的 effect 清理/重建顺序。
  stopOld()
  const stopNew = newEffect()
  assert.equal(requests[0].options.signal.aborted, true)
  requests[1].resolve({ ok: true, json: async () => ({ ok: true, value: { repositories: [{ name: 'new', branch: 'main' }] } }) })
  await new Promise(resolve => setImmediate(resolve))
  requests[0].resolve({ ok: true, json: async () => ({ ok: true, value: { repositories: [{ name: 'old', branch: 'old' }] } }) })
  await new Promise(resolve => setImmediate(resolve))
  const values = f.changes.filter(value => value !== null)
  assert.equal(values.length, 1)
  assert.equal(values[0].value.repositories[0].name, 'new')
  stopNew(); f.dispose()
})

test('会话切换立即使用新 sessionId，旧请求被中止', () => {
  const requests = []
  const f = harness({ fetchImpl: (_url, options) => { requests.push(options); return new Promise(() => {}) } })
  f.render(state)
  const stopOld = f.effects[0]()
  f.render({ byId: { next: { id: 'next', cwd: '/next', retainedBy: { mainView: 1 } } } })
  assert.equal(f.effects[1].deps[0], 'next')
  stopOld()
  const stopNext = f.effects[1]()
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(requests[1].body, '{"sessionId":"next"}')
  stopNext(); f.dispose()
})
