window.__ModuleLoader__.load({
  id: 'dsh-git-statusline',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const CONFIG_KEY = 'dsh-git-statusline:config'
    const POSITIONS = [
      { id: 'sidebar', slot: 'sidebar.footer.action', order: -100 },
      { id: 'header', slot: 'conversation.session.header.actions', order: 20 },
      { id: 'above', slot: 'conversation.input.dock', order: 20 },
      { id: 'below', slot: 'conversation.composer.dock', order: 20 },
      { id: 'off', slot: null },
    ]
    const dicts = {
      zh: {
        title: 'Git 状态栏', sidebar: '侧边栏底部', header: '会话顶部', above: '输入框上方',
        below: '输入框下方', off: '不显示', position: '显示位置',
        note: '显示当前会话目录中的项目分支与领先/落后提交数。不自动 fetch，不显示 diff 面板。',
        unavailable: 'Git 暂不可用', truncated: '扫描达到上限，可能还有其他仓库',
        detached: '分离 HEAD', noUpstream: '未配置 upstream', unknown: '上游比较暂不可用',
        upstream: '上游', ahead: '领先', behind: '落后', done: '完成',
      },
      en: {
        title: 'Git statusline', sidebar: 'Sidebar footer', header: 'Session header', above: 'Above composer',
        below: 'Below composer', off: 'Hidden', position: 'Position',
        note: 'Project branches and ahead/behind counts in the current session directory. No automatic fetch or diff panel.',
        unavailable: 'Git unavailable', truncated: 'Scan limit reached; more repositories may exist',
        detached: 'Detached HEAD', noUpstream: 'No upstream configured', unknown: 'Upstream comparison unavailable',
        upstream: 'Upstream', ahead: 'Ahead', behind: 'Behind', done: 'Done',
      },
    }

    function positionOf(id) {
      return POSITIONS.find(item => item.id === id) ?? POSITIONS[0]
    }

    // 配置仅影响视图；保留原存储键，过滤旧值及非法位置。
    function readConfig() {
      try {
        return { position: positionOf(JSON.parse(window.localStorage.getItem(CONFIG_KEY))?.position).id }
      } catch {
        return { position: 'sidebar' }
      }
    }

    const styles = {
      row: {
        display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, maxWidth: '100%',
        color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: '20px',
        fontFamily: 'var(--dsw-font-family-mono, ui-monospace, Consolas, monospace)',
      },
      text: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      settings: { display: 'flex', flexDirection: 'column', gap: '12px', color: 'var(--dsw-alias-label-primary)' },
      select: {
        padding: '4px 8px', borderRadius: '6px', color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-background-primary)', border: '1px solid var(--dsw-alias-border-l1)',
      },
    }

    // 侧边栏没有 sessionId；通过标准 selector 读取主视图持有的会话，绝不访问私有 current。
    function currentId(state) {
      const rows = Object.values(state.byId ?? {}).filter(row => (row.retainedBy?.mainView ?? 0) > 0)
      return rows.length === 1 ? rows[0].id : undefined
    }

    function projectText(repo) {
      let text = `${repo.name}: ${repo.branch}`
      if (repo.detached) text += ' (HEAD)'
      if (repo.ahead > 0) text += ` ↑${repo.ahead}`
      if (repo.behind > 0) text += ` ↓${repo.behind}`
      return text
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        let config = readConfig()
        const listeners = new Set()
        const t = ctx.locale.bind('git-statusline')
        const useConfig = () => React.useSyncExternalStore(
          React.useCallback(fn => { listeners.add(fn); return () => listeners.delete(fn) }, []),
          React.useCallback(() => config, []),
        )
        const setConfig = next => {
          config = { position: positionOf(next.position).id }
          try { window.localStorage.setItem(CONFIG_KEY, JSON.stringify(config)) } catch { /* 内存偏好仍可使用。 */ }
          for (const fn of [...listeners]) fn()
          syncPlacement()
        }

        function GitStatusline(props) {
          const selected = props.useSessions(currentId)
          const sessionId = props.sessionId ?? selected
          // 目录变更触发重新读取；目录始终由 Host 决定，不随请求发送。
          const cwd = props.useSessions(state => state.projectionsBySession?.[sessionId]?.values?.workingDirectory
            ?? state.byId?.[sessionId]?.projectionValues?.workingDirectory
            ?? state.byId?.[sessionId]?.cwd)
          const [result, setResult] = React.useState(null)
          React.useEffect(() => {
            let active = true
            let pending = false
            const controller = new AbortController()
            setResult(null)
            const refresh = async () => {
              if (!sessionId || !active || pending || window.document.hidden) return
              pending = true
              try {
                const response = await fetch('/git-statusline/status', {
                  method: 'POST', credentials: 'same-origin', signal: controller.signal,
                  headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }),
                })
                const body = await response.json()
                if (!response.ok || body.ok !== true || !Array.isArray(body.value?.repositories)) {
                  throw new Error(body.error ?? `HTTP ${response.status}`)
                }
                if (active) setResult({ value: body.value })
              } catch (error) {
                if (active && error.name !== 'AbortError') setResult({ error: true })
              } finally { pending = false }
            }
            void refresh()
            const timer = window.setInterval(() => void refresh(), 5000)
            const onVisible = () => { if (!window.document.hidden) void refresh() }
            window.addEventListener('focus', onVisible)
            window.document.addEventListener('visibilitychange', onVisible)
            return () => {
              active = false
              controller.abort()
              window.clearInterval(timer)
              window.removeEventListener('focus', onVisible)
              window.document.removeEventListener('visibilitychange', onVisible)
            }
          }, [sessionId, cwd])
          if (!sessionId || !result) return null
          const repos = result.value?.repositories ?? []
          if (!result.error && repos.length === 0 && !result.value.truncated) return null
          const text = result.error ? t('unavailable') : repos.map(projectText).join(' · ')
          const title = result.error ? text : repos.map(repo => [
            projectText(repo), repo.path,
            repo.detached ? t('detached') : null,
            repo.upstream ? `${t('upstream')}: ${repo.upstream}` : t('noUpstream'),
            repo.upstream && repo.ahead == null ? t('unknown') : null,
            repo.upstream && repo.ahead != null ? `${t('ahead')}: ${repo.ahead}, ${t('behind')}: ${repo.behind}` : null,
          ].filter(Boolean).join('\n')).join('\n\n')
          const warning = result.value?.truncated ? t('truncated') : ''
          const rail = props.position === 'sidebar' && !props.wide
          return h('div', {
            style: { ...styles.row, ...(rail ? { width: '32px', justifyContent: 'center' } : {}),
              ...(props.position === 'above' ? { justifyContent: 'center', width: '100%' } : {}) },
            title: [title, warning].filter(Boolean).join('\n'),
            'aria-label': [text, warning].filter(Boolean).join(' · '),
          }, h('span', { style: styles.text }, rail ? '⑂' : text), warning ? h('span', null, '…') : null)
        }

        function Settings(props) {
          const value = useConfig()
          return h('div', { style: styles.settings },
            h('p', null, t('note')),
            h('label', null, t('position'), ' ', h('select', {
              style: styles.select, value: value.position,
              onChange: event => setConfig({ position: event.target.value }),
            }, POSITIONS.map(item => h('option', { key: item.id, value: item.id }, t(item.id))))),
            h('div', { style: styles.row }, 'frontend: main ↑2 · backend: develop ↓1'),
            h('button', { type: 'button', style: styles.select, onClick: props.close }, t('done')),
          )
        }

        let disposePlacement
        const clearPlacement = () => { disposePlacement?.(); disposePlacement = undefined }
        const syncPlacement = () => {
          clearPlacement()
          const position = positionOf(config.position)
          if (!position.slot) return
          disposePlacement = ctx.slots.inject(position.slot, () => ctx.slots.register({
            name: position.slot, id: 'git-statusline', order: position.order,
          }, props => h(GitStatusline, { ...props, position: position.id })))
        }
        ctx.effect(() => {
          const disposers = Object.entries(dicts).map(([locale, dict]) => ctx.locale.register('git-statusline', locale, dict))
          syncPlacement()
          const onStorage = event => { if (event.key === CONFIG_KEY) { config = readConfig(); for (const fn of [...listeners]) fn(); syncPlacement() } }
          window.addEventListener('storage', onStorage)
          return () => {
            window.removeEventListener('storage', onStorage)
            clearPlacement()
            listeners.clear()
            for (const dispose of disposers) dispose()
          }
        }, 'dsh-git-statusline: locale and placement')
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'git-statusline', order: 40, label: () => t('title'),
        }, Settings))
      },
    }
  },
})
