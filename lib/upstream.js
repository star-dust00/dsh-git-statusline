import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { createProjectBranchesReader, createChangeReader, GitQueryError } from './git.js'

const MIN_FORCE = 30_000
const INTERVAL = 300_000
const MAX_BYTES = 64 * 1024
// Module-owned state makes requests from different host sessions share one fetch.
const jobs = new Map()
const queue = []
const processClosures = new WeakMap()
let active = null
let serviceSerial = 0

function failure(code, message) {
  return Object.assign(new Error(message), { code })
}

async function credentialPhase(operation, signal) {
  if (signal.aborted) throw failure('disposed', 'Git operation cancelled')
  let timer, abort
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        abort = () => reject(failure('disposed', 'Git operation cancelled'))
        signal.addEventListener('abort', abort, { once: true })
        timer = setTimeout(() => reject(failure('credential-timeout', 'Credential configuration timed out')), 10_000)
      }),
    ])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  }
}

function killTree(child) {
  if (process.platform === 'win32' && child.pid) {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true,
    })
    // Let taskkill enumerate descendants before terminating the root process.
    killer.on('error', () => child.kill('SIGKILL'))
    killer.on('close', () => child.kill('SIGKILL'))
    return
  }
  child.kill('SIGKILL')
}

function safeEnvironment(extra = {}) {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^GIT_(TRACE|CONFIG|CURL|DIR$|WORK_TREE$|COMMON_DIR$|INDEX_FILE$|SSH|ASKPASS)/i.test(key)) delete env[key]
  }
  Object.assign(env, extra, {
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never',
    GCM_GUI_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', DSH_GIT_FORGE_HELPER_DEBUG: '0', LC_ALL: 'C',
  })
  for (const key of Object.keys(env)) {
    if (/^(GIT_(TRACE|CURL_VERBOSE)|GCM_(TRACE|DEBUG)|DSH_HELPER_DEBUG$)/i.test(key)) delete env[key]
  }
  return env
}

// DI: runGit(cwd, argumentArray, { env, signal, timeoutMs }) -> stdout string.
function runGit(cwd, args, { env, signal, timeoutMs = 30_000 } = {}) {
  return new Promise((accept, reject) => {
    if (signal?.aborted) return reject(failure('disposed', 'Git operation cancelled'))
    const child = spawn('git', ['-C', cwd, '--no-pager', '-c', 'trace2.eventTarget=', '-c', 'trace2.perfTarget=', '-c', 'trace2.normalTarget=', ...args], {
      env: safeEnvironment(env), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      detached: process.platform !== 'win32',
    })
    if (signal) processClosures.set(signal, new Promise((acceptClose) => child.once('close', acceptClose)))
    let stdout = ''
    let stderr = ''
    let bytes = 0
    let settled = false
    const terminate = () => {
      if (process.platform !== 'win32' && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { killTree(child) }
      } else killTree(child)
    }
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (error) reject(error)
      else accept(stdout)
    }
    const abort = () => { terminate(); finish(failure('disposed', 'Git operation cancelled')) }
    const timer = setTimeout(() => { terminate(); finish(failure('timeout', 'Git operation timed out')) }, timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    const collect = (chunk, isError) => {
      bytes += chunk.length
      if (bytes > MAX_BYTES) {
        terminate()
        finish(failure('output-limit', 'Git output exceeded 64 KiB'))
      } else if (isError) stderr += chunk.toString('utf8')
      else stdout += chunk.toString('utf8')
    }
    child.stdout.on('data', (chunk) => collect(chunk, false))
    child.stderr.on('data', (chunk) => collect(chunk, true))
    child.on('error', (error) => finish(failure('unavailable', error.message)))
    child.on('close', (code) => finish(code === 0 ? null : failure('git-error', stderr.trim() || `Git exited with ${code}`)))
  })
}

const digest = (value) => createHash('sha256').update(value).digest('hex')
const canonical = (path) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)

