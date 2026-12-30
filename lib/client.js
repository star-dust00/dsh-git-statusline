window.__ModuleLoader__.load({
  id: 'dsh-git-statusline-plus',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const CONFIG_KEY = 'dsh-git-statusline-plus:config'
    const LEGACY_CONFIG_KEY = 'dsh-git-statusline:config'
    const POSITIONS = [
      { id: 'sidebar', slot: 'sidebar.footer.action', order: -100 },
      { id: 'header', slot: 'conversation.session.header.actions', order: 20 },
      { id: 'above', slot: 'conversation.input.dock', order: 20 },
      { id: 'below', slot: 'conversation.composer.dock', order: 20 },
      { id: 'off', slot: null },
    ]
    const dicts = {
      zh: {
        title: 'Git 状态栏增强版', sidebar: '侧边栏底部', header: '会话顶部', above: '输入框上方',
        below: '输入框下方', off: '不显示', position: '显示位置',
        note: '显示当前会话目录中的项目分支与领先/落后提交数，低频刷新远端。不显示 diff 面板。',
        unavailable: 'Git 暂不可用', truncated: '扫描达到上限，可能还有其他仓库',
        detached: '分离 HEAD', noUpstream: '未设置 upstream', unknown: '上游比较暂不可用',
        noUpstreamNote: '未设置 upstream：仅本地统计改动，不做远端比较/刷新',
        upstream: '上游', ahead: '领先', behind: '落后', done: '完成', unsavedHint: '有未保存的更改，点击完成后生效',
        noSession: '没有唯一的当前主视图会话，暂不查询 Git。', protocol: '协议', credentials: '凭据方式',
        lastSuccess: '最后成功', nextAttempt: '下次刷新', never: '暂无', refreshNow: '立即刷新',
        clearErrors: '清空错误', recentErrors: '最近错误（最多 5 条，仅内存）', noErrors: '暂无错误',
        localCounts: '计数来源：本地旧引用', remoteCounts: '计数来源：远端刷新', unknownCounts: '计数来源：未知',
        ready: '已就绪', refreshing: '刷新中', error: '刷新失败', unconfigured: '未配置',
        reposUnit: '个仓库', expandRepos: '点击展开各项目', projects: '工作区仓库',
        rotateLabel: '多仓库自动轮换', rotateInterval: '轮换间隔', rotateSecUnit: '秒',
        changes: '改动', changesDetail: '已跟踪文件（含已暂存与未暂存）', changesAt: '统计于',
        allowHttp: '允许此 HTTP 目标', revokeHttp: '撤销 HTTP 许可', httpRisk: 'HTTP 明文风险：',
        httpConfirm: '该目标的主机、端口和路径如上。HTTP 会以明文传输身份信息和 Git 数据，可能被窃听或篡改。仅为此精确目标授予本次 Host 运行期间的许可，重启后需重新确认。确定允许？',
      },
      en: {
        title: 'Git statusline Plus', sidebar: 'Sidebar footer', header: 'Session header', above: 'Above composer',
        below: 'Below composer', off: 'Hidden', position: 'Position',
        note: 'Project branches and ahead/behind counts in the current session directory, with low-frequency remote refresh. No diff panel.',
        unavailable: 'Git unavailable', truncated: 'Scan limit reached; more repositories may exist',
        detached: 'Detached HEAD', noUpstream: 'Upstream not set', unknown: 'Upstream comparison unavailable',
        noUpstreamNote: 'No upstream set: local changes only, no remote comparison or refresh',
        upstream: 'Upstream', ahead: 'Ahead', behind: 'Behind', done: 'Done', unsavedHint: 'Unsaved changes - click Done to apply',
        noSession: 'No unique current main-view session; Git is not queried.', protocol: 'Protocol', credentials: 'Credentials',
        lastSuccess: 'Last success', nextAttempt: 'Next refresh', never: 'Not yet', refreshNow: 'Refresh now',
        clearErrors: 'Clear errors', recentErrors: 'Recent errors (at most 5, memory only)', noErrors: 'No errors',
        localCounts: 'Counts: old local references', remoteCounts: 'Counts: remote refresh', unknownCounts: 'Counts: unknown',
        ready: 'Ready', refreshing: 'Refreshing', error: 'Refresh failed', unconfigured: 'Unconfigured',
        reposUnit: 'repos', expandRepos: 'Click to expand projects', projects: 'Workspace repos',
        rotateLabel: 'Auto-rotate repos', rotateInterval: 'Interval', rotateSecUnit: 's',
        changes: 'Changes', changesDetail: 'Tracked files (staged + unstaged)', changesAt: 'Counted at',
        allowHttp: 'Allow this HTTP target', revokeHttp: 'Revoke HTTP permission', httpRisk: 'Plaintext HTTP risk:',
        httpConfirm: 'The target host, port and path are shown above. HTTP transmits identity information and Git data in plaintext, risking interception or tampering. Permission applies only to this exact target during this Host run and requires confirmation again after restart. Allow?',
      },
    }

    function positionOf(id) {
      return POSITIONS.find(item => item.id === id) ?? POSITIONS[0]
    }

    // 轮换间隔边界（秒）：防止非法/极端配置导致高频定时器或数值溢出。
    const ROTATE_MIN_SEC = 2
    const ROTATE_MAX_SEC = 60
    const ROTATE_DEFAULT_SEC = 5
    // 轮换淡入动画：span 的 key 变化时重新触发；reduced-motion 下禁用。
    const ROTATE_CSS = '@keyframes dsh-statusline-plus-rotate-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:none}}'
      + '@media(prefers-reduced-motion:reduce){.dsh-statusline-plus-rotate{animation:none!important}}'
    function clampRotateSec(value) {
      const n = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(n)) return ROTATE_DEFAULT_SEC
      return Math.min(ROTATE_MAX_SEC, Math.max(ROTATE_MIN_SEC, Math.floor(n)))
    }

    // 仅在新键不存在时读取旧版偏好，并归一化复制；旧键始终只读。
    function readConfig() {
      let stored, migrate = false
      try {
        let text = window.localStorage.getItem(CONFIG_KEY)
        if (text === null) {
          text = window.localStorage.getItem(LEGACY_CONFIG_KEY)
          migrate = text !== null
        }
        stored = JSON.parse(text)
      } catch { stored = null }
      const raw = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
      const config = {
        position: positionOf(raw.position).id,
        rotate: typeof raw.rotate === 'boolean' ? raw.rotate : true,
        rotateSec: clampRotateSec(raw.rotateSec ?? ROTATE_DEFAULT_SEC),
      }
      if (migrate) {
        try { window.localStorage.setItem(CONFIG_KEY, JSON.stringify(config)) } catch { /* 旧键仍保持不变。 */ }
      }
      return config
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
        background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1)',
        colorScheme: 'light dark',
      },
      // 原生 option 不继承宿主变量，显式给出不透明背景/前景，修复深色模式下仅选中行可见。
      option: {
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      trigger: {
        cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-secondary)',
        borderRadius: '6px', padding: '0 8px',
      },
      // 弹出面板：不透明底色 + 半透明边框 + 柔和阴影，全部带兜底色以协调深色模式。
      menu: {
        position: 'absolute', bottom: 'calc(100% + 8px)', left: 0, zIndex: 1000,
        minWidth: '320px', maxWidth: '440px', boxSizing: 'border-box', maxHeight: '65vh', overflowY: 'auto',
        display: 'flex', flexDirection: 'column', padding: '4px',
        background: 'var(--dsw-alias-bg-overlay, #1c2128)', color: 'var(--dsw-alias-label-primary, #e6e6e6)',
        border: '1px solid var(--dsw-alias-border-l1, #30363d)', borderRadius: '10px',
        boxShadow: '0 12px 32px rgba(0,0,0,0.45), 0 0 0 1px rgba(255,255,255,0.03)',
        whiteSpace: 'normal', fontFamily: 'var(--dsw-font-family-ui, system-ui, sans-serif)',
      },
      menuHead: {
        display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 10px 10px',
        color: 'var(--dsw-alias-label-secondary, #9aa4b2)', fontSize: '11px',
        textTransform: 'uppercase', letterSpacing: '0.06em', fontWeight: 600,
        borderBottom: '1px solid var(--dsw-alias-border-l1, #30363d)', marginBottom: '4px',
      },
      menuItem: {
        display: 'flex', alignItems: 'center', gap: '8px', padding: '7px 10px',
        borderRadius: '6px', cursor: 'default', lineHeight: '16px',
        flexWrap: 'nowrap', whiteSpace: 'nowrap', minWidth: 0,
      },
      dot: { width: '7px', height: '7px', borderRadius: '50%', flexShrink: 0,
        background: 'var(--dsw-alias-state-success-primary, #22c55e)' },
      repoName: { color: 'var(--dsw-alias-label-primary, #e6e6e6)', fontSize: '13px', fontWeight: 600,
        flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      branchChip: {
        color: 'var(--dsw-alias-label-secondary, #9aa4b2)', fontSize: '11px',
        background: 'var(--dsw-alias-bg-layer-1, #21262d)', border: '1px solid var(--dsw-alias-border-l1, #30363d)',
        borderRadius: '5px', padding: '1px 6px', maxWidth: '150px', overflow: 'hidden',
        textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '0 1 auto', minWidth: 0,
        fontFamily: 'var(--dsw-font-family-mono, ui-monospace, Consolas, monospace)',
      },
      anchor: { position: 'relative', display: 'inline-flex', maxWidth: '100%' },
      // 状态语义色：优先用宿主 --dsw-alias-* 令牌；若宿主未注入该变量（部分 DSH 构建
      // 只声明契约名而不注入值），var() 的第二个参数提供兜底色，深色模式下仍有对比度。
      branch: { color: 'var(--dsw-alias-label-primary, #e6e6e6)' },
      branchGap: { display: 'inline-block', width: '4px' },
      ahead: { color: 'var(--dsw-alias-state-success-primary, #22c55e)', fontWeight: 800, fontSize: '13px' },
      behind: { color: 'var(--dsw-alias-state-warn-primary, #f59e0b)', fontWeight: 800, fontSize: '13px' },
      unknown: { color: 'var(--dsw-alias-state-warn-primary, #f59e0b)' },
      error: { color: 'var(--dsw-alias-state-error-primary, #f25a5a)', fontWeight: 700 },
      // 改动行数用中性次要色，避免与领先绿/落后橙混淆。
      changes: { color: 'var(--dsw-alias-label-secondary, #9aa4b2)', fontWeight: 600 },
      // 下拉菜单专用紧凑状态段：与分支 chip 同为 11px，整段不换行并靠右对齐。
      menuStats: { display: 'inline-flex', alignItems: 'center', gap: '3px',
        flexShrink: 0, whiteSpace: 'nowrap', marginLeft: 'auto', fontSize: '11px', lineHeight: '16px' },
      detached: { color: 'var(--dsw-alias-state-idle-primary, #8b949e)' },
      // 额外仓库徽章：品牌色文字 + 半透明底色 + 边框，确保一眼可见。
      extra: {
        color: 'var(--dsw-alias-brand-primary, #58a6ff)', fontWeight: 700,
        background: 'rgba(88,166,255,0.16)',
        border: '1px solid var(--dsw-alias-brand-primary, #58a6ff)',
        borderRadius: '10px', padding: '0 6px', marginLeft: '4px', fontSize: '11px',
      },
      muted: { color: 'var(--dsw-alias-label-secondary, #9aa4b2)' },
      // 改动数着色：+ 用成功绿、- 用错误红，符合常规 Git 着色习惯。
      addText: { color: 'var(--dsw-alias-state-success-secondary, #4ed17e)', fontWeight: 600 },
      delText: { color: 'var(--dsw-alias-state-error-primary, #f25a5a)', fontWeight: 600 },
      // 轮换文本的淡入动画，仅改 opacity/transform，不影响布局或主题色。
      rotateAnim: { animation: 'dsh-statusline-plus-rotate-in 450ms cubic-bezier(0.22, 1, 0.36, 1)', display: 'inline-flex', alignItems: 'center' },
      // 仓库较多时设置页可滚动：顶部控件与底部“完成”按钮留在滚动区外。
      repoList: {
        display: 'flex', flexDirection: 'column', gap: '10px',
        maxHeight: '40vh', overflowY: 'auto', overscrollBehavior: 'contain',
      },
      unsaved: { color: 'var(--dsw-alias-state-warn-primary, #f59e0b)', fontWeight: 600 },
      // Settings 页视觉加强：更柔和的圆角、间距与微妙的悬停高亮
      settingItem: { borderRadius: '8px', padding: '8px 12px', cursor: 'default' },
      settingItemHover: { background: 'var(--dsw-alias-bg-layer-2, #2a2d35)', transition: 'background 150ms ease' },
    }

    // 侧边栏没有 sessionId；通过标准 selector 读取主视图持有的会话，绝不访问私有 current。
    function currentId(state) {
      const rows = Object.values(state.byId ?? {}).filter(row => (row.retainedBy?.mainView ?? 0) > 0)
      return rows.length === 1 ? rows[0].id : undefined
    }

    // ✓ 的严格口径：有 upstream、↑↓ 都为 0、改动数据已刷新且已跟踪文件无改动。
    // 任一条件不满足（含数据未刷新）都不显示，避免给出未经证实的"干净"结论。
    function isClean(repo) {
      return Boolean(repo.upstream) && repo.ahead === 0 && repo.behind === 0
        && typeof repo.changesAt === 'number' && repo.insertions === 0 && repo.deletions === 0
    }

    function projectText(repo) {
      let text = `${repo.name}: ${repo.branch}`
      if (repo.detached) text += ' (HEAD)'
      if (isClean(repo)) return text + ' ✓'
      if (typeof repo.insertions === 'number' && typeof repo.deletions === 'number'
        && (repo.insertions > 0 || repo.deletions > 0)) {
        text += ` (+${repo.insertions},-${repo.deletions})`
      }
      if (repo.ahead > 0) text += ` ↑${repo.ahead}`
      if (repo.behind > 0) text += ` ↓${repo.behind}`
      if (repo.upstream && (repo.ahead == null || repo.behind == null)) text += ' ↕?'
      if (repo.refresh?.state === 'error') text += ' !'
      return text
    }

    // 状态段（改动数/领先落后/未知/错误）的纯文字彩色节点：状态栏与下拉菜单共用，
    // 不用背景色；+/- 号与数字同色，+ 用更亮一档的成功绿与领先区分。
    function statNodes(repo, compact = false) {
      const small = compact ? { fontSize: '11px', lineHeight: '16px' } : {}
      const bold = compact ? { fontSize: '11px', lineHeight: '16px', fontWeight: 700 } : {}
      const nodes = []
      if (typeof repo.insertions === 'number' && typeof repo.deletions === 'number'
        && (repo.insertions > 0 || repo.deletions > 0)) {
        nodes.push(h('span', { key: 'changes', style: { ...styles.changes, ...small } }, ' (',
          h('span', { key: 'add', style: { ...styles.addText, ...small } }, `+${repo.insertions}`),
          ',',
          h('span', { key: 'del', style: { ...styles.delText, ...small } }, `-${repo.deletions}`), ')'))
      }
      if (repo.ahead > 0) nodes.push(h('span', { key: 'ahead', style: { ...styles.ahead, ...bold } }, ` ↑${repo.ahead}`))
      if (repo.behind > 0) nodes.push(h('span', { key: 'behind', style: { ...styles.behind, ...bold } }, ` ↓${repo.behind}`))
      if (repo.upstream && (repo.ahead == null || repo.behind == null)) {
        nodes.push(h('span', { key: 'unknown', style: { ...styles.unknown, ...small } }, ' ↕?'))
      }
      if (repo.refresh?.state === 'error') nodes.push(h('span', { key: 'error', style: { ...styles.error, ...small } }, ' !'))
      return compact ? h('span', { key: 'stats', style: styles.menuStats }, nodes) : nodes
    }

    // 与 projectText 一一对应的彩色分段：分支名用主文字色，领先用成功色，
    // 落后用警告色，未知/失败用警告或错误色，保证状态一眼可辨。
    function projectNodes(repo) {
      const nodes = [h('span', { key: 'name', style: styles.muted }, `${repo.name}: `),
        h('span', { key: 'branch', style: styles.branch }, repo.branch)]
      if (repo.detached) nodes.push(h('span', { key: 'detached', style: styles.detached }, ' (HEAD)'))
      const gap = h('span', { key: 'branchGap', style: styles.branchGap })
      if (isClean(repo)) {
        nodes.push(gap, h('span', { key: 'clean', style: styles.ahead }, ' ✓'))
        return h('span', { key: 'project' }, nodes)
      }
      return h('span', { key: 'project' }, nodes.concat(gap, statNodes(repo)))
    }

    // 当前展开的底部菜单：由 apply 层的全局监听统一关闭，避免依赖 CSS 层叠。
    let activeMenu = null

    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) {
        let config = readConfig()
        const listeners = new Set()
        const t = ctx.locale.bind('git-statusline-plus')
        const useConfig = () => React.useSyncExternalStore(
          React.useCallback(fn => { listeners.add(fn); return () => listeners.delete(fn) }, []),
          React.useCallback(() => config, []),
        )
        const setConfig = next => {
          config = {
            position: positionOf(next.position).id,
            rotate: typeof next.rotate === 'boolean' ? next.rotate : config.rotate,
            rotateSec: clampRotateSec(next.rotateSec ?? config.rotateSec),
          }
          try { window.localStorage.setItem(CONFIG_KEY, JSON.stringify(config)) } catch { /* 内存偏好仍可使用。 */ }
          for (const fn of [...listeners]) fn()
          syncPlacement()
        }

        function useSession(props) {
          const useSessions = props.useSessions ?? (selector => selector({}))
          const selected = useSessions(currentId)
          const sessionId = props.sessionId ?? selected
          // 目录变更触发重新读取；目录始终由 Host 决定，不随请求发送。
          const cwd = useSessions(state => state.projectionsBySession?.[sessionId]?.values?.workingDirectory
            ?? state.byId?.[sessionId]?.projectionValues?.workingDirectory
            ?? state.byId?.[sessionId]?.cwd)
          return { sessionId, cwd }
        }

        // 每种请求在同一会话/目录生命周期内去重；旧结果和卸载后的操作一律丢弃。
        function useInspection(sessionId, cwd, kind) {
          const [storedResult, setResult] = React.useState(null)
          const runtime = React.useRef(null)
          React.useEffect(() => {
            const scope = { active: true, pending: new Set(), controller: new AbortController(), sessionId, cwd }
            runtime.current = scope
            setResult(null)
            scope.request = async (operation = kind, data = {}) => {
              if (!sessionId || !scope.active || scope.pending.has(operation)) return
              scope.pending.add(operation)
              try {
                const body = await ctx.connection.rpc.call('/git-statusline-plus', `git-statusline-plus/${operation}`,
                  { sessionId, ...data }, scope.controller.signal)
                if (body?.ok !== true) throw new Error('Request failed')
                if (!scope.active) return
                if (operation === kind) {
                  if (!Array.isArray(body.value?.repositories)) throw new Error('Invalid response')
                  setResult({ value: body.value, sessionId, cwd })
                } else if (scope.pending.has(kind)) scope.reinspect = true
                else await scope.request(kind)
              } catch (error) {
                if (scope.active && error?.name !== 'AbortError') setResult({ error: true, sessionId, cwd })
              } finally {
                scope.pending.delete(operation)
                if (operation === kind && scope.reinspect) {
                  scope.reinspect = false
                  void scope.request(kind)
                }
              }
            }
            const refresh = () => { if (!window.document.hidden) void scope.request() }
            void refresh()
            const timer = sessionId ? window.setInterval(refresh, 5000) : null
            const onVisible = () => { if (!window.document.hidden) void refresh() }
            window.addEventListener('focus', onVisible)
            window.document.addEventListener('visibilitychange', onVisible)
            return () => {
              scope.active = false
              scope.controller.abort()
              if (timer != null) window.clearInterval(timer)
              window.removeEventListener('focus', onVisible)
              window.document.removeEventListener('visibilitychange', onVisible)
            }
          }, [sessionId, cwd, kind])
          const act = (operation, data) => {
            const scope = runtime.current
            if (scope?.sessionId === sessionId && scope.cwd === cwd) void scope.request(operation, data)
          }
          const result = storedResult?.sessionId !== undefined
            && (storedResult.sessionId !== sessionId || storedResult.cwd !== cwd) ? null : storedResult
          return { result, act }
        }

        const dateText = value => value == null ? t('never') : new Date(value).toLocaleString()
        const metadata = repo => {
          const refresh = repo.refresh ?? {}
          const changeLine = typeof repo.changesAt === 'number'
            ? `${t('changes')}: +${repo.insertions},-${repo.deletions} (${t('changesDetail')}) · ${t('changesAt')} ${dateText(repo.changesAt)}`
            : `${t('changes')}: ${t('unknown')}`
          if (!repo.upstream) return [changeLine, t('noUpstreamNote')].join('\n')
          return [
            changeLine,
            `${t('protocol')}: ${refresh.protocol ?? t('unconfigured')}`,
            `${t('credentials')}: ${refresh.credentialMode ?? t('unconfigured')}`,
            t(['ready', 'refreshing', 'error', 'unconfigured'].includes(refresh.state) ? refresh.state : 'unconfigured'),
            `${t('lastSuccess')}: ${dateText(refresh.lastSuccess)}`,
            `${t('nextAttempt')}: ${dateText(refresh.nextAttempt)}`,
            t(repo.countsSource === 'remote' ? 'remoteCounts' : repo.countsSource === 'local' ? 'localCounts' : 'unknownCounts'),
          ].join('\n')
        }

        function GitStatusline(props) {
          const { sessionId, cwd } = useSession(props)
          const { result } = useInspection(sessionId, cwd, 'status')
          const [open, setOpen] = React.useState(false)
          const [activeIndex, setActiveIndex] = React.useState(0)
          const cfg = useConfig()
          const repos = result?.value?.repositories ?? []
          const rotateCount = repos.length
          // 多仓库定时轮换：仅开启轮换且 ≥2 个仓库、下拉未展开时运行；页面不可见时暂停。
          React.useEffect(() => {
            if (!cfg.rotate || rotateCount < 2 || open) return
            const timer = window.setInterval(() => {
              if (!window.document.hidden) setActiveIndex(i => (i + 1) % rotateCount)
            }, cfg.rotateSec * 1000)
            return () => window.clearInterval(timer)
          }, [cfg.rotate, cfg.rotateSec, rotateCount, open])
          if (!sessionId || !result) return null
          const unavailable = result.error || result.value?.unavailable
          if (!unavailable && repos.length === 0 && !result.value.truncated) return null
          // 取模防止仓库数量变化后索引越界。
          const shown = repos[activeIndex % rotateCount] ?? { name: '', branch: '' }
          const text = unavailable ? t('unavailable') : repos.map(projectText).join(' · ')
          const title = unavailable ? text : repos.map(repo => [
            projectText(repo), repo.path,
            repo.detached ? t('detached') : null,
            repo.upstream ? `${t('upstream')}: ${repo.upstream}` : null,
            repo.upstream && repo.ahead == null ? t('unknown') : null,
            repo.upstream && repo.ahead != null ? `${t('ahead')}: ${repo.ahead}, ${t('behind')}: ${repo.behind}` : null,
            metadata(repo),
          ].filter(Boolean).join('\n')).join('\n\n')
          const warning = result.value?.truncated ? t('truncated') : ''
          const rail = props.position === 'sidebar' && !props.wide
          // 底部位置：直接显示第一个仓库；多个时用下拉展示其余仓库，避免横排拉长底栏。
          if (props.position === 'sidebar' || props.position === 'below') {
            return h('div', { style: styles.anchor },
              h('button', {
                type: 'button', style: { ...styles.trigger, ...(rail ? { padding: '0 6px', height: '28px' } : styles.row) },
                title: [title, warning, repos.length > 1 ? t('expandRepos') : ''].filter(Boolean).join('\n'),
                'aria-label': [text, warning].filter(Boolean).join(' · '),
                'aria-expanded': open, onClick: event => {
                  if (repos.length <= 1) return
                  const next = !open
                  setOpen(next)
                  if (next) {
                    event.stopPropagation()
                    activeMenu = { anchor: event.currentTarget, close: () => setOpen(false) }
                  } else activeMenu = null
                },
              }, rail ? '⑂' : (unavailable
                ? h('span', { style: styles.error }, t('unavailable'))
                : (cfg.rotate && rotateCount >= 2
                  ? h('span', { key: `rot-${activeIndex}`, className: 'dsh-statusline-plus-rotate', style: styles.rotateAnim }, projectNodes(shown))
                  : projectNodes(shown))),
              repos.length > 1
                ? h('span', { key: 'extra', style: styles.extra }, ` +${repos.length - 1}`)
                : (warning ? h('span', { key: 'warn', style: styles.unknown }, ' …') : null)),
              open ? h('div', { style: styles.menu, role: 'menu' },
                h('div', { style: styles.menuHead }, t('projects'), ' · ', repos.length),
                unavailable
                  ? h('div', { style: { ...styles.menuItem, ...styles.error } }, t('unavailable'))
                  : repos.map((repo, index) => h('div', {
                    key: repo.path ?? index, style: { ...styles.menuItem, background: 'transparent' },
                    role: 'menuitem', title: metadata(repo),
                  },
                    h('span', { style: styles.dot }),
                    h('span', { style: styles.repoName }, repo.name),
                    h('span', { style: styles.branchChip }, repo.detached ? `(${repo.branch})` : repo.branch),
                    isClean(repo)
                      ? h('span', { key: 'stats', style: styles.menuStats },
                        h('span', { key: 'clean', style: { ...styles.ahead, fontSize: '11px', lineHeight: '16px', fontWeight: 700 } }, ' ✓'))
                      : statNodes(repo, true),
                  )),
                warning ? h('div', { style: { ...styles.menuItem, ...styles.unknown, fontSize: '11px' } }, warning) : null,
              ) : null,
              cfg.rotate && rotateCount >= 2
                ? h('style', { key: 'dsh-statusline-plus-rotate-css' }, ROTATE_CSS) : null,
            )
          }
          return h('div', {
            style: { ...styles.row, ...(props.position === 'above' ? { justifyContent: 'center', width: '100%' } : {}) },
            title: [title, warning].filter(Boolean).join('\n'),
            'aria-label': [text, warning].filter(Boolean).join(' · '),
          }, h('span', { style: styles.text },
            unavailable
              ? h('span', { style: styles.error }, t('unavailable'))
              : repos.map((repo, index) => h('span', { key: repo.path ?? index },
                index > 0 ? h('span', { style: styles.muted }, ' · ') : null,
                projectNodes(repo))),
          ), warning ? h('span', { key: 'warn', style: styles.unknown }, ' …') : null)
        }

        function Settings(props) {
          const value = useConfig()
          const { sessionId, cwd } = useSession(props)
          const { result, act } = useInspection(sessionId, cwd, 'diagnostics')
          const repos = result?.value?.repositories ?? []
          const errors = (result?.value?.errors ?? []).slice(0, 5)
          // 设置改动先进入草稿，点击“完成”才写入配置，避免输入过程中被即时钳制。
          const [draft, setDraft] = React.useState({
            position: value.position, rotate: value.rotate, rotateSec: value.rotateSec,
          })
          const changed = draft.position !== value.position || draft.rotate !== value.rotate
            || String(draft.rotateSec) !== String(value.rotateSec)
          const setDraftField = (field, fieldValue) => setDraft({ ...draft, [field]: fieldValue })
          const commit = () => { setConfig(draft); props.close() }
          return h('div', { style: styles.settings },
            h('p', null, t('note')),
            h('label', null, t('position'), ' ', h('select', {
              style: styles.select, value: draft.position,
              onChange: event => setDraftField('position', event.target.value),
            }, POSITIONS.map(item => h('option', { key: item.id, value: item.id, style: styles.option }, t(item.id))))),
            h('label', { style: styles.row },
              h('input', {
                type: 'checkbox', checked: draft.rotate,
                onChange: event => setDraftField('rotate', event.target.checked),
              }), t('rotateLabel')),
            h('label', { style: styles.row }, t('rotateInterval'), ' ',
              h('input', {
                type: 'number', min: ROTATE_MIN_SEC, max: ROTATE_MAX_SEC, step: 1,
                value: draft.rotateSec, disabled: !draft.rotate, style: styles.select,
                onChange: event => setDraftField('rotateSec', event.target.value),
                onBlur: () => setDraftField('rotateSec', clampRotateSec(draft.rotateSec)),
              }), t('rotateSecUnit'), ' (', ROTATE_MIN_SEC, '-', ROTATE_MAX_SEC, ')'),
            changed ? h('p', { role: 'status', style: styles.unsaved }, t('unsavedHint')) : null,
            !sessionId ? h('p', null, t('noSession')) : h('div', { style: styles.settings },
              result?.error || result?.value?.unavailable ? h('p', { role: 'status' }, t('unavailable')) : null,
              h('div', { style: styles.row },
                h('button', { type: 'button', style: styles.select, onClick: () => act('refresh') }, t('refreshNow')),
                h('button', { type: 'button', style: styles.select, onClick: () => act('clear-errors') }, t('clearErrors'))),
              h('div', { style: styles.muted }, `${t('projects')} (${repos.length})`),
              h('div', { style: styles.repoList },
                repos.map(repo => {
                  const changesMeta = metadata(repo)
                  const hasChanges = typeof repo.insertions === 'number' && (repo.insertions > 0 || repo.deletions > 0)
                  return h('div', {
                    key: repo.path,
                    style: { ...styles.settings, ...styles.settingItem },
                    onMouseEnter: () => { if (!changed) setDraftField('tempHover', repo.path) },
                    onMouseLeave: () => { if (!changed) setDraftField('tempHover', null) },
                  }, [
                    h('strong', null, projectNodes(repo)),
                    h('span', { style: { whiteSpace: 'pre-line' } }, changesMeta),
                    hasChanges && repo.insertions > 0
                      ? h('span', { key: 'add', style: { ...styles.addText, marginLeft: '8px' } }, `+${repo.insertions}`) : null,
                    hasChanges && repo.deletions > 0
                      ? h('span', { key: 'del', style: { ...styles.delText, marginLeft: '4px' } }, `-${repo.deletions}`) : null,
                    repo.refresh?.protocol === 'http' && repo.refresh.targetId && repo.refresh.remoteLabel
                      ? h('div', null,
                        h('p', null, t('httpRisk'), ' ', repo.refresh.remoteLabel),
                        h('button', { type: 'button', style: styles.select, onClick: () => {
                          const refresh = repo.refresh
                          if (refresh.httpAllowed || window.confirm(`${t('httpRisk')} ${refresh.remoteLabel}\n\n${t('httpConfirm')}`)) {
                            act('http-permission', { targetId: refresh.targetId, allowed: !refresh.httpAllowed })
                          }
                        } }, t(repo.refresh.httpAllowed ? 'revokeHttp' : 'allowHttp'))) : null,
                  ])
                })),
              result?.value?.truncated ? h('p', null, t('truncated')) : null,
              h('strong', null, t('recentErrors')),
              errors.length ? h('ul', null, errors.map((error, index) => h('li', { key: index },
                `${dateText(error.time)} · ${error.project} · ${error.stage} · ${error.code}: ${error.message} ×${error.count}`)))
                : h('p', null, t('noErrors'))),
            h('button', { type: 'button', style: styles.select, onClick: commit }, t('done')),
          )
        }

        let disposePlacement
        const clearPlacement = () => { disposePlacement?.(); disposePlacement = undefined }
        const syncPlacement = () => {
          clearPlacement()
          const position = positionOf(config.position)
          if (!position.slot) return
          disposePlacement = ctx.slots.inject(position.slot, () => ctx.slots.register({
            name: position.slot, id: 'git-statusline-plus', order: position.order,
          }, props => h(GitStatusline, { ...props, position: position.id })))
        }
        ctx.effect(() => {
          const disposers = Object.entries(dicts).map(([locale, dict]) => ctx.locale.register('git-statusline-plus', locale, dict))
          syncPlacement()
          const onStorage = event => { if (event.key === CONFIG_KEY) { config = readConfig(); for (const fn of [...listeners]) fn(); syncPlacement() } }
          // document 级监听：点击菜单按钮之外或按 Escape 关闭，不依赖 z-index / 层叠上下文。
          const onPointer = event => {
            if (!activeMenu) return
            if (activeMenu.anchor?.contains?.(event.target)) return
            activeMenu.close()
            activeMenu = null
          }
          const onKey = event => {
            if (activeMenu && event.key === 'Escape') { activeMenu.close(); activeMenu = null }
          }
          window.addEventListener('storage', onStorage)
          window.document.addEventListener('pointerdown', onPointer)
          window.document.addEventListener('keydown', onKey)
          return () => {
            window.removeEventListener('storage', onStorage)
            window.document.removeEventListener('pointerdown', onPointer)
            window.document.removeEventListener('keydown', onKey)
            if (activeMenu) activeMenu.close()
            activeMenu = null
            clearPlacement()
            listeners.clear()
            for (const dispose of disposers) dispose()
          }
        }, 'dsh-git-statusline-plus: locale and placement')
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'git-statusline-plus', order: 40, label: () => t('title'),
        }, Settings))
      },
    }
  },
})
