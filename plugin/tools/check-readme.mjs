#!/usr/bin/env node
/**
 * README 漂移检查。
 *
 * 仓库根 README.md 与包内 plugin/README.md 是同一份内容的两处副本：
 * 前者出现在 GitHub 仓库首页，后者随 npm 包分发（在 files 白名单里）。
 * 两份一旦不同步，装插件的人看到的就是另一套说法——2026-12-17 曾发生过：
 * 包内那份写着「补丁落在 ~/.dsh/patchkit/patches/」，而实际实现是包内
 * patches/ 优先，用户按文档放补丁完全没反应，且没有任何报错。
 *
 * 用法：
 *   node tools/check-readme.mjs          # 不一致时退出码 1
 *   node tools/check-readme.mjs --quiet  # 只在不一致时输出
 */

import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pluginDir = join(here, '..')
const repoRoot = join(pluginDir, '..')

const pairs = [
  { label: 'patchkit', repo: join(repoRoot, 'README.md'), pack: join(pluginDir, 'README.md') },
]

const quiet = process.argv.includes('--quiet')
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')

let failed = 0
for (const { label, repo, pack } of pairs) {
  for (const [what, path] of [['仓库根', repo], ['包内', pack]]) {
    if (!existsSync(path)) {
      console.error(`✗ ${label}：${what} README 缺失 ${path}`)
      failed++
    }
  }
  if (failed) continue

  const a = sha256(repo)
  const b = sha256(pack)
  const same = a === b
  if (!same) failed++

  if (!quiet || !same) {
    const mark = same ? '✓' : '✗'
    const state = same ? '一致' : '不一致'
    console.log(`${mark} ${label}：两份 README ${state}`)
    console.log(`    仓库根  ${a.slice(0, 16)}  ${readFileSync(repo, 'utf8').length} 字符`)
    console.log(`    包内    ${b.slice(0, 16)}  ${readFileSync(pack, 'utf8').length} 字符`)
  }
}

if (failed) {
  console.error('')
  console.error('两份 README 必须一字不差。改完其中一份后同步另一份：')
  console.error('  cp README.md plugin/README.md      # 以仓库根为准')
  console.error('  cp plugin/README.md README.md      # 或以包内为准')
  process.exit(1)
}

if (!quiet) console.log('\n全部一致。')
