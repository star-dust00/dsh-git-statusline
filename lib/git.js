import { spawn } from 'node:child_process'
import { lstat, readdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'

const MAX_OUTPUT_BYTES = 64 * 1024
const MAX_DEPTH = 3
const MAX_DIRECTORIES = 200
const MAX_REPOSITORIES = 20
const MAX_CACHE_ENTRIES = 50
const IGNORED_DIRECTORIES = new Set(['node_modules', 'dist', 'build', 'target', 'vendor'])

export class GitQueryError extends Error {
  constructor(message, code = 'git-error') {
    super(message)
    this.name = 'GitQueryError'
    this.code = code
  }
}

// 只运行元数据查询，限制总输出、执行时间，并禁止 Git 可选写锁。
function runGit(cwd, args, timeoutMs = 2000) {
  return new Promise((resolveResult, reject) => {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key]
    const child = spawn('git', ['-C', cwd, '--no-pager', '-c', 'color.ui=false', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    })
    let stdout = ''
    let stderr = ''
    let outputBytes = 0
    let settled = false
    const finish = (callback) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      callback()
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(() => reject(new GitQueryError(`git timed out after ${timeoutMs}ms`, 'timeout')))
    }, timeoutMs)
    const collect = (chunk, isError) => {
      outputBytes += chunk.length
      if (outputBytes > MAX_OUTPUT_BYTES) {
        child.kill('SIGKILL')
        finish(() => reject(new GitQueryError('git output exceeded 64 KiB', 'output-limit')))
        return
      }
      if (isError) stderr += chunk.toString('utf8')
      else stdout += chunk.toString('utf8')
    }
    child.stdout.on('data', (chunk) => collect(chunk, false))
    child.stderr.on('data', (chunk) => collect(chunk, true))
    child.on('error', (error) => finish(() => reject(new GitQueryError(`cannot run git: ${error.message}`, 'unavailable'))))
    child.on('close', (code) => finish(() => {
      if (code === 0) resolveResult(stdout)
      else reject(new GitQueryError(stderr.trim() || `git exited with ${String(code)}`))
    }))
  })
}

function isCandidate(name) {
  return !name.startsWith('.') && !IGNORED_DIRECTORIES.has(name.toLowerCase())
}

function samePath(left, right) {
  // Git 可能返回与调用者不同的盘符或目录大小写；Windows 默认路径不区分大小写。
  return process.platform === 'win32' ? resolve(left).toLowerCase() === resolve(right).toLowerCase() : resolve(left) === resolve(right)
}

function isCommandFailure(error) {
  // 正常非零退出可能表示非仓库、detached 或无上游；系统错误必须向调用者报告。
  return error instanceof GitQueryError ? error.code === 'git-error' : typeof error?.code === 'number' && error.code > 0
}

