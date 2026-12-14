import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createGitEnvironmentResolver } from '../lib/git-env.js'

const wrapper = 'C:/Profile with spaces/.dsh/git-forge/gitconfig'
const original = 'C:/User with spaces/.gitconfig'
const project = 'E:/Workspace'
const https = { projectPathKey: project, repoPath: `${project}/repo`, remoteURL: 'https://example.test/team/repo.git', protocol: 'https' }
const http = { ...https, protocol: 'http', remoteURL: 'http://example.test/team/repo.git', httpApproved: true }
const ssh = { ...https, protocol: 'ssh', remoteURL: 'git@example.test:team/repo.git' }
const forgeEnv = { GIT_CONFIG_GLOBAL: wrapper, DSH_GIT_FORGE_HELPER: 'C:/trusted/helper.js', DSH_GIT_FORGE_PROJECT: project, DSH_GIT_FORGE_GITCONFIG: wrapper }
const generated = `[include]\n path = "${original}"\n[credential]\n helper =\n helper = !trusted-forge-helper\n`
function resolver(options = {}) {
  return createGitEnvironmentResolver(undefined, { baseEnv: {}, exists: async () => true, readConfig: async () => generated, ...options })
}

test('HTTPS binds exact project key and preserves generated global privately', async () => {
  const baseEnv = { ...forgeEnv, HTTPS_PROXY: 'http://proxy.test', SSL_CERT_FILE: 'trusted-ca.pem' }
  const result = await resolver({ baseEnv })(https)
  assert.equal(result.mode, 'git-forge')
  assert.equal(result.env.DSH_GIT_FORGE_PROJECT, project)
  assert.equal(result.env.GIT_CONFIG_GLOBAL, wrapper)
  assert.equal(result.env.HTTPS_PROXY, baseEnv.HTTPS_PROXY)
  assert.equal(result.env.SSL_CERT_FILE, baseEnv.SSL_CERT_FILE)
  assert.equal(baseEnv.DSH_GIT_FORGE_PROJECT, project)
})

test('trusted getHints receives project key, does not copy arbitrary secrets', async () => {
  const result = await resolver({ getHints: async (key) => {
    assert.equal(key, project)
    return { ...forgeEnv, ARBITRARY_SECRET: 'fake-not-a-secret' }
  } })(https)
  assert.equal(result.mode, 'git-forge')
  assert.equal(result.env.ARBITRARY_SECRET, undefined)
})

test('without Forge preserve original system configuration, proxy and SSH agent', async () => {
  const env = { GIT_CONFIG_GLOBAL: original, HTTPS_PROXY: 'http://proxy.test', SSH_AUTH_SOCK: 'agent-socket' }
  const result = await resolver({ baseEnv: env })(https)
  assert.equal(result.mode, 'system')
  assert.equal(result.env.GIT_CONFIG_GLOBAL, original)
  assert.equal(result.env.SSH_AUTH_SOCK, 'agent-socket')
  assert.equal(result.env.HTTPS_PROXY, env.HTTPS_PROXY)
  assert.ok(!result.args.some((arg) => arg.includes('credential.helper')))
})

test('HTTP requires exact caller approval even if Forge is available', async () => {
  let reads = 0
  await assert.rejects(resolver({ baseEnv: forgeEnv, readConfig: async () => { reads++; return generated } })({ ...http, httpApproved: false }), { code: 'unsafe-http' })
  assert.equal(reads, 0)
})

test('approved HTTP restores original config, URL-scopes GCM and never runs helper', async () => {
  const reads = []
  const result = await resolver({ baseEnv: forgeEnv, readConfig: async (path) => { reads.push(path); return generated } })(http)
  assert.deepEqual(reads, [wrapper])
  assert.equal(result.mode, 'system')
  assert.equal(result.env.GIT_CONFIG_GLOBAL, original)
  assert.equal(result.env.DSH_GIT_FORGE_HELPER, undefined)
  assert.equal(result.env.DSH_GIT_FORGE_PROJECT, undefined)
  assert.ok(result.args.includes(`credential.${http.remoteURL}.allowUnsafeRemotes=true`))
  assert.ok(!result.args.includes('credential.allowUnsafeRemotes=true'))
  assert.ok(result.args.includes('credential.interactive=false'))
})

