/**
 * dsh-patchkit — Host plugin shell.
 *
 * Exposes the file patcher as agent tools so a preset can register, inspect,
 * apply and roll back patches without leaving the conversation. The patch
 * definitions stay plain JSON under `patches/`, so "adding a patch" stays a
 * data edit and never becomes a code change here.
 *
 * The kit itself is imported lazily and cached: patch files are re-read from
 * disk on every call, so a newly registered patch is live on the next tool call.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const name = 'dsh-patchkit'
export const inject = ['tools']

const HERE = dirname(fileURLToPath(import.meta.url))

function kitPath(config) {
  if (config && typeof config.kitPath === 'string' && config.kitPath !== '') {
    return resolve(config.kitPath)
  }
  // Published form: patchkit.mjs ships inside the plugin directory.
  const local = join(HERE, 'patchkit.mjs')
  if (existsSync(local)) return local
  // Development form: the kit root sits one level above plugin/.
  return join(HERE, '..', 'patchkit.mjs')
}

let cached = null
async function loadKit(path) {
  if (cached === null || cached.path !== path) {
    cached = { path, module: await import(pathToFileURL(path).href) }
  }
  return cached.module
}

const textOutput = (schema) => ({
  schema,
  render(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  },
})

export function apply(ctx, config) {
  const kit = () => loadKit(kitPath(config))
  const profileOf = (args) =>
    args && typeof args.profile === 'string' && args.profile !== '' ? args.profile : undefined

  // Re-apply in-process: the kit snapshots every patch file and target, and only
  // writes when a plugin update laid an upstream file back down. Owned by this
  // plugin's effect scope, so it stops with DSH instead of lingering as a task.
  ctx.effect(() => {
    let stop = null
    let disposed = false
    void (async () => {
      try {
        const m = await kit()
        if (disposed || typeof m.watchPatches !== 'function') return
        stop = m.watchPatches({
          profile: profileOf({}),
          interval: typeof config?.intervalMs === 'number' ? config.intervalMs : 5000,
          onEvent: () => {},
        })
      } catch {
        // The scheduled entry point stays as the fallback; never fail activation.
      }
    })()
    return () => {
      disposed = true
      if (stop) stop()
    }
  })

  ctx.effect(() =>
    ctx.tools.register({
      name: 'patch_list',
      description:
        'List dsh-patchkit patches: id, target file, edit count, and whether the target is installed in the profile.',
      parameters: {
        type: 'object',
        properties: {
          profile: { type: 'string', description: 'Profile directory; defaults to the running profile.' },
        },
        additionalProperties: false,
      },
      output: textOutput({
        type: 'object',
        properties: {
          profileDir: { type: 'string' },
          patches: { type: 'array', items: { type: 'object' } },
        },
      }),
      execute: async (args) => {
        const m = await kit()
        const dir = m.profileDir(profileOf(args))
        const patches = m.loadPatches().map((patch) => ({
          id: patch.id,
          label: patch.label ?? null,
          order: patch.order ?? 100,
          target: patch.target ? resolve(join(dir, patch.target)) : null,
          installed: patch.target ? m.existsIn(dir, patch.target) : false,
          edits: Array.isArray(patch.edits) ? patch.edits.length : 0,
          needsRestart: patch.needsRestart === true,
          drift: m.patchDriftOf(patch, dir),
          error: patch.__error ?? null,
        }))
        return { profileDir: dir, patches }
      },
    }),
  )

  // 「装了但不生效」在 DSH 里几乎都是这几条里的一条：bundle patch 的 name 与包名
  // 不一致、client 模块 id 与包名不一致、同一个包被装成两条路径、engines.dsh 不匹配、
  // 没写 engines 却用 peerDependencies 钉死了 @deepseek-ai/dsh-* 的版本，
  // 以及两类「清单对清单」的问题：清单登记了但没装（装配被整条跳过）、
  // 装了但没登记（管理器随后摘条目时就会留下半移除状态）。
  // 这些失败都是静默的（插件页往好看，只是不工作），所以把它们做成一次可重复的体检。
  ctx.tools.register({
    name: 'patch_doctor',
    description:
      'Diagnose installed DSH plugins that are present but not actually active. Per-package checks: bundle patch name vs package name, client module id vs package name, duplicate install paths (aliases/junctions), engines.dsh, pinned @deepseek-ai/dsh-* peer ranges, and each patch\'s declared upstream version (`for`) vs what is installed. Profile-level checks: a bundle listed in dsh.profile.bundles but missing from node_modules, and a bundle-patching package installed and depended on but absent from that list (the half-removed shape behind a failed in-place update). Run it before upgrading DSH. Returns findings sorted by severity (blocker/warn/info) with a one-line fix for each.',
    parameters: {
      type: 'object',
      properties: {
        profile: { type: 'string', description: 'Profile directory; defaults to the running profile.' },
      },
      additionalProperties: false,
    },
    output: textOutput({ type: 'object', properties: {} }),
    execute: async (args) => {
      const m = await kit()
      return m.doctor({ profile: profileOf(args) })
    },
  })

  // Why the install can sit stale for weeks: the dependency is a fixed
  // `releases/latest/download/...tgz` URL, so the specifier never changes and
  // pnpm sees nothing to resolve. Content is not addressable, therefore the
  // installed version is unknowable from the outside. This tool makes that
  // identity visible — package version plus a digest over the files that
  // actually ship — and names the release it should be compared against.
  ctx.effect(() =>
    ctx.tools.register({
      name: 'patch_versions',
      description:
        'Report the installed dsh-patchkit version and a content digest over the files it ships, plus the latest GitHub release when reachable. Use when a patch seems absent, a bundle looks stale, or an upgrade was published but never took effect.',
      parameters: {
        type: 'object',
        properties: {
          offline: {
            type: 'boolean',
            description: 'Skip the GitHub lookup and report only the installed identity.',
          },
        },
        additionalProperties: false,
      },
      output: textOutput({
        type: 'object',
        properties: {
          version: { type: 'string' },
          contentDigest: { type: 'string' },
          patches: { type: 'number' },
          status: { type: 'string' },
          remote: { type: 'object' },
          hint: { type: 'string' },
        },
      }),
      execute: async (args) => {
        const pkg = JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8'))
        const patchNames = readdirSync(join(HERE, 'patches'))
          .filter((file) => file.endsWith('.json'))
          .sort()
        // Digest covers what ships and can affect behaviour; README and locale
        // text are deliberately out of it, so a docs-only release keeps its
        // content identity and only the version number moves.
        const shipped = ['index.js', 'patchkit.mjs', ...patchNames.map((n) => `patches/${n}`)]
        const hash = createHash('sha256')
        for (const file of shipped) {
          hash.update(`${file}\0`)
          hash.update(readFileSync(join(HERE, file)))
          hash.update('\0')
        }
        const local = {
          version: String(pkg.version ?? 'unknown'),
          contentDigest: hash.digest('hex').slice(0, 16),
          patches: patchNames.length,
        }

        if (args !== null && typeof args === 'object' && args.offline === true) {
          return { ...local, status: 'local-only' }
        }

        let remote = null
        let fetchError = null
        try {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 5000)
          const res = await fetch('https://api.github.com/repos/aitanser/dsh-patchkit/releases/latest', {
            signal: controller.signal,
            headers: { 'User-Agent': 'dsh-patchkit' },
          })
          clearTimeout(timer)
          if (res.ok) remote = readRelease(await res.json())
          else fetchError = `HTTP ${res.status}`
        } catch (cause) {
          fetchError = describeFetchError(cause)
        }

        // Node 内置 CA 不认私有 CA 链是常见失败形态；`gh` 用自己的 TLS 栈，能通就由它补上。
        if (remote === null) remote = await readReleaseViaGh()

        if (remote === null || remote.version === null) {
          return {
            ...local,
            status: 'unknown',
            hint:
              (fetchError === null ? '' : `直连 GitHub 失败（${fetchError}），`) +
              'gh CLI 也没补上。这只表示查不到，不代表已是最新；' +
              '若长期如此，多半是本机证书链未被 Node 信任，可用 NODE_OPTIONS=--use-system-ca 启动，或装好已登录的 gh。',
          }
        }
        if (remote.version === local.version) {
          return { ...local, remote, status: 'current' }
        }
        return {
          ...local,
          remote,
          status: 'stale',
          hint:
            `安装的是 ${local.version}，最新是 ${remote.version}。依赖是固定 URL，` +
            'pnpm 看到 specifier 没变就不会重新下载：在该 profile 执行 pnpm install --force' +
            '（或先删掉 node_modules/dsh-patchkit 再 pnpm install），然后重启 DSH。',
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'patch_apply',
      description:
        'Apply every patch (idempotent). Reports applied / already / missing per patch. missing means upstream text changed and the file was left untouched.',
      parameters: {
        type: 'object',
        properties: {
          profile: { type: 'string', description: 'Profile directory; defaults to the running profile.' },
        },
        additionalProperties: false,
      },
      output: textOutput({
        type: 'object',
        properties: {
          profileDir: { type: 'string' },
          patches: { type: 'array', items: { type: 'object' } },
        },
      }),
      execute: async (args) => {
        const m = await kit()
        return m.runPatches({ profile: profileOf(args) })
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'patch_register',
      description:
        'Register a new patch by writing patches/<id>.json, then apply it. Edits are exact string replacements; a missing source is reported, never guessed.',
      parameters: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'Lowercase letters, digits and hyphens; also the file name.',
          },
          label: { type: 'string', description: 'Human-readable name shown in listings.' },
          target: {
            type: 'string',
            description: 'Path relative to the profile, e.g. node_modules/pkg/client.js.',
          },
          order: { type: 'number', description: 'Application order; lower runs first. Default 100.' },
          syntaxCheck: {
            type: 'boolean',
            description: 'Run node --check before writing. Default true; set false for non-JS targets.',
          },
          needsRestart: {
            type: 'boolean',
            description: 'True when the change only takes effect after a DSH restart.',
          },
          edits: {
            type: 'array',
            description: 'Exact replacements, applied in order.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Optional label for this edit.' },
                find: { type: 'string', description: 'Exact upstream text.' },
                replace: { type: 'string', description: 'Replacement text.' },
              },
              required: ['find', 'replace'],
              additionalProperties: false,
            },
          },
          apply: { type: 'boolean', description: 'Apply immediately after registering. Default true.' },
        },
        required: ['id', 'target', 'edits'],
        additionalProperties: false,
      },
      output: textOutput({
        type: 'object',
        properties: {
          written: { type: 'string' },
          applied: { type: 'object' },
        },
      }),
      execute: async (args) => {
        const m = await kit()
        const id = String(args.id)
        if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) {
          throw new Error('id must be lowercase letters, digits and hyphens: ' + id)
        }
        if (!Array.isArray(args.edits) || args.edits.length === 0) {
          throw new Error('edits must be a non-empty array')
        }
        for (const edit of args.edits) {
          if (typeof edit.find !== 'string' || edit.find === '') {
            throw new Error('every edit needs a non-empty find')
          }
          if (typeof edit.replace !== 'string') {
            throw new Error('every edit needs a replace string')
          }
        }
        const patch = {
          id,
          label: args.label ?? id,
          order: typeof args.order === 'number' ? args.order : 100,
          target: args.target,
          needsRestart: args.needsRestart === true,
          syntaxCheck: args.syntaxCheck !== false,
          edits: args.edits.map((edit) => ({
            ...(edit.id ? { id: edit.id } : {}),
            find: edit.find,
            replace: edit.replace,
          })),
        }
        const written = m.writePatch(patch)
        const applied = args.apply === false ? null : m.runPatches({ profile: profileOf(args) })
        return { written, applied }
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'patch_restore',
      description:
        'Roll back from the recorded base copy. all=true restores every target to its pristine copy; id=<patch> rebuilds the file by replaying the other patches.',
      parameters: {
        type: 'object',
        properties: {
          all: { type: 'boolean', description: 'Restore every patched file to its base copy.' },
          id: { type: 'string', description: 'Rebuild the target without this patch.' },
          profile: { type: 'string', description: 'Profile directory; defaults to the running profile.' },
        },
        additionalProperties: false,
      },
      output: textOutput({
        type: 'object',
        properties: {
          profileDir: { type: 'string' },
          files: { type: 'array', items: { type: 'object' } },
        },
      }),
      execute: async (args) => {
        const m = await kit()
        if (args.all !== true && (typeof args.id !== 'string' || args.id === '')) {
          throw new Error('pass all=true or id=<patch>')
        }
        return m.restorePatches({
          profile: profileOf(args),
          all: args.all === true,
          id: typeof args.id === 'string' && args.id !== '' ? args.id : null,
        })
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'patch_scan_ui',
      description:
        'List installed plugins whose browser UI is still English-only (no zh locale resource and no CJK in the client bundle), marking which ones already have patches. Use this to find localization candidates.',
      parameters: {
        type: 'object',
        properties: {
          profile: { type: 'string', description: 'Profile directory; defaults to the running profile.' },
          limit: { type: 'number', description: 'Max rows; defaults to 20.' },
        },
        additionalProperties: false,
      },
      output: textOutput({
        type: 'object',
        properties: {
          profileDir: { type: 'string' },
          candidates: { type: 'array', items: { type: 'object' } },
        },
      }),
      execute: async (args) => {
        const m = await kit()
        return m.scanLocales({
          profile: profileOf(args),
          limit: typeof args.limit === 'number' ? args.limit : 20,
        })
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'patch_extract_strings',
      description:
        'Read one installed client bundle and return candidate UI strings (key + English text) for translation. Heuristic only: object-literal "key": "value" pairs that read like human text. Feed the chosen ones into patch_draft.',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            description: 'Path relative to the profile, e.g. node_modules/<pkg>/client.js.',
          },
          limit: { type: 'number', description: 'Max strings; defaults to 200.' },
          profile: { type: 'string', description: 'Profile directory; defaults to the running profile.' },
        },
        required: ['target'],
        additionalProperties: false,
      },
      output: textOutput({
        type: 'object',
        properties: {
          target: { type: 'string' },
          count: { type: 'number' },
          strings: { type: 'array', items: { type: 'object' } },
        },
      }),
      execute: async (args) => {
        const m = await kit()
        const dir = m.profileDir(profileOf(args))
        if (!m.existsIn(dir, args.target)) throw new Error('target not found: ' + args.target)
        const text = readFileSync(resolve(join(dir, args.target)), 'utf8')
        const strings = m.extractUiStrings(text, {
          limit: typeof args.limit === 'number' ? args.limit : 200,
        })
        return { target: args.target, count: strings.length, strings }
      },
    }),
  )

  ctx.effect(() =>
    ctx.tools.register({
      name: 'patch_draft',
      description:
        'Write a DRAFT patch under patches/drafts/. Drafts are never applied: loadPatches only reads patches/*.json. Review the file, then call patch_register with the same id/target/edits to make it live.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Draft id; also the file name under patches/drafts/.' },
          label: { type: 'string', description: 'Human label for this patch.' },
          target: {
            type: 'string',
            description: 'Path relative to the profile, e.g. node_modules/<pkg>/client.js.',
          },
          entries: {
            type: 'array',
            description: 'Exact replacements: { find, replace }. find must be unique in the file.',
            items: { type: 'object' },
          },
          order: { type: 'number', description: 'Apply order; defaults to 900.' },
        },
        required: ['id', 'target', 'entries'],
        additionalProperties: false,
      },
      output: textOutput({
        type: 'object',
        properties: {
          draftFile: { type: 'string' },
          edits: { type: 'number' },
          next: { type: 'string' },
        },
      }),
      execute: async (args) => {
        const m = await kit()
        if (!Array.isArray(args.entries) || args.entries.length === 0) {
          throw new Error('entries must be a non-empty array of { find, replace }')
        }
        const file = m.draftPatch({
          id: args.id,
          label: typeof args.label === 'string' && args.label !== '' ? args.label : args.id,
          target: args.target,
          entries: args.entries,
          order: typeof args.order === 'number' ? args.order : 900,
        })
        return {
          draftFile: file,
          edits: args.entries.length,
          next: 'Review that draft, then call patch_register with the same id/target/edits to make it live.',
        }
      },
    }),
  )
}

/**
 * Shape one GitHub release payload into the fields `patch_versions` reports.
 *
 * Kept separate from the two fetch paths so both produce identical output: the
 * direct API call and the `gh` fallback differ only in how bytes arrive.
 */