function parseRemote(value) {
  if (!value || /[\x00-\x20\x7f?#]/.test(value)) throw failure('unsafe-url', 'Remote URL contains unsupported characters')
  if (/^(https?|ssh):\/\//i.test(value)) {
    let url
    try { url = new URL(value) } catch { throw failure('unsafe-url', 'Invalid remote URL') }
    const protocol = url.protocol.slice(0, -1).toLowerCase()
    if (!url.hostname || url['pass' + 'word'] || (protocol !== 'ssh' && url.username)) {
      throw failure('unsafe-url', 'Remote URL user information is not permitted')
    }
    if (protocol === 'ssh' && url.username && !/^[a-zA-Z0-9_.-]+$/.test(url.username)) {
      throw failure('unsafe-url', 'Unsafe SSH user information')
    }
    return { protocol, label: url.href }
  }
  if (value.includes('://')) throw failure('unsupported-protocol', 'Unsupported remote transport')
  const scp = value.match(/^(?:([a-zA-Z0-9_.-]+)@)?([a-zA-Z0-9.-]+):([^:]+)$/)
  if (scp && scp[2].length > 1) return { protocol: 'ssh', label: value }
  throw failure('unsupported-protocol', 'Only HTTP, HTTPS and SSH Git remotes are supported')
}

function redact(value) {
  return String(value ?? '')
    .replace(/-----BEGIN[^\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END[^\r\n]*PRIVATE KEY-----|$)/gi, '[REDACTED PRIVATE KEY]')
    .replace(/\b(?:https?|ssh):\/\/[^\s<>"']+/gi, (url) => url.replace(/\/\/[^/\s]*@/, '//[REDACTED]@').replace(/[?#].*$/, '[REDACTED]'))
    .replace(/\b(authorization\s*[:=]\s*)(?:[^\r\n]+)/gi, '$1[REDACTED]')
    .replace(/\b((?:pass(?:word|wd)|token|secret|access_token|private[_ -]?key)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/\b(?:gh[pousr]_[a-zA-Z0-9_]+|github_pat_[a-zA-Z0-9_]+)\b/g, '[REDACTED]')
    .slice(0, 1024)
}

function errorCode(error) {
  if (typeof error?.code === 'string' && error.code !== 'git-error') return error.code
  const text = String(error?.message ?? error)
  if (/couldn't find remote ref|remote ref does not exist|no such remote ref/i.test(text)) return 'missing-branch'
  if (/authentication failed|could not read Username|permission denied|invalid credentials|repository not found/i.test(text)) return 'auth'
  if (/host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) return 'ssh-trust'
  if (/certificate|SSL|TLS/i.test(text)) return 'tls'
  if (/timed? out/i.test(text)) return 'timeout'
  return 'fetch-error'
}

function drain() {
  if (active) return
  const job = queue.shift()
  if (!job) return
  active = job
  job.promise = job.run().catch(() => {}).finally(() => {
    jobs.delete(job.key)
    active = null
    drain()
  })
}

export function createUpstreamService({ runGit: query = runGit, now = Date.now, random = Math.random, resolveEnvironment } = {}) {
  // 授权、错误、缓存归实例所有；插件卸载不能把 HTTP 许可留给下次加载。
  const targets = new Map()
  const permissions = new Set()
  const serviceId = ++serviceSerial
  const errors = []
  const controllers = new Set()
  const ownedJobs = new Set()
  let disposed = false
  const read = createProjectBranchesReader({ runGit: async (cwd, args) => {
    try { return await execute(cwd, args, {}, 2000) } catch (error) {
      if (error.code === 'git-error' || (typeof error.code === 'number' && error.code > 0)) throw new GitQueryError(error.message)
      throw error
    }
  }, now })
  // 已跟踪文件改动统计较慢，只在会话开始/结束时刷新；轮询直接读缓存。
  const readChanges = createChangeReader({ runGit: async (path, args) => {
    const output = await execute(path, args, {}, 5000)
    if (typeof output !== 'string') throw failure('invalid-output', 'Git runner must return stdout text')
    return output
  } })
  // path(小写) -> { insertions, deletions, clean, at }；clean 表示已跟踪文件无改动。
  const changeCache = new Map()
  const changeInflight = new Map()
  // 首次打开补位失败后的冷却，避免每次轮询都重试慢速查询。
  const changeBackoff = new Map()
  const CHANGE_BACKOFF_MS = 30_000

  // 双重保证：缓存与在途查询都按【仓库路径】索引（同一仓库被多个工作区包含时也不会重复查）；
  // 工作区(cwd)只用于失败冷却与触发补查。对话结束(final)优先级高：在途期间到达则登记补查。
  let changeSeq = 0
  const pendingFinal = new Set() // 仓库路径 -> final 在途期间到达，需补查

  // 进入工作区：有在途查询则复用，没有则发起一轮；失败后 30 秒冷却避免反复重试。
  function refreshOnOpen(cwd) {
    const key = resolve(cwd).toLowerCase()
    const until = changeBackoff.get(key) ?? 0
    if (now() < until) return
    const pending = refreshChanges(cwd)
    pending.then(ok => { if (!ok) changeBackoff.set(key, now() + CHANGE_BACKOFF_MS) }).catch(() => {
      changeBackoff.set(key, now() + CHANGE_BACKOFF_MS)
    })
  }

  async function refreshChanges(cwd, { final = false } = {}) {
    const cwdKey = resolve(cwd).toLowerCase()
    const local = await read(cwd)
    const repos = local.repositories
    if (repos.length === 0) return true
    // 双重去重：任一目标仓库已有在途查询 → 复用它；final 到达则登记补查。
    const inflight = repos.map(repo => changeInflight.get(repo.path.toLowerCase())).find(Boolean)
    if (inflight) {
      if (final) for (const repo of repos) pendingFinal.add(repo.path.toLowerCase())
      return inflight
    }
    const seq = ++changeSeq
    for (const repo of repos) changeInflight.set(repo.path.toLowerCase(), null) // 占位，稍后覆盖为 promise
    const pending = (async () => {
      const results = await Promise.all(repos.map(async repo => {
        const repoKey = repo.path.toLowerCase()
        try {
          const counts = await readChanges(repo.path)
          return { key: repoKey, value: { ...counts, at: now(), seq } }
        } catch {
          return null
        }
      }))
      for (const entry of results) {
        if (!entry) continue
        const prev = changeCache.get(entry.key)
        // 较早发起的查询后完成时，不覆盖较新查询已写入的结果。
        if (prev && prev.seq > entry.value.seq) continue
        changeCache.set(entry.key, entry.value)
      }
      if (changeCache.size > 200) changeCache.delete(changeCache.keys().next().value)
      const allFailed = results.length > 0 && results.every(entry => entry === null)
      if (!allFailed) changeBackoff.delete(cwdKey)
      return !allFailed
    })().catch(() => false)
    for (const repo of repos) changeInflight.set(repo.path.toLowerCase(), pending)
    pending.finally(() => {
      for (const repo of repos) {
        if (changeInflight.get(repo.path.toLowerCase()) === pending) changeInflight.delete(repo.path.toLowerCase())
      }
      // final 在途期间到达过的仓库，补查一次以保证最终值反映对话结束状态。
      const needFinal = repos.some(repo => pendingFinal.delete(repo.path.toLowerCase()))
      if (needFinal) refreshChanges(cwd, { final: false }).catch(() => {})
    }).catch(() => {})
    return pending
  }

  async function execute(cwd, args, env = {}, timeoutMs = 30_000, externalSignal) {
    if (disposed) throw failure('disposed', 'Upstream service disposed')
    const controller = new AbortController()
    controllers.add(controller)
    const abort = () => controller.abort()
    externalSignal?.addEventListener('abort', abort, { once: true })
    if (externalSignal?.aborted) controller.abort()
    let timer
    let listener
    try {
      return await Promise.race([
        Promise.resolve().then(() => query(cwd, args, { env: safeEnvironment(env), signal: controller.signal, timeoutMs })).then((output) => {
          if (typeof output !== 'string') throw failure('invalid-output', 'Git runner must return stdout text')
          if (Buffer.byteLength(output, 'utf8') > MAX_BYTES) throw failure('output-limit', 'Git output exceeded 64 KiB')
          return output
        }),
        new Promise((_, reject) => {
          listener = () => reject(failure('disposed', 'Git operation cancelled'))
          controller.signal.addEventListener('abort', listener, { once: true })
          timer = setTimeout(() => { reject(failure('timeout', 'Git operation timed out')); controller.abort() }, timeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
      controller.signal.removeEventListener('abort', listener)
      externalSignal?.removeEventListener('abort', abort)
      controllers.delete(controller)
      if (controller.signal.aborted) await processClosures.get(controller.signal)
    }
  }

  function record(repo, stage, error) {
    if (errorCode(error) === 'disposed') return
    const item = { time: now(), project: redact(repo.name), stage, code: errorCode(error), message: redact(error.message), count: 1 }
    const previous = errors.find((entry) => entry.project === item.project && entry.stage === stage && entry.code === item.code && entry.message === item.message)
    if (previous) {
      item.count = previous.count + 1
      errors.splice(errors.indexOf(previous), 1)
    }
    errors.push(item)
    if (errors.length > 5) errors.shift()
  }

  async function optional(repo, args) {
    try { return (await execute(repo.path, args, {}, 2000)).trim() } catch (error) {
      if (error.code === 'git-error' || (typeof error.code === 'number' && error.code > 0)) return ''
      throw error
    }
  }

  async function metadata(repo, projectPathKey) {
    if (repo.detached) return null
    const remote = await optional(repo, ['config', '--get', `branch.${repo.branch}.remote`])
    const merge = await optional(repo, ['config', '--get', `branch.${repo.branch}.merge`])
    if (!remote || !merge) return null
    if (!merge.startsWith('refs/heads/') || /[\x00-\x20~^:?*\[\\]/.test(merge) || merge.includes('..') || merge.includes('@{') || merge.endsWith('/') || merge.endsWith('.lock')) {
      throw failure('unsafe-ref', 'Upstream merge target is not a safe branch reference')
    }
    try { await execute(repo.path, ['check-ref-format', merge], {}, 2000) } catch {
      throw failure('unsafe-ref', 'Upstream merge target is not a valid branch reference')
    }
    if (remote === '.' || remote.startsWith('-')) throw failure('unsupported-protocol', 'Local or option-like remotes are not supported')
    const raw = await optional(repo, ['config', '--get-all', `remote.${remote}.url`])
    if (!raw || raw.split('\n').length !== 1) throw failure('unsafe-url', 'Remote must have exactly one fetch URL')
    const original = parseRemote(raw)
    const remoteURL = (await execute(repo.path, ['remote', 'get-url', remote], {}, 2000)).trim()
    const parsed = parseRemote(remoteURL)
    if (original.protocol !== parsed.protocol) throw failure('url-rewrite', 'Remote URL rewrite changes transport protocol')
    // A fetch by effective URL would otherwise apply insteadOf a second time.
    // Reject chained rewriting rather than letting it select another transport
    // or host after credential resolution.
    const rewrites = await optional(repo, ['config', '--get-regexp', '^url\\..*\\.insteadof$'])
    let longest = -1
    let rewritten = remoteURL
    for (const line of rewrites.split('\n')) {
      const rule = line.match(/^url\.(.*)\.insteadof\s+(.*)$/i)
      if (rule && rule[2] && remoteURL.startsWith(rule[2]) && rule[2].length > longest) {
        longest = rule[2].length
        rewritten = rule[1] + remoteURL.slice(rule[2].length)
      }
    }
    if (rewritten !== remoteURL) throw failure('url-rewrite', 'Remote URL would be rewritten again during fetch')
    const common = canonical(resolve(repo.path, (await execute(repo.path, ['rev-parse', '--git-common-dir'], {}, 2000)).trim()))
    const scope = typeof projectPathKey === 'string' ? projectPathKey : canonical(repo.path)
    const targetId = digest(JSON.stringify([common, scope, raw, remoteURL, remote, repo.branch, merge]))
    const key = digest(JSON.stringify([common, scope, remoteURL, remote, repo.branch, merge]))
    // 增强版只写自己的引用空间，不覆盖旧版引用，也不自动删除旧数据。
    return { ...parsed, remoteURL, raw, common, remote, merge, targetId, key, ref: `refs/dsh-git-statusline-plus/${key}` }
  }

  function stateFor(meta) {
    let state = targets.get(meta.key)
    if (!state) {
      if (targets.size >= 200) {
        const oldest = [...targets].find(([, entry]) => !entry.refreshing)
        if (oldest) targets.delete(oldest[0])
        else throw failure('resource-limit', 'Too many upstream targets are active')
      }
      state = { lastSuccess: null, nextAttempt: null, lastAttempt: null, failures: 0, code: null, mode: 'system', sha: null, refreshing: false }
      targets.set(meta.key, state)
    }
    return state
  }

  async function refresh(repo, meta, state, projectPathKey, signal) {
    try {
      // Re-read before networking: approval is bound to the exact current target.
      const current = await metadata(repo, projectPathKey)
      if (!current || current.targetId !== meta.targetId) throw failure('target-changed', 'Upstream target changed before fetch')
      const approved = permissions.has(meta.targetId)
      if (meta.protocol === 'http' && !approved) throw failure('unsafe-http', 'HTTP remote requires explicit approval')
      let credentials = { env: {}, mode: 'system', args: [] }
      if (resolveEnvironment) credentials = await credentialPhase(() => resolveEnvironment({ projectPathKey, repoPath: repo.path, remoteURL: meta.remoteURL, protocol: meta.protocol, httpApproved: approved, signal }), signal)
      if (signal.aborted) throw failure('disposed', 'Git operation cancelled')
      const branch = await optional(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      const latest = await metadata(repo, projectPathKey)
      if (branch !== repo.branch || !latest || latest.targetId !== meta.targetId) throw failure('target-changed', 'Upstream target changed during credential resolution')
      if (meta.protocol === 'http' && !permissions.has(meta.targetId)) throw failure('unsafe-http', 'HTTP permission was revoked before fetch')
      state.mode = credentials?.mode || 'system'
      const env = safeEnvironment(credentials?.env)
      if (meta.protocol === 'ssh') {
        const configured = env.GIT_SSH_COMMAND || await optional(repo, ['config', '--get', 'core.sshCommand'])
          || (env.GIT_SSH ? JSON.stringify(env.GIT_SSH) : 'ssh')
        const match = configured.match(/^("[^"\r\n]+"|'[^'\r\n]+'|[^\s]+)([^\r\n]*)$/)
        const executable = match?.[1].replace(/^['"]|['"]$/g, '')
        if (!executable || !/(?:^|[\\/])ssh(?:\.exe)?$/i.test(executable)) {
          throw failure('ssh-config', 'Configured SSH wrapper is not supported; use OpenSSH with system configuration')
        }
        // OpenSSH 优先采用第一项值；保留用户密钥/代理参数，同时禁止交互和自动信任。
        env.GIT_SSH_COMMAND = `${match[1]} -oBatchMode=yes -oStrictHostKeyChecking=yes -oConnectTimeout=15 -oLogLevel=ERROR${match[2]}`
        env.GIT_SSH_VARIANT = 'ssh'
      }
      env.GIT_NO_LAZY_FETCH = '1'
      const http = meta.protocol === 'http' || meta.protocol === 'https'
      const tls = http ? ['-c', `http.${meta.remoteURL}.sslVerify=true`, '-c', `http.${meta.remoteURL}.followRedirects=false`, '-c', `credential.${meta.remoteURL}.trace=false`, '-c', `credential.${meta.remoteURL}.debug=false`] : []
      const protocolArgs = ['-c', 'protocol.allow=never', ...['http', 'https', 'ssh', 'file', 'ext'].flatMap((protocol) => ['-c', `protocol.${protocol}.allow=${protocol === meta.protocol ? 'always' : 'never'}`]), '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true', ...tls, '-c', 'credential.interactive=never', '-c', 'credential.trace=false', '-c', 'credential.debug=false', '-c', 'trace2.eventTarget=', '-c', 'trace2.perfTarget=', '-c', 'trace2.normalTarget=', '-c', 'core.askPass=', '-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0']
      await execute(repo.path, [...(credentials?.args || []), ...protocolArgs, 'fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--no-auto-maintenance', meta.remoteURL, `+${meta.merge}:${meta.ref}`], env, 30_000, signal)
      const sha = (await execute(repo.path, ['rev-parse', '--verify', meta.ref], {}, 2000, signal)).trim()
      if (!/^[a-f0-9]{40,64}$/i.test(sha)) throw failure('invalid-ref', 'Fetch did not produce a valid target object')
      state.sha = sha
      state.lastSuccess = now()
      state.failures = 0
      state.code = null
      state.nextAttempt = now() + Math.round(INTERVAL * (0.9 + Math.max(0, Math.min(1, random())) * 0.2))
    } catch (error) {
      if (errorCode(error) !== 'disposed') {
        state.code = errorCode(error)
        state.failures += 1
        const delay = ['auth', 'tls', 'ssh-trust', 'unsafe-http'].includes(state.code) ? 1_800_000 : Math.min(1_800_000, INTERVAL * 2 ** (state.failures - 1))
        state.nextAttempt = now() + delay
        record(repo, 'fetch', error)
      }
    } finally { state.refreshing = false }
  }

  function schedule(repo, meta, state, projectPathKey) {
    const jobKey = `${serviceId}:${meta.key}`
    if (jobs.has(jobKey)) return
    const controller = new AbortController()
    const job = { key: jobKey, targetKey: meta.key, controller, promise: null, run: async () => {
      ownedJobs.add(job)
      try { await refresh(repo, meta, state, projectPathKey, controller.signal) } finally { ownedJobs.delete(job) }
    } }
    state.refreshing = true
    state.lastAttempt = now()
    jobs.set(jobKey, job)
    ownedJobs.add(job)
    queue.push(job)
    // Return status without awaiting either credential resolution or the network.
    queueMicrotask(drain)
  }

  async function status(cwd, { projectPathKey, auto = true, force = false } = {}) {
    let local
    try { local = await read(cwd) } catch (error) {
      record({ name: 'workspace' }, 'discovery', error)
      return { repositories: [], truncated: false, unavailable: true, errors: [...errors].reverse().map(item => ({ ...item })) }
    }
    const repositories = []
    for (const repo of local.repositories) {
      const cachedChange = changeCache.get(repo.path.toLowerCase())
      const result = {
        ...repo,
        // 改动数据只在事件刷新后填充；未刷新时不提供 insertions/deletions，Client 不显示 (+x,-y)/✓。
        insertions: cachedChange ? cachedChange.insertions : null,
        deletions: cachedChange ? cachedChange.deletions : null,
        changesAt: cachedChange ? cachedChange.at : null,
        countsSource: repo.ahead === null || repo.behind === null ? 'unknown' : 'local', refresh: {
        state: 'unconfigured', lastSuccess: null, nextAttempt: null, code: null, credentialMode: 'system', protocol: null, targetId: null, remoteLabel: null, httpAllowed: false,
      } }
      try {
        const shallow = (await execute(repo.path, ['rev-parse', '--is-shallow-repository'], {}, 2000)).trim() === 'true'
        if (shallow) { result.ahead = null; result.behind = null; result.countsSource = 'unknown' }
        const meta = await metadata(repo, projectPathKey)
        if (meta) {
          const state = stateFor(meta)
          const allowed = permissions.has(meta.targetId)
          const blocked = meta.protocol === 'http' && !allowed
          if (state.sha) {
            if (shallow) {
              result.ahead = null; result.behind = null; result.countsSource = 'unknown'
            } else {
              const counts = (await execute(repo.path, ['rev-list', '--left-right', '--count', `HEAD...${state.sha}`], {}, 2000)).trim().match(/^(\d+)\s+(\d+)$/)
              if (counts) { result.ahead = Number(counts[1]); result.behind = Number(counts[2]); result.countsSource = 'remote' }
            }
          }
          if ((auto || force) && !blocked && !state.refreshing && (force
            ? state.lastAttempt === null || now() - state.lastAttempt >= MIN_FORCE
            : state.nextAttempt === null || now() >= state.nextAttempt)) schedule(repo, meta, state, projectPathKey)
          result.refresh = { state: blocked ? 'error' : state.refreshing ? 'refreshing' : state.code ? 'error' : 'ready', lastSuccess: state.lastSuccess, nextAttempt: state.nextAttempt, code: blocked ? 'unsafe-http' : state.code, credentialMode: state.mode, protocol: meta.protocol, targetId: meta.targetId, remoteLabel: meta.label, httpAllowed: allowed }
        }
      } catch (error) {
        result.refresh.state = 'error'
        result.refresh.code = errorCode(error)
        record(repo, 'metadata', error)
      }
      repositories.push(result)
    }
    return { repositories, truncated: local.truncated, errors: [...errors].reverse().map((item) => ({ ...item })) }
  }

  async function setHttpPermission(cwd, targetId, allowed, { projectPathKey } = {}) {
    if (typeof targetId !== 'string' || typeof allowed !== 'boolean') throw failure('invalid-permission', 'Invalid HTTP permission request')
    const local = await read(cwd)
    for (const repo of local.repositories) {
      let meta
      try { meta = await metadata(repo, projectPathKey) } catch { continue }
      if (meta?.protocol === 'http' && meta.targetId === targetId) {
        if (allowed) {
          if (permissions.size >= 200 && !permissions.has(targetId)) throw failure('resource-limit', 'Too many HTTP permissions')
          permissions.add(targetId)
        } else {
          permissions.delete(targetId)
          jobs.get(`${serviceId}:${meta.key}`)?.controller.abort()
        }
        const state = stateFor(meta)
        if (state.code === 'unsafe-http') { state.code = null; state.nextAttempt = null }
        return true
      }
    }
    throw failure('target-changed', 'HTTP permission target is no longer current')
  }

  async function dispose() {
    disposed = true
    const pending = []
    for (const controller of controllers) {
      controller.abort()
      const closure = processClosures.get(controller.signal)
      if (closure) pending.push(closure)
    }
    for (const job of ownedJobs) {
      job.controller.abort()
      const index = queue.indexOf(job)
      if (index !== -1) {
        queue.splice(index, 1)
        jobs.delete(job.key)
        const state = targets.get(job.targetKey)
        if (state) state.refreshing = false
      }
      if (job.promise) pending.push(job.promise)
    }
    await Promise.allSettled(pending)
    ownedJobs.clear()
    permissions.clear()
    targets.clear()
    changeCache.clear()
    changeBackoff.clear()
    errors.length = 0
  }

  return { status, refreshChanges, refreshOnOpen, setHttpPermission, clearErrors() { errors.length = 0 }, dispose }
}
