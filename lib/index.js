import { realpath } from 'node:fs/promises'
import { getProjectBranches } from './git.js'
import { createUpstreamService } from './upstream.js'
import { createGitEnvironmentResolver } from './git-env.js'

export const name = 'dsh-git-statusline-plus'
export const inject = ['connection', 'sessions', 'workingDirectory']

const operations = ['status', 'diagnostics', 'refresh', 'http-permission', 'clear-errors']
const endpointFor = action => `git-statusline-plus/${action}`
const failure = (code, message) => ({ ok: false, error: { code, message, details: {} } })
const cancelled = () => failure('cancelled', 'Git operation cancelled')

export function createStatusHandler(ctx, readBranches = getProjectBranches, { fields = ['sessionId'], validate = () => true } = {}) {
  return async (_endpoint, body, signal, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      return failure('forbidden', 'owner access required')
    }
    if (signal?.aborted) return cancelled()
    // RPC 只接收有限的 JSON 字段，浏览器不能指定路径、凭据或任意 Git 参数。
    try {
      if (body === null || typeof body !== 'object' || Array.isArray(body)
        || ![Object.prototype, null].includes(Object.getPrototypeOf(body))
        || typeof body.sessionId !== 'string' || !body.sessionId.trim()
        || body.sessionId.length > 256 || Reflect.ownKeys(body).some(key => !fields.includes(key))
        || Buffer.byteLength(JSON.stringify(body), 'utf8') > 8192
        || !validate(body)) throw new Error('invalid request')
    } catch {
      return failure('invalid-request', 'invalid request')
    }
    try {
      const session = ctx.sessions.get(body.sessionId)
      if (!session) return failure('session-not-active', 'session not active')
      if (ctx.workingDirectory.host(session)) {
        return failure('remote-host-unsupported', 'remote execution host is not supported')
      }
      const cwd = ctx.workingDirectory.get(session)
      if (signal?.aborted) return cancelled()
      const value = await readBranches(cwd, { session, body, signal })
      return signal?.aborted ? cancelled() : { ok: true, value }
    } catch (error) {
      if (signal?.aborted) return cancelled()
      // 错误细节仅由 upstream 的脱敏内存环记录，RPC 不回显原始异常。
      if (['invalid-permission', 'target-changed'].includes(error?.code)) {
        return failure('target-changed', 'permission target changed; refresh settings')
      }
      return failure('unavailable', 'Git branches unavailable')
    }
  }
}

export function createApiHandler(ctx, service, action, bindProject = async session => session.header.cwd) {
  const permissions = action === 'http-permission'
  const handler = createStatusHandler(ctx, async (cwd, { session, body, signal }) => {
    const projectPathKey = await bindProject(session)
    if (signal?.aborted) return
    if (permissions) {
      await service.setHttpPermission(cwd, body.targetId, body.allowed, { projectPathKey })
    } else if (action === 'clear-errors') await service.clearErrors()
    if (signal?.aborted) return
    const value = await service.status(cwd, {
      projectPathKey, auto: action === 'status' || action === 'refresh', force: action === 'refresh',
    })
    if (action === 'status') {
      const { errors: _errors, ...publicValue } = value
      return publicValue
    }
    return value
  }, {
    fields: permissions ? ['sessionId', 'targetId', 'allowed'] : ['sessionId'],
    validate: permissions
      ? body => typeof body.targetId === 'string' && /^[a-f0-9]{64}$/.test(body.targetId) && typeof body.allowed === 'boolean'
      : () => true,
  })
  return (endpoint, payload, signal, peer) => {
    if (!operations.includes(action) || endpoint !== endpointFor(action)) {
      return Promise.resolve(failure('unknown-endpoint', 'unknown Git statusline endpoint'))
    }
    return handler(endpoint, payload, signal, peer)
  }
}

