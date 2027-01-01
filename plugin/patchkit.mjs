#!/usr/bin/env node
/**
 * dsh-patchkit — idempotent file patcher for installed DSH plugins.
 *
 * Why this exists: some DSH plugins ship a **prebuilt** browser bundle
 * (`client.js`) whose UI strings are hard-coded and whose locale registration is
 * compiled in, so there is no locale resource or config seam to override. The
 * only lever left is the installed file itself — which the next plugin update
 * overwrites. This kit keeps those edits in one place, re-applies them after an
 * update, and refuses to guess when upstream changed.
 *
 * A patch is pure data in `patches/*.json`. Adding one is dropping a file in
 * that directory: the scheduled task, the watcher and the DSH plugin all pick it
 * up without any other edit.
 *
 * Safety contract (kept from the scripts this replaced):
 *   - a pair whose English source is gone but whose replacement is present is
 *     `already`, nothing is written;
 *   - a pair whose source is gone and whose replacement is absent is `missing`:
 *     upstream changed, the file is left alone and a human decides;
 *   - a patched file must pass `node --check` before it is written.
 *
 * Usage:
 *   node patchkit.mjs                    # apply every patch (idempotent)
 *   node patchkit.mjs list               # patches and their install state
 *   node patchkit.mjs check              # report only, write nothing
 *   node patchkit.mjs status             # what is applied to which file
 *   node patchkit.mjs restore --all      # put every base backup back
 *   node patchkit.mjs restore --id <id>  # rebuild the file without one patch
 *   node patchkit.mjs watch              # keep re-applying (poll, 2s)
 *
 * Flags: --profile <dir> (default $DSH_PROFILE_DIR or ~/.dsh/profiles/desktop),
 *        --json (machine-readable output for the plugin shell).
 */

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const KIT_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * 用户数据目录。装进 node_modules 之后不能再把 patches/state 写在那儿——
 * 插件一更新就连目录一起覆盖，用户的补丁和备份全丢。
 * 开发形态（项目里自带 patches/）仍优先用本地目录，保持编辑习惯。
 */
const USER_DIR = process.env.DSH_PATCHKIT_DIR || join(homedir(), '.dsh', 'patchkit')

export const PATCH_DIR = existsSync(join(KIT_DIR, 'patches'))
  ? join(KIT_DIR, 'patches')
  : join(USER_DIR, 'patches')
const STATE_DIR = existsSync(join(KIT_DIR, 'state'))
  ? join(KIT_DIR, 'state')
  : join(USER_DIR, 'state')
const BACKUP_DIR = join(STATE_DIR, 'backup')
const STATE_FILE = join(STATE_DIR, 'applied.json')

/** The profile whose node_modules hold the patched plugins. */
export function profileDir(explicit) {
  if (explicit) return resolve(explicit)
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  return join(homedir(), '.dsh', 'profiles', 'desktop')
}

