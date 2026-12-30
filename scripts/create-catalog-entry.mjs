// 生成投稿单文件；默认使用真实仓库地址，改名完成后再显式传入新名称。
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const current = new URL(manifest.repository.url.replace(/^git\+/, '').replace(/\.git$/, ''))
assert.equal(current.hostname, 'github.com')
const name = process.argv[2] ?? current.pathname.slice(1)
assert.match(name, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
const content = [
  `url: https://github.com/${name}`,
  `name: ${name}`,
  'category: git',
  'description:',
  '  en: Multi-repository Git statusline with repository rotation, event-driven tracked-change counts and low-frequency upstream refresh.',
  '  zh: 支持多仓库轮换、事件驱动的已跟踪改动统计与低频上游刷新的 Git 状态栏增强版。',
  `icon: https://raw.githubusercontent.com/${name}/main/assets/icon-180.png`,
  '',
].join('\n')
const directory = join(root, 'docs/community')
await mkdir(directory, { recursive: true })
const output = join(directory, `${name.replace('/', '__')}.yml`)
await writeFile(output, content)
console.log(output)
console.log('投稿前须确认仓库 main 已含新代码/图标并添加 dsh-plugin topic；此脚本不执行网络提交。')