function readRelease(release) {
  if (release === null || typeof release !== 'object') return null
  const tag = String(release.tag_name ?? '').replace(/^v/, '')
  const asset = Array.isArray(release.assets)
    ? release.assets.find((item) => typeof item?.name === 'string' && item.name.endsWith('.tgz'))
    : undefined
  return {
    version: tag === '' ? null : tag,
    publishedAt: release.published_at ?? null,
    assetDigest: typeof asset?.digest === 'string' ? asset.digest : null,
    assetUrl: typeof asset?.browser_download_url === 'string' ? asset.browser_download_url : null,
  }
}

/** One-line reason for a failed fetch, including the underlying TLS/proxy cause. */
function describeFetchError(cause) {
  const code = cause !== null && typeof cause === 'object' ? cause?.cause?.code : undefined
  const message = cause instanceof Error ? cause.message : String(cause)
  if (code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' || code === 'SELF_SIGNED_CERT_IN_CHAIN') {
    return `证书链不被 Node 信任（${code}）`
  }
  return code === undefined ? message : `${message}（${code}）`
}

/**
 * Ask the GitHub CLI for the latest release.
 *
 * Node's built-in CA store does not include a private CA chain, and this plugin
 * cannot change how the host process was started. `gh` brings its own TLS stack
 * and is normally already authenticated on a developer machine, so it answers
 * where `fetch` cannot. Failure here is not an error — it just means the version
 * stays unknowable, which `patch_versions` already reports honestly.
 */
async function readReleaseViaGh() {
  try {
    const { stdout } = await execFileAsync(
      'gh',
      ['api', 'repos/aitanser/dsh-patchkit/releases/latest'],
      { timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024 },
    )
    return readRelease(JSON.parse(stdout))
  } catch {
    return null
  }
}