test('SSH restores system helpers through original global and preserves agent', async () => {
  // Multiple user helpers remain in this unread file; only generated wrapper is read.
  const userConfig = '[credential]\n helper = manager\n helper = custom-helper\n'
  let reads = 0
  const result = await resolver({ baseEnv: { ...forgeEnv, SSH_AUTH_SOCK: 'agent-socket' }, readConfig: async (path) => {
    reads++
    assert.equal(path, wrapper)
    assert.ok(userConfig.includes('custom-helper'))
    return generated
  } })(ssh)
  assert.equal(reads, 1)
  assert.equal(result.mode, 'system')
  assert.equal(result.env.GIT_CONFIG_GLOBAL, original)
  assert.equal(result.env.SSH_AUTH_SOCK, 'agent-socket')
  assert.ok(!result.args.some((arg) => arg.includes('allowUnsafeRemotes')))
})

test('all trace channels are cleared and interactive prompts disabled', async () => {
  const result = await resolver({ baseEnv: { ...forgeEnv, GIT_TRACE: '1', GIT_TRACE2_EVENT: 'trace-file', GIT_CURL_VERBOSE: '1', GCM_TRACE: '1', GCM_TRACE_SECRETS: '1', DSH_HELPER_DEBUG: '1', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.trace', GIT_CONFIG_VALUE_0: 'true', GIT_CONFIG_PARAMETERS: 'unsafe', GIT_ASKPASS: 'ask' } })(https)
  for (const key of ['GIT_TRACE', 'GIT_TRACE2_EVENT', 'GIT_CURL_VERBOSE', 'GCM_TRACE', 'GCM_TRACE_SECRETS', 'DSH_HELPER_DEBUG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_PARAMETERS']) assert.equal(result.env[key], undefined)
  assert.equal(result.env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(result.env.GCM_GUI_PROMPT, '0')
  assert.equal(result.env.GCM_INTERACTIVE, 'never')
  assert.equal(result.env.GIT_ASKPASS, '')
})

test('stale generated config without metadata must restore or fail explicitly', async () => {
  const result = await resolver({ baseEnv: { GIT_CONFIG_GLOBAL: wrapper } })(https)
  assert.equal(result.mode, 'system')
  assert.equal(result.env.GIT_CONFIG_GLOBAL, original)
  await assert.rejects(resolver({ baseEnv: { GIT_CONFIG_GLOBAL: wrapper }, exists: async () => false })(https), { code: 'credential-config' })
})

test('unreliable restoration fails sanitized without disclosing paths or content', async () => {
  for (const contents of ['', '[include]\n path=relative\n', '[include]\n path="C:/one"\n path="C:/two"\n', '[include]\n path="C:/bad\\q"\n', '[include]\n path="C:/fake"\n']) {
    const resolve = resolver({ baseEnv: forgeEnv, readConfig: async () => contents, exists: async (path) => path === wrapper })
    await assert.rejects(resolve(ssh), (error) => {
      assert.equal(error.code, 'credential-config')
      assert.ok(!error.message.includes('C:/'))
      if (contents) assert.ok(!error.message.includes(contents))
      return true
    })
  }
  await assert.rejects(resolver({ baseEnv: forgeEnv, readConfig: async () => { throw new Error('fake private path') } })(http), { code: 'credential-config' })
})

test('explicit denied metadata cannot silently fallback even for approved HTTP', async () => {
  await assert.rejects(resolver({ getHints: async () => ({ ...forgeEnv, allowed: false }) })(http), { code: 'credential-policy' })
  await assert.rejects(resolver({ getHints: async () => ({ denied: true }) })(ssh), { code: 'credential-policy' })
})

test('URL credentials and protocol mismatches are rejected before config reads', async () => {
  for (const remoteURL of ['https://user@example.test/repo', 'https://user:fake@example.test/repo', 'https://example.test/repo?fake=value', 'http://example.test/repo']) {
    await assert.rejects(resolver()( { ...https, remoteURL }), { code: 'unsafe-url' })
  }
})

test('cancellation does not degrade to system fallback', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(resolver()({ ...https, signal: controller.signal }), { code: 'disposed' })
  const delayed = resolver({ getHints: async () => { controller.abort(); return forgeEnv } })
  await assert.rejects(delayed({ ...https, signal: controller.signal }), { code: 'disposed' })
})

test('quoted escaped Windows include path remains accurate', async () => {
  const result = await resolver({ baseEnv: forgeEnv, readConfig: async () => '[include]\n path = "C:\\\\User with spaces\\\\.gitconfig"\n' })(ssh)
  assert.equal(result.env.GIT_CONFIG_GLOBAL, 'C:\\User with spaces\\.gitconfig')
})

test('default pair restores native XDG and HOME globals even if files are absent', async () => {
  const home = 'C:/User with spaces'
  for (const xdg of [undefined, 'C:/XDG Config']) {
    const env = { ...forgeEnv, HOME: home }
    if (xdg) env.XDG_CONFIG_HOME = xdg
    const text = `[include]\n path="${xdg || `${home}/.config`}/git/config"\n[include]\n path="${home}/.gitconfig"\n[credential]\n helper=\n helper=!forge\n`
    const result = await resolver({ baseEnv: env, readConfig: async () => text, exists: async (path) => path === wrapper })(http)
    assert.equal(result.mode, 'system')
    assert.equal(result.env.GIT_CONFIG_GLOBAL, undefined)
    assert.equal(result.env.HOME, home)
    assert.equal(result.env.XDG_CONFIG_HOME, xdg)
    assert.equal(env.GIT_CONFIG_GLOBAL, wrapper)
  }
})

test('metadata project mismatch cannot cross workspace authorization', async () => {
  for (const target of [https, http, ssh]) {
    await assert.rejects(resolver({ baseEnv: { ...forgeEnv, DSH_GIT_FORGE_PROJECT: 'E:/Other Workspace' } })(target), { code: 'credential-policy' })
  }
  const result = await resolver({ baseEnv: { ...forgeEnv, DSH_GIT_FORGE_PROJECT: 'e:\\workspace' } })(https)
  assert.equal(result.mode, 'git-forge')
  assert.equal(result.env.DSH_GIT_FORGE_PROJECT, 'e:\\workspace')
})

test('asynchronous cancellation is checked after collecting trusted hints', async () => {
  const controller = new AbortController()
  const resolve = resolver({ getHints: async () => { controller.abort(); return forgeEnv } })
  await assert.rejects(resolve({ ...https, signal: controller.signal }), { code: 'disposed' })
})

test('real Git config query restores multiple fake user helpers without executing them', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-git-env-test-'))
  t.after(async () => {
    assert.ok(resolve(directory).startsWith(resolve(tmpdir())))
    assert.ok(directory.includes('dsh-git-env-test-'))
    await rm(directory, { recursive: true, force: true })
  })
  const user = join(directory, 'original with spaces.gitconfig')
  const generatedPath = join(directory, 'generated.gitconfig')
  await writeFile(user, '[credential]\n helper = fake-helper-one\n helper = fake-helper-two\n', 'utf8')
  await writeFile(generatedPath, `[include]\n path = ${JSON.stringify(user.replaceAll('\\', '/'))}\n[credential]\n helper =\n helper = !fake-forge-not-executed\n`, 'utf8')
  const env = { ...process.env, GIT_CONFIG_GLOBAL: generatedPath, GIT_CONFIG_NOSYSTEM: '1', DSH_GIT_FORGE_PROJECT: project, DSH_GIT_FORGE_GITCONFIG: generatedPath, DSH_GIT_FORGE_HELPER: 'fake-never-executed' }
  const restored = await createGitEnvironmentResolver(undefined, { baseEnv: env })(ssh)
  const helpers = execFileSync('git', ['config', '--global', '--get-all', 'credential.helper'], { env: restored.env, encoding: 'utf8', windowsHide: true })
  assert.deepEqual(helpers.trim().split(/\r?\n/), ['fake-helper-one', 'fake-helper-two'])
  assert.equal(restored.mode, 'system')
})