// 工厂隔离缓存与时钟，测试无需改动全局状态。
export function createProjectBranchesReader({ runGit: query = runGit, now = Date.now, discoveryTtlMs = 2000 } = {}) {
  const discoveryCache = new Map()
  const inflight = new Map()

  async function repositoryRoot(path) {
    try {
      const output = (await query(path, ['rev-parse', '--show-toplevel'])).trim()
      return output ? resolve(output) : null
    } catch (error) {
      if (!isCommandFailure(error)) throw error
      return null
    }
  }

  async function discover(cwd) {
    const cached = discoveryCache.get(cwd)
    if (cached && now() - cached.createdAt < discoveryTtlMs) return cached.value

    const owner = await repositoryRoot(cwd)
    if (owner) return remember(cwd, { paths: [owner], truncated: false })

    const paths = []
    const queue = [{ path: cwd, depth: 0 }]
    let scanned = 0
    let truncated = false
    while (queue.length && scanned < MAX_DIRECTORIES) {
      const { path, depth } = queue.shift()
      scanned += 1
      let stat
      try { stat = await lstat(path) } catch { continue }
      // Windows junction 与普通符号链接均不跟随。
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue
      if (depth > 0) {
        let marker
        try { marker = await lstat(join(path, '.git')) } catch {}
        if (marker && !marker.isSymbolicLink() && (marker.isDirectory() || marker.isFile())) {
          const root = await repositoryRoot(path)
          if (root && samePath(root, path)) {
            paths.push(root)
            if (paths.length === MAX_REPOSITORIES) {
              truncated ||= queue.length > 0
              break
            }
            // 仓库内部不继续发现，避免把子模块和嵌套仓库混入项目列表。
            continue
          }
        }
      }
      let entries
      try { entries = await readdir(path, { withFileTypes: true }) } catch { continue }
      entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))
      for (const entry of entries) {
        if (!isCandidate(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) continue
        if (depth === MAX_DEPTH || scanned + queue.length >= MAX_DIRECTORIES) {
          truncated = true
          continue
        }
        queue.push({ path: join(path, entry.name), depth: depth + 1 })
      }
    }
    if (queue.length) truncated = true
    return remember(cwd, { paths, truncated })
  }

  function remember(cwd, value) {
    discoveryCache.delete(cwd)
    discoveryCache.set(cwd, { value, createdAt: now() })
    if (discoveryCache.size > MAX_CACHE_ENTRIES) discoveryCache.delete(discoveryCache.keys().next().value)
    return value
  }

  async function readBranch(path) {
    let branch
    try { branch = (await query(path, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim() } catch (error) {
      if (!isCommandFailure(error)) throw error
    }
    if (branch) {
      const repository = { name: basename(path), path, branch, upstream: null, ahead: null, behind: null }
      try {
        const upstream = (await query(path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])).trim()
        if (upstream) {
          repository.upstream = upstream
          // HEAD 在左侧：第一列领先，第二列落后；只比较本地已有引用，不联网。
          const counts = (await query(path, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])).trim().match(/^(\d+)\s+(\d+)$/)
          if (counts) {
            repository.ahead = Number(counts[1])
            repository.behind = Number(counts[2])
          }
        }
      } catch (error) {
        if (!isCommandFailure(error)) throw error
      }
      return repository
    }
    try {
      const shortHead = (await query(path, ['rev-parse', '--short', 'HEAD'])).trim()
      if (shortHead) return { name: basename(path), path, branch: shortHead, detached: true, upstream: null, ahead: null, behind: null }
    } catch (error) {
      if (!isCommandFailure(error)) throw error
    }
    return null
  }

  return function getProjectBranches(cwd) {
    if (typeof cwd !== 'string' || !cwd.trim()) return Promise.resolve({ repositories: [], truncated: false })
    const key = resolve(cwd)
    if (inflight.has(key)) return inflight.get(key)
    const pending = (async () => {
      const discovery = await discover(key)
      const repositories = []
      // 每批最多四个进程；分支不跨请求缓存，切换分支后立即重新读取。
      for (let index = 0; index < discovery.paths.length; index += 4) {
        const batch = await Promise.all(discovery.paths.slice(index, index + 4).map(readBranch))
        repositories.push(...batch.filter(Boolean))
      }
      return { repositories, truncated: discovery.truncated }
    })()
    inflight.set(key, pending)
    pending.finally(() => { if (inflight.get(key) === pending) inflight.delete(key) }).catch(() => {})
    return pending
  }
}

export const getProjectBranches = createProjectBranchesReader()

// numstat 每行格式为「新增\t删除\t路径」，二进制为「-\t-\t路径」。
// 只累加纯数字列，二进制文件按 0 行计；解析失败的分行跳过，不影响其他文件。
export function parseNumstat(text) {
  let insertions = 0
  let deletions = 0
  for (const line of String(text ?? '').split('\n')) {
    if (!line) continue
    const columns = line.split('\t')
    if (columns.length < 2) continue
    const added = /^\d+$/.test(columns[0].trim()) ? Number(columns[0].trim()) : 0
    const removed = /^\d+$/.test(columns[1].trim()) ? Number(columns[1].trim()) : 0
    insertions += added
    deletions += removed
  }
  return { insertions, deletions }
}

// 已跟踪文件的改动统计，独立于分支发现：只查 numstat，不跑 status、不扫未跟踪文件。
// 调用方仅在会话开始/结束时触发，轮询不调用。查询失败由调用方决定如何处理（不写缓存）。
export function createChangeReader({ runGit: query = runGit } = {}) {
  return async function readChanges(path) {
    const [unstaged, staged] = await Promise.all([
      query(path, ['diff', '--numstat', '--no-ext-diff']),
      query(path, ['diff', '--cached', '--numstat', '--no-ext-diff']),
    ])
    const worktree = parseNumstat(unstaged)
    const index = parseNumstat(staged)
    return { insertions: worktree.insertions + index.insertions, deletions: worktree.deletions + index.deletions }
  }
}