// 独立逻辑通道避免占用 Gateway 唯一的 /api 拦截器，通道内仅处理已知端点。
export function attachApi(ctx, service, bindProject) {
  const handlers = new Map(operations.map(action => [endpointFor(action), createApiHandler(ctx, service, action, bindProject)]))
  const rpcOff = ctx.connection.rpc.handle('/git-statusline-plus',
    (endpoint, payload, signal, peer) => handlers.get(endpoint)?.(endpoint, payload, signal, peer)
      ?? Promise.resolve(failure('unknown-endpoint', 'unknown Git statusline endpoint')))
  const addedOff = attachSessionAddedListener(ctx, service)
  const statusOff = attachSessionStatusListener(ctx, service)
  return async () => {
    // 所有清理都要尝试且等待完成，不能因一个监听器清理失败而遗留 Git 进程。
    const results = await Promise.allSettled([
      rpcOff, addedOff, statusOff, () => service.dispose(),
    ].map(dispose => Promise.resolve().then(() => dispose?.())))
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (errors.length) throw new AggregateError(errors, 'Git statusline cleanup failed')
  }
}

// 会话首次打开：有在途查询则复用，没有则发一轮。
export function attachSessionAddedListener(ctx, service) {
  return ctx.on('api-session/added', summary => {
    const session = ctx.sessions.get(summary?.sessionId)
    if (!session || ctx.workingDirectory.host(session)) return
    return service.refreshOnOpen(ctx.workingDirectory.get(session))
  })
}

// 对话结束时刷新改动统计：running=false 才触发，开始（true）时不查，避免无意义开销。
export function attachSessionStatusListener(ctx, service) {
  return ctx.on('api-session/status', (sessionId, running) => {
    if (running !== false) return
    const session = ctx.sessions.get(sessionId)
    if (!session || ctx.workingDirectory.host(session)) return
    return service.refreshChanges(ctx.workingDirectory.get(session), { final: true })
  })
}

export function apply(ctx) {
  // 可选服务只提供可信元数据；无插件时不建立硬依赖、不读取凭据库。
  const sessionsByProject = new Map()
  const resolveEnvironment = createGitEnvironmentResolver(ctx, {
    getHints(projectPathKey) {
      const sessionId = sessionsByProject.get(projectPathKey)
      const agent = sessionId && ctx.get?.('agents')?.get(sessionId)
      const shellEnv = ctx.get?.('shellEnv')
      if (agent && shellEnv) return shellEnv.collect({ agent })
      // 当前有 Forge 的环境贡献却缺少调用会话，不能偷偷回退到另一个身份。
      if (shellEnv?.list().some(info => info.key === 'DSH_GIT_FORGE_HELPER')) {
        throw new Error('credential session unavailable')
      }
      return undefined
    },
  })
  const service = createUpstreamService({ resolveEnvironment })
  const bindProject = async session => {
    const original = session.header.cwd ?? ctx.workingDirectory.get(session)
    const agent = ctx.get?.('agents')?.get(session.id)
    const shellEnv = ctx.get?.('shellEnv')
    const trusted = agent && shellEnv ? shellEnv.collect({ agent }) : undefined
    let projectPathKey
    if (typeof trusted?.DSH_GIT_FORGE_PROJECT === 'string' && trusted.DSH_GIT_FORGE_PROJECT) {
      projectPathKey = trusted.DSH_GIT_FORGE_PROJECT
    } else {
      try { projectPathKey = await realpath(original) } catch { projectPathKey = original }
    }
    if (sessionsByProject.size >= 200 && !sessionsByProject.has(projectPathKey)) {
      sessionsByProject.delete(sessionsByProject.keys().next().value)
    }
    sessionsByProject.set(projectPathKey, session.id)
    return projectPathKey
  }
  ctx.effect(() => {
    const disposeApi = attachApi(ctx, service, bindProject)
    return async () => {
      try { await disposeApi() } finally { sessionsByProject.clear() }
    }
  }, 'dsh-git-statusline-plus: owner RPC and Git service lifetime')
}
