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

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  await main()
}