function sha(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** Does a profile-relative target exist? Used by the plugin shell's listing. */
export function existsIn(dir, relativeTarget) {
  return existsSync(resolve(join(dir, relativeTarget)))
}

/** Write one patch definition, so registering a patch is a data edit. */
export function writePatch(patch) {
  mkdirSync(PATCH_DIR, { recursive: true })
  const file = join(PATCH_DIR, patch.id + '.json')
  writeFileSync(file, JSON.stringify(patch, null, 2) + '\n', 'utf8')
  return file
}

/**
 * 从预编译的 client bundle 里挑出「像界面文案」的字符串。
 *
 * 保守优先：只认对象字面量里的 `"key": "value"`，且 value 要像人话
 * （含空格、首字母大写，或足够长）。跳过 URL、路径、CSS 值、函数体。
 * 目的是给人一份**待审草稿**，不是自动改文件。
 */
export function extractUiStrings(text, { limit = 200 } = {}) {
  const out = []
  const seen = new Set()
  const re = /["']([A-Za-z][A-Za-z0-9_.-]{1,60})["']\s*:\s*["']([^"'\\]{2,160})["']/g
  let m
  while ((m = re.exec(text)) !== null) {
    const key = m[1]
    const value = m[2]
    if (/^(https?:|\/|\.\/|\.\.\/|#[0-9a-f]{3,8}$|\d+(px|em|rem|%)?$)/i.test(value)) continue
    if (!/[A-Za-z]/.test(value)) continue
    if (/\b(function|return|=>|require|import)\b/.test(value)) continue
    // 无空格的值必须是「首字母大写 + 全小写」（如 "Delete"）；
    // 借此排除 POST、application/json、request_failed、camelCaseKey 这类代码标识符。
    if (!/\s/.test(value) && !/^[A-Z][a-z]{2,}$/.test(value)) continue
    const looksHuman = /\s/.test(value) || /^[A-Z][a-z]{2,}$/.test(value)
    if (!looksHuman) continue
    if (seen.has(value)) continue
    seen.add(value)
    out.push({ key, text: value })
    if (out.length >= limit) break
  }
  return out
}

/**
 * 写草稿补丁。草稿落在 `patches/drafts/`，`loadPatches()` 只读
 * `patches/*.json`，所以草稿**不会**被意外应用——必须由人审阅、
 * 改成正式补丁后再 `patch_register`。
 */
export function draftPatch({ id, label, target, entries, order = 900 }) {
  const dir = join(PATCH_DIR, 'drafts')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, id + '.json')
  const patch = {
    id,
    label,
    order,
    target,
    needsRestart: false,
    syntaxCheck: true,
    __draft: true,
    edits: entries.map((e, i) => ({ id: `e${i + 1}`, find: e.find, replace: e.replace })),
  }
  writeFileSync(file, JSON.stringify(patch, null, 2) + '\n', 'utf8')
  return file
}

/** One patch per file: id, label, order, target, edits, syntaxCheck. */
export function loadPatches() {  if (!existsSync(PATCH_DIR)) return []
  const patches = []
  for (const name of readdirSync(PATCH_DIR)) {
    if (!name.endsWith('.json')) continue
    let parsed
    try {
      parsed = JSON.parse(readFileSync(join(PATCH_DIR, name), 'utf8'))
    } catch (error) {
      patches.push({ id: name, label: name, __error: String(error && error.message || error) })
      continue
    }
    parsed.__file = name
    patches.push(parsed)
  }
  return patches.sort((a, b) => {
    const oa = typeof a.order === 'number' ? a.order : 100
    const ob = typeof b.order === 'number' ? b.order : 100
    return oa - ob || String(a.id).localeCompare(String(b.id))
  })
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return { files: {} }
  }
}

function saveState(state) {
  mkdirSync(STATE_DIR, { recursive: true })
  const ordered = { files: {} }
  for (const key of Object.keys(state.files).sort()) ordered.files[key] = state.files[key]
  writeFileSync(STATE_FILE, JSON.stringify(ordered, null, 2) + '\n')
}

function backupPathFor(target) {
  const digest = createHash('sha256').update(target.toLowerCase()).digest('hex').slice(0, 16)
  return join(BACKUP_DIR, digest + '.orig')
}

/**
 * Base backups are recorded **relative to the kit**, so moving the whole
 * directory keeps them reachable. Records written by an older build hold an
 * absolute path: resolve it when it still exists, otherwise fall back to the
 * same digest under the current backup dir (the file moved with the kit).
 */
function basePathOf(record, target) {
  const recorded = record && record.base
  if (recorded) {
    const candidate = isAbsolute(recorded) ? recorded : resolve(KIT_DIR, recorded)
    if (existsSync(candidate)) return candidate
  }
  const fallback = backupPathFor(target)
  return existsSync(fallback) ? fallback : null
}

function editLabel(edit, index) {
  if (edit.id) return edit.id
  const raw = String(edit.find ?? '')
  const flat = raw.replace(/\s+/g, ' ').trim()
  return flat.length > 48 ? `edit#${index + 1} ${flat.slice(0, 48)}…` : `edit#${index + 1} ${flat}`
}

/** Exact, ordered, all-occurrence replacement. Never a fuzzy match. */
function applyEdits(text, edits) {
  const applied = []
  const already = []
  const missing = []
  let out = text
  edits.forEach((edit, index) => {
    const label = editLabel(edit, index)
    const find = String(edit.find ?? '')
    const replace = String(edit.replace ?? '')
    if (find === '') {
      missing.push(label + ' (empty find)')
      return
    }
    const hasReplace = out.includes(replace)
    const hasFind = out.includes(find)
    if (!hasFind && hasReplace) {
      already.push(label)
      return
    }
    if (!hasFind) {
      missing.push(label)
      return
    }
    out = out.split(find).join(replace)
    applied.push(label)
  })
  return { out, applied, already, missing }
}

/** Refuse to write a file that no longer parses, as either CJS or ESM. */
function syntaxOk(text) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-patchkit-'))
  try {
    for (const ext of ['js', 'mjs']) {
      const probe = join(dir, `probe.${ext}`)
      writeFileSync(probe, text, 'utf8')
      const run = spawnSync(process.execPath, ['--check', probe], { encoding: 'utf8' })
      if (run.status === 0) return { ok: true }
    }
    const last = join(dir, 'probe.mjs')
    writeFileSync(last, text, 'utf8')
    const run = spawnSync(process.execPath, ['--check', last], { encoding: 'utf8' })
    return { ok: false, stderr: String(run.stderr || run.stdout || '').trim() }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Resolve every patch against one profile, without writing when `dry`. */
export function runPatches({ profile, dry = false } = {}) {
  const dir = profileDir(profile)
  const state = loadState()
  const results = []

  for (const patch of loadPatches()) {
    if (patch.__error) {
      results.push({ id: patch.id, status: 'invalid', error: patch.__error })
      continue
    }
    if (!patch.target) {
      results.push({ id: patch.id, label: patch.label, status: 'invalid', error: 'no target' })
      continue
    }
    const target = resolve(join(dir, patch.target))
    if (!existsSync(target)) {
      results.push({ id: patch.id, label: patch.label, target, status: 'not-installed' })
      continue
    }

    const before = readFileSync(target, 'utf8')
    const edits = Array.isArray(patch.edits) ? patch.edits : []
    const { out, applied, already, missing } = applyEdits(before, edits)
    const changed = out !== before

    // A file with no replacement text in it is pristine: either a first run or
    // an upstream update that laid the original back down. Capture it as base.
    const pristine = !edits.some((e) => before.includes(String(e.replace ?? '')))
    if (pristine && !dry) {
      mkdirSync(BACKUP_DIR, { recursive: true })
      writeFileSync(backupPathFor(target), before, 'utf8')
    }

    let wrote = false
    let error = null
    if (changed && !dry) {
      const verdict = patch.syntaxCheck === false ? { ok: true } : syntaxOk(out)
      if (!verdict.ok) {
        error = 'syntax check failed; nothing written' + (verdict.stderr ? ': ' + verdict.stderr : '')
      } else {
        writeFileSync(target, out, 'utf8')
        wrote = true
      }
    }

    if (!dry) {
      const record = state.files[target] || { layers: [], base: null, lastSha: null }
      if (pristine) {
        record.base = relative(KIT_DIR, backupPathFor(target))
        record.layers = []
      } else {
        // Normalise a stale absolute path left by an older build or a move.
        const resolved = basePathOf(record, target)
        if (resolved) record.base = relative(KIT_DIR, resolved)
      }
      if (wrote && !record.layers.includes(patch.id)) record.layers.push(patch.id)
      record.lastSha = sha(wrote ? out : before)
      state.files[target] = record
    }

    const status = error
      ? 'error'
      : missing.length > 0
        ? 'missing'
        : wrote
          ? 'patched'
          : applied.length === 0 && already.length === 0
            ? 'unchanged'
            : 'already'
    results.push({
      id: patch.id,
      label: patch.label,
      target,
      status,
      applied: applied.length,
      already: already.length,
      missing,
      wrote,
      error,
    })
  }

  if (!dry) saveState(state)
  return { profileDir: dir, patches: results }
}

/** Put bases back. `--all` restores every file; `--id` rebuilds it without one. */
export function restorePatches({ profile, id = null, all = false } = {}) {
  const dir = profileDir(profile)
  const state = loadState()
  const byId = new Map(loadPatches().map((p) => [p.id, p]))
  const results = []

  for (const [target, record] of Object.entries(state.files)) {
    const basePath = basePathOf(record, target)
    if (!basePath) continue
    record.base = relative(KIT_DIR, basePath)
    const base = readFileSync(basePath, 'utf8')

    if (all) {
      writeFileSync(target, base, 'utf8')
      record.layers = []
      record.lastSha = sha(base)
      results.push({ target, restored: 'base', kept: [] })
      continue
    }

    if (!id) continue
    let out = base
    const kept = []
    const lost = []
    for (const layerId of record.layers) {
      if (layerId === id) continue
      const patch = byId.get(layerId)
      if (!patch) {
        lost.push(layerId + ' (patch file gone)')
        continue
      }
      const attempt = applyEdits(out, patch.edits || [])
      if (attempt.missing.length > 0) {
        lost.push(layerId + ' (missing: ' + attempt.missing.join(', ') + ')')
      }
      out = attempt.out
      kept.push(layerId)
    }
    writeFileSync(target, out, 'utf8')
    record.layers = kept
    record.lastSha = sha(out)
    results.push({ target, restored: 'without ' + id, kept, lost: lost.length ? lost : undefined })
  }

  saveState(state)
  return { profileDir: dir, files: results }
}

/** Apply, then re-apply whenever a patch file or a target changes. */
export function watchPatches({ profile, interval = 2000, onEvent = () => {} } = {}) {
  const dir = profileDir(profile)
  const snapshot = () => {
    const parts = []
    for (const patch of loadPatches()) {
      parts.push(patch.__file + ':' + sha(JSON.stringify(patch)))
      if (!patch.target) continue
      const target = resolve(join(dir, patch.target))
      parts.push(target + ':' + (existsSync(target) ? sha(readFileSync(target, 'utf8')) : '-'))
    }
    return parts.join('|')
  }

  let previous = snapshot()
  const first = runPatches({ profile })
  onEvent({ event: 'start', ...first })
  const timer = setInterval(() => {
    const current = snapshot()
    if (current === previous) return
    previous = current
    const result = runPatches({ profile })
    onEvent({ event: 'changed', ...result })
  }, interval)
  return () => clearInterval(timer)
}

/**
 * Read-only localization audit: which installed plugins ship a browser bundle,
 * which of them already carry Chinese, and how much English UI copy is left.
 *
 * It never writes. The point is to decide *whether* a patch is warranted before
 * anyone writes one — a blind replace would corrupt the ten-odd bundles that
 * ship their own zh dictionaries inline.
 */
export function scanLocales({ profile, limit = 3 } = {}) {
  const dir = profileDir(profile)
  const root = join(dir, 'node_modules')
  const patched = new Map(
    loadPatches()
      .filter((p) => p.target)
      .map((p) => [resolve(join(dir, p.target)), p.id]),
  )
  const rows = []

  const packageDirs = []
  if (existsSync(root)) {
    for (const entry of readdirSync(root)) {
      const full = join(root, entry)
      if (entry.startsWith('@')) {
        for (const sub of readdirSync(full)) packageDirs.push(join(full, sub))
      } else {
        packageDirs.push(full)
      }
    }
  }

  for (const pkg of packageDirs) {
    const client = resolveClientEntry(pkg)
    if (!client) continue
    let text
    try {
      text = readFileSync(client, 'utf8')
    } catch {
      continue
    }
    const rel = client.slice(root.length + 1).split('\\').join('/')
    const hasCjk = /[\u4e00-\u9fff]/.test(text)
    const zhLocale = ['zh.json', 'zh-CN.json', 'zh_CN.json'].some((f) =>
      existsSync(join(pkg, 'locale', f)),
    )
    const candidates = englishCandidates(text)
    rows.push({
      package: pkg.slice(root.length + 1).split('\\').join('/'),
      client: rel,
      kb: Math.round(text.length / 1024),
      hasCjk,
      zhLocale,
      patch: patched.get(client) || null,
      candidates: candidates.length,
      sample: candidates.slice(0, limit),
    })
  }

  rows.sort((a, b) => b.candidates - a.candidates)
  const needsWork = rows.filter((r) => !r.hasCjk && r.candidates > 0)
  return { profileDir: dir, rows, needsWork }
}

/**
 * Locate a plugin's browser half. Every plugin picks its own path, so read the
 * manifest's `exports["./client"]` instead of assuming `client.js`.
 */
function resolveClientEntry(pkgDir) {
  let meta = null
  try {
    meta = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  } catch {
    // fall through to the conventional paths
  }
  const declared = []
  const entry = meta && meta.exports ? meta.exports['./client'] : undefined
  if (typeof entry === 'string') declared.push(entry)
  else if (entry && typeof entry === 'object') {
    for (const key of ['default', 'import', 'require', 'node']) {
      if (typeof entry[key] === 'string') declared.push(entry[key])
    }
  }
  declared.push('client.js', 'lib/client.js', 'dist/client.js', 'client/client.js', 'client/index.js')
  for (const rel of declared) {
    const candidate = resolve(pkgDir, rel)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** English UI-copy candidates: multi-word literals that are not code or CSS. */
function englishCandidates(text) {
  const seen = new Map()
  const literal = /'([^'\\\n]{6,160})'|"([^"\\\n]{6,160})"/g
  let match
  while ((match = literal.exec(text)) !== null) {
    const raw = match[1] ?? match[2] ?? ''
    const value = raw.trim()
    if (value.length < 6 || value.length > 160) continue
    if (/[\u4e00-\u9fff]/.test(value)) continue
    if (!/^[A-Za-z]/.test(value)) continue
    if (!/[A-Za-z]+\s+[A-Za-z]+/.test(value)) continue
    if (/[{}<>=$`\\;]|\/\/|\b(function|return|className|require|import|export)\b/.test(value)) continue
    if (/^[a-z-]+(\s[a-z-]+)*$/.test(value) && value.includes('-')) continue
    if (/^(use strict|client|true|false|null)$/.test(value)) continue
    const key = value.toLowerCase()
    if (!seen.has(key)) seen.set(key, value)
  }
  return [...seen.values()]
}

function formatScan({ profileDir: dir, rows, needsWork }) {
  const pad = (text, width) => String(text).padEnd(width)
  const lines = [`profile: ${dir}`, `${rows.length} plugin(s) ship a browser bundle`, '']
  lines.push(
    `${pad('plug', 34)} ${pad('KB', 6)} ${pad('zh', 4)} ${pad('locale', 8)} ${pad('patch', 16)} ${pad('cand', 5)}`,
  )
  lines.push('-'.repeat(92))
  for (const row of rows) {
    const zh = row.hasCjk ? 'yes' : 'NO'
    const locale = row.zhLocale ? 'zh.json' : '-'
    lines.push(
      `${pad(row.package.slice(0, 33), 34)} ${pad(row.kb, 6)} ${pad(zh, 4)} ${pad(locale, 8)} ${pad(row.patch || '-', 16)} ${pad(row.candidates, 5)}`,
    )
  }
  lines.push('')
  if (needsWork.length === 0) {
    lines.push('needs a localization patch: none — every bundle already carries Chinese')
  } else {
    lines.push(`needs a localization patch (${needsWork.length}):`)
    for (const row of needsWork) {
      lines.push(`  ${row.package}  (${row.candidates} candidates)`)
      for (const sample of row.sample) lines.push(`    · ${sample.slice(0, 100)}`)
    }
  }
  return lines.join('\n')
}

function formatHuman({ profileDir: dir, patches }) {
  const lines = [`profile: ${dir}`]
  for (const r of patches) {
    if (r.status === 'not-installed') {
      lines.push(`  - ${r.id}: not installed (${r.target})`)
      continue
    }
    if (r.status === 'invalid') {
      lines.push(`  ! ${r.id}: ${r.error}`)
      continue
    }
    const counts = `applied=${r.applied} already=${r.already} missing=${r.missing.length}`
    lines.push(`  ${r.wrote ? '+' : ' '} ${r.id}: ${r.status} (${counts})`)
    for (const m of r.missing) lines.push(`      ? missing: ${m}`)
    if (r.error) lines.push(`      ! ${r.error}`)
  }
  return lines.join('\n')
}

async function main() {
  const argv = process.argv.slice(2)
  const flag = (name) => argv.includes(name)
  const value = (name) => {
    const at = argv.indexOf(name)
    return at >= 0 ? argv[at + 1] : undefined
  }
  const profile = value('--profile')
  const asJson = flag('--json')
  const command = argv.find((a) => !a.startsWith('-') && a !== profile) || 'apply'

  if (command === 'list') {
    const patches = loadPatches()
    const dir = profileDir(profile)
    const rows = patches.map((p) => ({
      id: p.id,
      label: p.label,
      order: p.order,
      target: p.target ? resolve(join(dir, p.target)) : null,
      installed: p.target ? existsSync(resolve(join(dir, p.target))) : false,
      edits: Array.isArray(p.edits) ? p.edits.length : 0,
      needsRestart: p.needsRestart === true,
      error: p.__error,
    }))
    if (asJson) return console.log(JSON.stringify({ profileDir: dir, patches: rows }, null, 2))
    console.log(`profile: ${dir}`)
    for (const r of rows) {
      console.log(`  ${r.id}  (${r.edits} edits, order ${r.order ?? 100})  ${r.installed ? 'installed' : 'NOT INSTALLED'}`)
      if (r.error) console.log(`    ! ${r.error}`)
    }
    return
  }

  if (command === 'status') {
    const state = loadState()
    if (asJson) return console.log(JSON.stringify(state, null, 2))
    const entries = Object.entries(state.files)
    if (entries.length === 0) return console.log('nothing recorded yet')
    for (const [target, record] of entries) {
      console.log(target)
      console.log(`  base: ${record.base || '-'}`)
      console.log(`  layers: ${record.layers.length ? record.layers.join(' -> ') : '-'}`)
    }
    return
  }

  if (command === 'scan') {
    const result = scanLocales({ profile })
    if (asJson) return console.log(JSON.stringify(result, null, 2))
    console.log(formatScan(result))
    return
  }

  if (command === 'check') {
    const result = runPatches({ profile, dry: true })
    if (asJson) return console.log(JSON.stringify(result, null, 2))
    console.log(formatHuman(result))
    return
  }

  if (command === 'restore') {
    const result = restorePatches({ profile, id: value('--id'), all: flag('--all') })
    if (asJson) return console.log(JSON.stringify(result, null, 2))
    if (result.files.length === 0) {
      console.log('no base backup recorded; nothing to restore')
      return
    }
    for (const file of result.files) {
      console.log(`${file.target}: ${file.restored}`)
      if (file.kept && file.kept.length) console.log(`  kept: ${file.kept.join(', ')}`)
      if (file.lost) for (const lost of file.lost) console.log(`  ! ${lost}`)
    }
    return
  }

  if (command === 'watch') {
    console.log(`watching (poll every 2s) profile: ${profileDir(profile)}`)
    watchPatches({
      profile,
      onEvent: (event) => {
        const changed = event.patches.filter((p) => p.wrote || p.status === 'missing' || p.status === 'error')
        if (event.event === 'start' || changed.length > 0) console.log(formatHuman(event))
      },
    })
    return
  }

  const result = runPatches({ profile })
  if (asJson) return console.log(JSON.stringify(result, null, 2))
  console.log(formatHuman(result))
  if (result.patches.some((p) => p.wrote)) {
    console.log('\nReload the Web page to pick up client-side patches.')
  }
}

/**
 * 补丁漂移：目标文件当前内容与「上次成功应用时记下的 hash」是否一致。
 *
 *   clean      与记录一致，补丁还在位
 *   drifted    文件变了 —— 上游重装覆盖，或有人手工改过
 *   missing    目标文件根本不在
 *   untracked  没有应用记录（补丁从未跑过，或 state 被清）
 *
 * 只比 hash 不看内容：patchkit 从不去猜上游改了什么。
 */
export function patchDriftOf(patch, profile) {
  const dir = profileDir(profile)
  if (!patch || !patch.target) return 'untracked'
  const target = resolve(join(dir, patch.target))
  if (!existsSync(target)) return 'missing'
  const record = (loadState().files || {})[target]
  if (!record || typeof record.lastSha !== 'string') return 'untracked'
  const sha = createHash('sha256').update(readFileSync(target)).digest('hex')
  return sha === record.lastSha ? 'clean' : 'drifted'
}

const CORDIS_NAME_RE = /^\s*name:\s*['"]?([^'"\s#]+)['"]?/m
const CLIENT_ID_RE = /__ModuleLoader__\.load\(\s*\{\s*id:\s*['"]([^'"]+)['"]/

function readJsonSafe(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** node_modules 下的一层/两层目录清单；不跟随 .pnpm 与 .bin。 */
function listInstalledPackages(dir) {
  const nm = join(dir, 'node_modules')
  if (!existsSync(nm)) return []
  const out = []
  let names = []
  try {
    names = readdirSync(nm)
  } catch {
    return []
  }
  for (const name of names) {
    if (name === '.bin' || name === '.pnpm' || name.startsWith('.')) continue
    const full = join(nm, name)
    let st
    try {
      st = lstatSync(full)
    } catch {
      continue
    }
    if (name.startsWith('@')) {
      let subs = []
      try {
        subs = readdirSync(full)
      } catch {
        continue
      }
      for (const sub of subs) {
        out.push({ path: join(full, sub), bare: sub, scope: name, link: st.isSymbolicLink() })
      }
    } else if (st.isDirectory() || st.isSymbolicLink()) {
      out.push({ path: full, bare: name, scope: null, link: st.isSymbolicLink() })
    }
  }
  return out
}

function parseVer(text) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(text).trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function cmpVer(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
  }
  return 0
}

/**
 * 极简 semver 区间判定：支持 `||` 分组、空格分隔的 `>= > <= < =` 与裸版本号。
 * 解析不了（`*`、`^`、`~`、预发布标签之外的复杂写法）返回 null —— 报告成“无法自动比较”，
 * 而不是猜一个结论。预发布后缀按主版本号比较，够用来发现“整条 bundle 被拒”这种情况。
 */
function semverSatisfies(range, version) {
  const v = parseVer(version)
  if (!v) return null
  let allParsed = true
  for (const group of String(range).split('||')) {
    const tokens = group.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    let ok = true
    let parsed = true
    for (const token of tokens) {
      const m = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(token)
      const op = (m && m[1]) || '='
      const target = parseVer(m ? m[2] : token)
      if (!target) {
        parsed = false
        break
      }
      const c = cmpVer(v, target)
      const pass = op === '>=' ? c >= 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : op === '<' ? c < 0 : c === 0
      if (!pass) {
        ok = false
        break
      }
    }
    if (!parsed) {
      allParsed = false
      continue
    }
    if (ok) return true
  }
  return allParsed ? false : null
}

/**
 * 当前宿主 DSH 的版本，取不到返回 null。
 *
 * 先看 `DSH_VERSION`；宿主并不总是导出它（实测 0.4.0-rc.2 就没有），所以再读
 * `DSH_INSTALL_DIR` 里那个 `@deepseek-ai/dsh` 的 package.json —— 那是安装目录里
 * 唯一带版本号且宿主自己一定会读到的位置。两处都拿不到就是 null，**调用方必须把它
 * 当成要报告的结论**：版本未知时「会不会被拒载」是查不出来的，静默跳过等于假通过。
 *
 * @returns {string|null} 形如 `0.4.0-rc.2` 的版本串，或 null。
 */
export function dshVersion() {
  const env = process.env.DSH_VERSION
  if (typeof env === 'string' && env.trim() !== '') return env.trim()
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir !== 'string' || installDir === '') return null
  // 安装目录就是 @deepseek-ai/dsh 本身；多探一级 `..` 是为了容错被人指到 node_modules。
  for (const candidate of [join(installDir, 'package.json'), join(installDir, '@deepseek-ai', 'dsh', 'package.json')]) {
    const pkg = readJsonSafe(candidate)
    if (pkg && pkg.name === '@deepseek-ai/dsh' && typeof pkg.version === 'string') return pkg.version
    if (pkg && typeof pkg.version === 'string' && pkg.name === undefined) return pkg.version
  }
  return null
}

/**
 * 把 package.json 里所有 `@deepseek-ai/dsh*` 的 peerDependencies 收成一行清单。
 *
 * 官方一部分包（如 subagent-claude-code / subagent-codex）**不写 `engines.dsh`**，
 * 而是把每个 `@deepseek-ai/dsh-*` 钉成精确版本。宿主一变，peer 就不满足了，
 * 结果同样是整条 bundle 被拒——只查 engines 会漏掉这一类。
 *
 * @param {object} pkg - 已解析的 package.json。
 * @returns {{name: string, range: string}[]}
 */
export function peerDshRanges(pkg) {
  const peer = (pkg && pkg.peerDependencies) || {}
  const out = []
  for (const [name, range] of Object.entries(peer)) {
    if (!/^@deepseek-ai\/dsh(-|$)/.test(name)) continue
    if (typeof range !== 'string') continue
    out.push({ name, range })
  }
  return out
}

/**
 * 装载体检：DSH 里「装了但不生效」几乎都落在这几类上。
 *
 *  1. bundle patch 里 `insert[].name` 与 package.json 的 name 不一致（裸名 / scope 缺失）
 *     → 装配时 failed to import，插件行不激活，插件页看不到
 *  2. client.js 里 `__ModuleLoader__.load({ id })` 与包名不一致
 *     → 加载器判定未注册并重试，第二次撞 duplicate factory registration
 *  3. 同一个包在 node_modules 下存在两条路径（别名 / junction）
 *     → icon 校验判定越界，并可能重复注册
 *  4. engines.dsh 与当前版本不匹配 → 启动时整条 bundle 被跳过
 *  5. 不写 engines.dsh、改用 peerDependencies 钉 `@deepseek-ai/dsh-*` 的包（官方
 *     subagent-claude-code / subagent-codex 就是这样）→ 宿主一升级，peer 不满足，
 *     同样整条拒载。这一条只能靠版本比对发现：装的是官方包，却没人会去查 peer。
 *
 * 第 4、5 条都需要宿主版本。取不到版本时**报一条 info 而不是跳过**——体检表上
 * 没有「版本未知」这一行，用户就会以为自己查过了。
 */
/**
 * 装配一致性：文件系统能证明的那一类「装了但不生效」。
 *
 * 这一组检查来自一次真实事故：插件页点更新时，管理器先把条目从
 * `dsh.profile.bundles` 里摘掉，再去 `pnpm remove`，第二步失败就留下
 * 「依赖还在、条目没了」的状态——插件页看起来装着，重启后却整条不装配，
 * 而且没有任何报错。静态看单包永远发现不了，必须拿清单对清单。
 *
 * @param {string} dir profile 根
 * @returns {Array<object>} findings
 */
function assemblyFindings(dir) {
  const out = []
  const manifestFile = join(dir, 'package.json')
  if (!existsSync(manifestFile)) return out
  const manifest = readJsonSafe(manifestFile)
  if (!manifest) return out

  const bundles = Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : null
  const deps = manifest.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {}

  if (bundles) {
    const declared = new Set(bundles)
    for (const name of bundles) {
      if (typeof name !== 'string') continue
      // 官方包由宿主安装目录提供（asar 内），profile 的 node_modules 里本来就可能没有，
      // 也不能靠 fs 去枚举。只对第三方包做这条判断，否则一开跑就是十几条误报。
      if (name.startsWith('@deepseek-ai/')) continue
      if (existsSync(join(dir, 'node_modules', name, 'package.json'))) continue
      out.push({
        package: name,
        severity: 'blocker',
        code: 'bundle-not-installed',
        file: 'package.json',
        message: `dsh.profile.bundles 里登记了 '${name}'，但 profile 的 node_modules 里没有它`,
        fix: '该条目装配时解析不到，整条被跳过；重新安装这个包，或把它从 bundles 里删掉',
      })
    }
    // 反向：装了、也在 dependencies 里、自带 bundle 补丁，却不在 bundles 清单里。
    // 这种包能在某些路径下被加载、也能在另一些路径下不加载——正是「半移除」的形态。
    for (const name of Object.keys(deps)) {
      if (name.startsWith('@deepseek-ai/')) continue
      if (declared.has(name)) continue
      const pkgFile = join(dir, 'node_modules', name, 'package.json')
      if (!existsSync(pkgFile)) continue
      const pkg = readJsonSafe(pkgFile)
      if (!pkg || !pkg.dsh || !pkg.dsh.bundle) continue
      out.push({
        package: name,
        severity: 'warn',
        code: 'bundle-not-registered',
        file: 'package.json',
        message: `'${name}' 自带 bundle 补丁、也装在了 dependencies 里，但 dsh.profile.bundles 清单里没有它`,
        fix: '补进 bundles（管理器只认清单里的条目，否则更新/卸载都走不通）；若确实不想装配，就从 dependencies 移除',
      })
    }
  }

  // 注意：这里刻意不检查「cordis.patch.yml 里又插了一次同名的 bundle」。
  // patch 里的 `- id: x / name: y` 既可能是新的 insert，也可能是对**已存在条目**的
  // 字段覆盖（改 config 就是这种形态），纯文本无法可靠区分——实测在本机 profile 上
  // 会把 dsh-better-sidebar 的正常覆盖报成双挂载。宁可少一条检查，也不留一条假账。
  return out
}

/**
 * 补丁声明的上游版本（`for` 字段）与实装版本对不对得上。
 *
 * 补丁靠精确字符串替换，上游一改文案就失效。`for` 让补丁自己说明「我是按哪一版
 * 写的」，于是升级上游插件之后能立刻看出「这条该复核了」，而不是等某天发现界面
 * 又变回英文。
 *
 * 写法：`"for": "dsh-aiignore@0.38.3"`（也可以给范围：`">=0.38.3"`、`"^0.38.0"`）。
 *
 * @param {string} dir profile 根
 * @returns {Array<object>} findings
 */
function patchForFindings(dir) {
  const out = []
  let patches = []
  try {
    patches = loadPatches()
  } catch {
    return out
  }

  // 按目标包分组：一个包没装时只报一次，而不是它的每条补丁各报一次。
  const groups = new Map()
  for (const patch of patches) {
    const spec = parsePatchFor(patch.for)
    if (!spec) continue
    if (!groups.has(spec.pkg)) groups.set(spec.pkg, [])
    groups.get(spec.pkg).push({ patch, range: spec.range })
  }

  for (const [pkg, items] of groups) {
    const pkgFile = join(dir, 'node_modules', pkg, 'package.json')
    if (!existsSync(pkgFile)) {
      out.push({
        package: pkg,
        severity: 'warn',
        code: 'patch-for-missing',
        message: `${items.length} 条补丁声明适用于 '${pkg}'（${items.map((i) => i.patch.id).join(', ')}），但 profile 里没装这个包`,
        fix: '装上它，或把这几条补丁的 for 字段去掉/改掉；包不在时这些补丁本来也打不上',
      })
      continue
    }
    const meta = readJsonSafe(pkgFile)
    const installed = meta && typeof meta.version === 'string' ? meta.version : null
    if (!installed) continue
    for (const { patch, range } of items) {
      const verdict = range === '*' ? true : semverSatisfies(range, installed)
      if (verdict === true) continue
      out.push({
        package: pkg,
        severity: verdict === false ? 'warn' : 'info',
        code: verdict === false ? 'patch-for-drift' : 'patch-for-unparsed',
        file: relative(dir, join(PATCH_DIR, patch.id + '.json')),
        message: verdict === false
          ? `补丁 '${patch.id}' 是按 '${pkg}@${range}' 写的，当前装的是 ${installed}`
          : `补丁 '${patch.id}' 的 for='${patch.for}' 无法与实装版本 ${installed} 自动比较`,
        fix: '上游改过目标文件时这条会 MISSING（patch_list 可见）；复核通过就把 for 改成当前版本，免得每次都提',
      })
    }
  }
  return out
}

/** 解析补丁的 `for` 字段：字符串 `pkg@range` 或 `{ package, range }`。 */
function parsePatchFor(spec) {
  if (typeof spec === 'string' && spec.trim() !== '') {
    const text = spec.trim()
    const at = text.lastIndexOf('@')
    if (at > 0) return { pkg: text.slice(0, at), range: text.slice(at + 1) || '*' }
    return { pkg: text, range: '*' }
  }
  if (spec && typeof spec === 'object' && typeof spec.package === 'string') {
    return { pkg: spec.package, range: typeof spec.range === 'string' ? spec.range : '*' }
  }
  return null
}

export function doctor({ profile } = {}) {
  const dir = profileDir(profile)
  const packages = listInstalledPackages(dir)
  const current = dshVersion()
  const findings = []
  let checked = 0

  for (const item of packages) {
    const pkgFile = join(item.path, 'package.json')
    if (!existsSync(pkgFile)) continue
    const pkg = readJsonSafe(pkgFile)
    if (!pkg || typeof pkg.name !== 'string') continue

    const pkgName = pkg.name
    const patchFile = join(item.path, 'cordis.patch.yml')
    const hasPatch = existsSync(patchFile)
    if (!hasPatch && !pkg.dsh) continue
    checked++

    if (hasPatch) {
      const declared = CORDIS_NAME_RE.exec(readFileSync(patchFile, 'utf8'))
      const target = declared ? declared[1] : null
      // bundle 可以插别家的模块（官方 inspector-profile 插的就是 dsh-experimental-inspector），
      // 所以「与包名不同」本身不是问题；真正致命的是这个名字在 profile 里解析不到。
      if (target && !target.startsWith('cordis:') && !target.startsWith('file:') && !target.startsWith('.')) {
        const resolvable = existsSync(join(dir, 'node_modules', target, 'package.json'))
        if (!resolvable) {
          findings.push({
            package: pkgName,
            severity: 'blocker',
            code: 'patch-name-unresolved',
            file: relative(dir, patchFile),
            message: `cordis.patch.yml 插入的模块 '${target}' 在 profile 里解析不到（包名是 '${pkgName}'）`,
            fix: `把 name 改成实际存在的包名（这里多半就是 '${pkgName}'）；解析不到时装配 failed to import，插件行不激活`,
          })
        }
      }
    }

    const clientFile = join(item.path, 'client.js')
    if (existsSync(clientFile)) {
      const id = CLIENT_ID_RE.exec(readFileSync(clientFile, 'utf8'))
      if (id && id[1] !== pkgName) {
        findings.push({
          package: pkgName,
          severity: 'blocker',
          code: 'client-id-mismatch',
          file: relative(dir, clientFile),
          message: `client.js 注册的模块 id 是 '${id[1]}'，包名是 '${pkgName}'`,
          fix: `把 __ModuleLoader__.load({ id }) 改成 '${pkgName}'；否则加载器判定未注册并重试，撞 duplicate factory registration`,
        })
      }
    }

    // 一对路径只报一次：让字典序靠后的那条承担报告，避免同一问题出现两遍。
    const twins = packages.filter((o) => o !== item && o.bare === item.bare && o.path > item.path)
    if (twins.length > 0) {
      findings.push({
        package: pkgName,
        severity: 'warn',
        code: 'duplicate-path',
        file: relative(dir, item.path),
        message: `同一包在 node_modules 下有多条路径：${[item, ...twins].map((o) => relative(dir, o.path)).join(' | ')}`,
        fix: '只保留包名那条（scoped），删掉裸名别名/junction；双路径会让 icon 判定越界并触发重复注册',
      })
    }

    const engines = pkg.engines && pkg.engines.dsh
    if (typeof engines === 'string' && current) {
      const verdict = semverSatisfies(engines, current)
      if (verdict === false) {
        findings.push({
          package: pkgName,
          severity: 'blocker',
          code: 'engines-reject',
          message: `engines.dsh = '${engines}' 不接受当前 DSH ${current}`,
          fix: 'DSH 会拒绝该 bundle 并在启动时跳过它；放宽声明或升级插件',
        })
      } else if (verdict === null) {
        findings.push({
          package: pkgName,
          severity: 'info',
          code: 'engines-unparsed',
          message: `engines.dsh = '${engines}' 无法与 ${current} 自动比较`,
          fix: '手动确认这个范围是否覆盖当前版本',
        })
      }
    }
    // 没有 engines.dsh 的包用 peerDependencies 兜：它们把 @deepseek-ai/dsh-* 钉成
    // 精确版本，宿主一变就整条拒载。两者都查过，才算回答了「这个版本能不能升」。
    if (current && typeof engines !== 'string') {
      const peers = peerDshRanges(pkg)
      if (peers.length > 0) {
        const verdicts = peers.map((p) => ({ ...p, verdict: semverSatisfies(p.range, current) }))
        const rejected = verdicts.find((p) => p.verdict === false)
        if (rejected) {
          findings.push({
            package: pkgName,
            severity: 'blocker',
            code: 'peer-reject',
            message: `没有 engines.dsh，但 peerDependencies 把 '${rejected.name}' 钉在 '${rejected.range}'，不接受当前 DSH ${current}`,
            fix: `升级到支持 ${current} 的这一版插件；peer 不满足时宿主会拒绝这条 bundle（症状是没有报错的「装了不生效」）`,
          })
        } else if (verdicts.every((p) => p.verdict === null)) {
          findings.push({
            package: pkgName,
            severity: 'info',
            code: 'peer-unparsed',
            message: `peerDependencies（${peers.map((p) => p.name + '=' + p.range).join(', ')}）无法与 ${current} 自动比较`,
            fix: '手动确认这些范围覆盖当前版本',
          })
        }
      }
    }
  }

  if (current === null) {
    findings.push({
      package: '-',
      severity: 'info',
      code: 'dsh-version-unknown',
      message: '取不到当前 DSH 版本，engines.dsh 与 peerDependencies 两项检查被跳过',
      fix: '设置 DSH_VERSION 后重跑；升级宿主之前这两项必须能跑，否则「拒载」是静默发生的',
    })
  }

  // 单包检查只能回答「这个包自己有没有毛病」。下面两组是清单对清单：
  // 一组查 profile 的装配一致性（半移除、双挂载），一组查补丁与上游版本的关系。
  findings.push(...assemblyFindings(dir))
  findings.push(...patchForFindings(dir))

  const order = { blocker: 0, warn: 1, info: 2 }
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.package.localeCompare(b.package))
  return {
    profileDir: dir,
    dshVersion: current,
    checked,
    blockers: findings.filter((f) => f.severity === 'blocker').length,
    warnings: findings.filter((f) => f.severity === 'warn').length,
    findings,
  }
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  await main()
}
