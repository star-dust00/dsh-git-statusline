import { readFile, access } from 'node:fs/promises'
import { isAbsolute, win32, join, resolve } from 'node:path'
import { homedir } from 'node:os'

const FORGE_KEYS = ['DSH_GIT_FORGE_PROJECT', 'DSH_GIT_FORGE_HELPER', 'DSH_GIT_FORGE_GITCONFIG']
const configError = () => Object.assign(new Error('Cannot safely restore the system Git credential configuration'), { code: 'credential-config' })
const fail = (code, message) => Object.assign(new Error(message), { code })

function cancel(signal) {
  if (signal?.aborted) throw fail('disposed', 'Git operation cancelled')
}

function cleanEnvironment(base) {
  const env = { ...base }
  for (const key of Object.keys(env)) {
    if (/^(GIT_TRACE|GIT_CURL_VERBOSE$|GCM_TRACE|GCM_DEBUG|DSH_HELPER_DEBUG$|DSH_GIT_FORGE_HELPER_DEBUG$)/i.test(key)
      || /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/i.test(key)) delete env[key]
  }
  return Object.assign(env, {
    GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GCM_GUI_PROMPT: '0',
    GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_OPTIONAL_LOCKS: '0',
  })
}

function validateRemote(remoteURL, protocol) {
  if (typeof remoteURL !== 'string' || /[\x00-\x20\x7f?#]/.test(remoteURL)) throw fail('unsafe-url', 'Unsafe remote URL')
  if (['https', 'http'].includes(protocol) || remoteURL.includes('://')) {
    let url
    try { url = new URL(remoteURL) } catch { throw fail('unsafe-url', 'Invalid remote URL') }
    if (url.protocol !== `${protocol}:` || !url.hostname || url['pass' + 'word'] || (protocol !== 'ssh' && url.username)) {
      throw fail('unsafe-url', 'Remote URL transport or user information is not permitted')
    }
    if (protocol === 'ssh' && url.username && !/^[a-zA-Z0-9_.-]+$/.test(url.username)) throw fail('unsafe-url', 'Unsafe SSH user information')
  } else if (protocol !== 'ssh' || !/^(?:[a-zA-Z0-9_.-]+@)?[a-zA-Z0-9.-]+:[^:]+$/.test(remoteURL)) {
    throw fail('unsupported-protocol', 'Unsupported remote transport')
  }
  if (!['http', 'https', 'ssh'].includes(protocol)) throw fail('unsupported-protocol', 'Unsupported remote transport')
}

// Only the generated wrapper is read. Original user configuration is left for
// Git itself to consume; its helpers, proxy settings and CA paths stay private.
function originalGlobal(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > 64 * 1024) throw configError()
  let section = ''
  const paths = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || /^[#;]/.test(line)) continue
    const header = line.match(/^\[([^\]]+)\]\s*(?:[#;].*)?$/)
    if (header) { section = header[1].toLowerCase(); continue }
    if (section !== 'include') continue
    const entry = line.match(/^path\s*=\s*(.*)$/i)
    if (!entry) throw configError()
    let path = entry[1].trim()
    if (path.startsWith('"')) {
      // Git config escapes differ from JSON (notably \b); decode the only
      // supported escapes explicitly and reject ambiguous/malformed quoting.
      const quoted = path.match(/^"((?:[^"\\]|\\[\\"ntb])*)"\s*(?:[#;].*)?$/)
      if (!quoted) throw configError()
      path = quoted[1].replace(/\\([\\"ntb])/g, (_, ch) => ({ n: '\n', t: '\t', b: '\b' }[ch] ?? ch))
    } else {
      path = path.replace(/\s*[#;].*$/, '').trim()
    }
    if (!path || /[\x00-\x1f\x7f]/.test(path) || !(isAbsolute(path) || win32.isAbsolute(path))) throw configError()
    paths.push(path)
  }
  if (!paths.length) throw configError()
  return paths
}

function pathKey(path) {
  return process.platform === 'win32' || /^[a-z]:[/\\]|^\\\\/i.test(path)
    ? win32.normalize(path).toLowerCase() : resolve(path)
}

/**
 * getHints(projectPathKey) is an optional trusted Host adapter to shellEnv.collect.
 * It must not return user input or credential values. No GitForge hard dependency,
 * credential fill, secret store access, disk writes or global configuration edits.
 */
export function createGitEnvironmentResolver(ctx, {
  baseEnv = process.env,
  readConfig = (path) => readFile(path, 'utf8'),
  exists = async (path) => { try { await access(path); return true } catch { return false } },
  getHints,
} = {}) {
  return async function resolveEnvironment({ projectPathKey, repoPath, remoteURL, protocol, httpApproved = false, signal }) {
    cancel(signal)
    validateRemote(remoteURL, protocol)
    if (protocol === 'http' && !httpApproved) throw fail('unsafe-http', 'HTTP remote requires explicit approval')
    const env = cleanEnvironment(baseEnv)
    let hints
    try { hints = getHints ? await getHints(projectPathKey) : undefined } catch {
      throw configError()
    }
    cancel(signal)
    // Only registered metadata keys are accepted from the trusted adapter.
    for (const key of FORGE_KEYS) if (hints && Object.hasOwn(hints, key)) {
      if (typeof hints[key] !== 'string') throw configError()
      env[key] = hints[key]
    }
    if (/^(deny|denied|false|0)$/i.test(hints?.DSH_GIT_FORGE_ALLOWED ?? baseEnv.DSH_GIT_FORGE_ALLOWED ?? '')
      || hints?.allowed === false || hints?.denied === true) {
      throw fail('credential-policy', 'Git credential policy denied this target')
    }
    const args = ['-c', 'credential.interactive=false', '-c', 'credential.trace=false', '-c', 'credential.debug=false',
      '-c', 'core.askPass=', '-c', 'trace2.eventTarget=', '-c', 'trace2.perfTarget=', '-c', 'trace2.normalTarget=']
    const declared = env.DSH_GIT_FORGE_GITCONFIG
    const global = env.GIT_CONFIG_GLOBAL
    const wrapper = declared || (/[/\\](?:git-forge)[/\\]gitconfig$/i.test(global ?? '') ? global : undefined)
    const hasMetadata = Boolean(env.DSH_GIT_FORGE_HELPER || declared)
    if (hasMetadata && !wrapper) throw configError()
    if (hasMetadata && (typeof projectPathKey !== 'string' || !projectPathKey || /[\x00-\x1f\x7f]/.test(projectPathKey)
      || typeof env.DSH_GIT_FORGE_PROJECT !== 'string' || !env.DSH_GIT_FORGE_PROJECT
      || pathKey(env.DSH_GIT_FORGE_PROJECT) !== pathKey(projectPathKey))) {
      throw fail('credential-policy', 'Git credential metadata belongs to another project')
    }
    if (wrapper) {
      if (typeof wrapper !== 'string' || /[\x00-\x1f\x7f]/.test(wrapper)) throw configError()
      let available
      try { available = await exists(wrapper) } catch { throw configError() }
      cancel(signal)
      if (!available) throw configError()
      if (protocol === 'https' && hasMetadata) {
        env.GIT_CONFIG_GLOBAL = wrapper
        return { env, mode: 'git-forge', args }
      }
      // HTTP/SSH are never disguised as HTTPS for the Forge helper. A stale
      // wrapper without current trusted metadata also requires explicit restore.
      let originals
      try { originals = originalGlobal(await readConfig(wrapper)) } catch { throw configError() }
      cancel(signal)
      if (originals.length === 1) {
        const original = originals[0]
        let originalAvailable
        try { originalAvailable = await exists(original) } catch { throw configError() }
        if (!originalAvailable || pathKey(original) === pathKey(wrapper) || /[/\\]git-forge[/\\]gitconfig$/i.test(original)) throw configError()
        env.GIT_CONFIG_GLOBAL = original
      } else {
        const home = env.HOME || homedir()
        const defaults = [join(env.XDG_CONFIG_HOME || join(home, '.config'), 'git', 'config'), join(home, '.gitconfig')]
        if (originals.length !== 2 || originals.some((path, index) => pathKey(path) !== pathKey(defaults[index]))) throw configError()
        // Git natively reads both default global files, including absent files.
        // The caller must use this complete env instead of re-merging ambient
        // GIT_CONFIG_GLOBAL after this resolver returns.
        delete env.GIT_CONFIG_GLOBAL
      }
      for (const key of FORGE_KEYS) delete env[key]
    } else {
      for (const key of FORGE_KEYS) delete env[key]
    }
    if (protocol === 'http') args.push('-c', `credential.${remoteURL}.allowUnsafeRemotes=true`)
    cancel(signal)
    return { env, mode: 'system', args }
  }
}
