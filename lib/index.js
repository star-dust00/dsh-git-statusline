import { realpath } from 'node:fs/promises'
import { getProjectBranches } from './git.js'
import { createUpstreamService } from './upstream.js'
import { createGitEnvironmentResolver } from './git-env.js'

export const name = 'dsh-git-statusline'
export const inject = ['webServer', 'sessions', 'workingDirectory']

function writeJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

// 浏览器不能指定路径、远程地址、凭据或任意 Git 参数。
async function readJson(req) {
  let bytes = 0
  const chunks = []
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk)
    if (bytes > 8192) throw new Error('request body too large')
    chunks.push(Buffer.from(chunk))
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function createStatusHandler(ctx, readBranches = getProjectBranches, { fields = ['sessionId'], validate = () => true } = {}) {
  return async (req, res, peer) => {
    if (peer?.principal?.kind !== 'owner') {
      writeJson(res, 403, { ok: false, error: 'owner access required' })
      return
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      writeJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      writeJson(res, 415, { ok: false, error: 'JSON content type required' })
      return
    }
    let body
    try {
      body = await readJson(req)
      if (body === null || typeof body !== 'object' || Array.isArray(body)
        || typeof body.sessionId !== 'string' || !body.sessionId.trim()
        || body.sessionId.length > 256 || Object.keys(body).some(key => !fields.includes(key))
        || !validate(body)) throw new Error('invalid request')
    } catch {
      writeJson(res, 400, { ok: false, error: 'invalid request' })
      return
    }
    const session = ctx.sessions.get(body.sessionId)
    if (!session) {
      writeJson(res, 404, { ok: false, error: 'session not active' })
      return
    }
    if (ctx.workingDirectory.host(session)) {
      writeJson(res, 409, { ok: false, error: 'remote execution host is not supported' })
      return
    }
    try {
      const cwd = ctx.workingDirectory.get(session)
      writeJson(res, 200, { ok: true, value: await readBranches(cwd, { session, body }) })
    } catch (error) {
      // 错误细节仅由 upstream 的脱敏内存环记录，HTTP 不回显原始异常。
      if (['invalid-permission', 'target-changed'].includes(error?.code)) {
        writeJson(res, 409, { ok: false, error: 'permission target changed; refresh settings' })
      } else {
        writeJson(res, 503, { ok: false, error: 'Git branches unavailable' })
      }
    }
  }
}

export function createApiHandler(ctx, service, action, bindProject = async session => session.header.cwd) {
  const permissions = action === 'http-permission'
  return createStatusHandler(ctx, async (cwd, { session, body }) => {
    const projectPathKey = await bindProject(session)
    if (permissions) {
      await service.setHttpPermission(cwd, body.targetId, body.allowed, { projectPathKey })
    } else if (action === 'clear-errors') service.clearErrors()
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
}

// 会话首次打开时补一次改动统计（仅当缓存为空，去重由 service 负责）。
export function attachSessionAddedListener(ctx, service) {
  return ctx.on('api-session/added', summary => {
    const session = ctx.sessions.get(summary?.sessionId)
    if (!session || ctx.workingDirectory.host(session)) return
    return service.refreshChangesIfEmpty(ctx.workingDirectory.get(session))
  })
}

// 对话结束时刷新改动统计：running=false 才触发，开始（true）时不查，避免无意义开销。
export function attachSessionStatusListener(ctx, service) {
  return ctx.on('api-session/status', (sessionId, running) => {
    if (running !== false) return
    const session = ctx.sessions.get(sessionId)
    if (!session || ctx.workingDirectory.host(session)) return
    return service.refreshChanges(ctx.workingDirectory.get(session))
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
    const disposers = ['status', 'diagnostics', 'refresh', 'http-permission', 'clear-errors'].map(action => ctx.webServer.register({
      kind: 'exact', path: `/git-statusline/${action}`, auth: 'required',
      handler: createApiHandler(ctx, service, action, bindProject),
    }))
    // 文件改动统计较慢：会话首次打开补一次，对话结束再刷新，轮询只读缓存。
    const addedOff = attachSessionAddedListener(ctx, service)
    const statusOff = attachSessionStatusListener(ctx, service)
    return async () => {
      addedOff?.()
      statusOff?.()
      for (const dispose of disposers.reverse()) dispose()
      await service.dispose()
      sessionsByProject.clear()
    }
  }, 'dsh-git-statusline: authenticated routes and fetch lifetime')
}
