import { getProjectBranches } from './git.js'

export const name = 'dsh-git-statusline'
export const inject = ['webServer', 'sessions', 'workingDirectory']

function writeJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

// 请求仅接受会话标识，不接受浏览器传入的任意目录。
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

export function createStatusHandler(ctx, readBranches = getProjectBranches) {
  return async (req, res, peer) => {
    // 由宿主完成认证；当前版本只向工作区所有者开放，不绕过分享访问权限。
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
        || body.sessionId.length > 256 || Object.keys(body).some(key => key !== 'sessionId')) {
        throw new Error('invalid request')
      }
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
      writeJson(res, 200, { ok: true, value: await readBranches(cwd) })
    } catch {
      writeJson(res, 503, { ok: false, error: 'Git branches unavailable' })
    }
  }
}

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/git-statusline/status',
    auth: 'required',
    handler: createStatusHandler(ctx),
  }), 'dsh-git-statusline: authenticated status route')
}
