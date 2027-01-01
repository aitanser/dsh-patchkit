#!/usr/bin/env node
/**
 * dsh-patchkit 冒烟测试。
 *
 * 为什么需要它：`node --check` 只验语法。以下三类问题它一次都查不出来——
 *
 *   1. 缺导入（拆分或重构时最常见的）
 *   2. 缺常量
 *   3. 调用签名不匹配（`fn is not a function`）
 *
 * 所以这里对**每个导出真调一次**，只给最小合法参数。
 * 危险操作一律走 dry / 临时目录，绝不碰真实补丁。
 *
 * 用法：
 *   node tools/smoke.mjs
 *
 * 判据：全部打印 OK 才算通过；任何一个 FAIL 都是真问题。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 必须用 fileURLToPath：`.pathname` 会把非 ASCII 目录名百分号编码，仓库路径里有中文时直接找不到文件。
const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOD = path.join(KIT, 'patchkit.mjs');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, detail) {
  pass += 1;
  console.log(`  OK    ${name.padEnd(22)} ${detail ?? ''}`);
}

function bad(name, err) {
  fail += 1;
  failures.push({ name, error: String((err && err.message) || err) });
  console.log(`  FAIL  ${name.padEnd(22)} ${(err && err.message) || err}`);
}

async function probe(name, fn) {
  try {
    const out = await fn();
    ok(name, out === undefined ? '' : String(typeof out === 'object' ? JSON.stringify(out).slice(0, 90) : out));
  } catch (e) {
    bad(name, e);
  }
}

console.log('dsh-patchkit 冒烟测试');
console.log('kit 目录: ' + KIT);
console.log('');

if (!fs.existsSync(MOD)) {
  console.error('找不到 patchkit.mjs: ' + MOD);
  process.exit(1);
}

const kit = await import('file:///' + MOD.replace(/\\/g, '/'));

// ---- 常量 ---------------------------------------------------------------

await probe('KIT_DIR', () => {
  if (typeof kit.KIT_DIR !== 'string' || !kit.KIT_DIR) throw new Error('KIT_DIR 不是非空字符串');
  return kit.KIT_DIR;
});

await probe('PATCH_DIR', () => {
  if (typeof kit.PATCH_DIR !== 'string' || !kit.PATCH_DIR) throw new Error('PATCH_DIR 不是非空字符串');
  return kit.PATCH_DIR;
});

// ---- 纯函数 -------------------------------------------------------------

await probe('existsIn', () => {
  const base = os.tmpdir();
  const name = 'dsh-patchkit-smoke-' + process.pid;
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'x.txt'), 'hi');
  const hit = kit.existsIn(dir, 'x.txt');
  const miss = kit.existsIn(dir, 'nope.txt');
  // 路径穿越必须被拒
  const escape = kit.existsIn(dir, '../escape.txt');
  fs.rmSync(dir, { recursive: true, force: true });
  if (hit !== true) throw new Error('已存在文件返回了 false');
  if (miss !== false) throw new Error('不存在的文件返回了 true');
  if (escape !== false) throw new Error('路径穿越没有返回 false');
  return `hit=true miss=false escape=${escape}`;
});

await probe('extractUiStrings', () => {
  const sample = `
    const COPY = {
      zh: { "save": "保存", "cancel": "取消" },
      en: { "save": "Save", "cancel": "Cancel", "emptyHint": "No items yet" }
    };
    function handler() { return fetch('https://example.com/api'); }
  `;
  const out = kit.extractUiStrings(sample, { limit: 50 });
  if (!Array.isArray(out)) throw new Error('返回值不是数组');
  const keys = out.map((x) => x.key);
  const texts = out.map((x) => x.text);
  if (!keys.includes('emptyHint')) throw new Error('没提取到含空格的文案 emptyHint');
  // 中文值不该进候选：`"save": "保存"` 里的「保存」没有 ASCII 字母，应被跳过。
  if (texts.includes('保存')) throw new Error('中文值被当成了英文候选');
  if (texts.includes('取消')) throw new Error('中文值被当成了英文候选');
  // `save` 允许出现——它来自 en 的 "Save"，是合法的英文按钮文案。
  const saveRow = out.find((x) => x.key === 'save');
  if (saveRow && saveRow.text !== 'Save') throw new Error(`save 的文本应为 Save，实际是 ${saveRow.text}`);
  return `${out.length} 条: ${keys.join(',')}`;
});

await probe('loadPatches', () => {
  const list = kit.loadPatches();
  if (!Array.isArray(list)) throw new Error('返回值不是数组');
  for (const p of list) {
    if (!p.id) throw new Error('有补丁缺 id');
    if (!Array.isArray(p.edits)) throw new Error(`补丁 ${p.id} 缺 edits 数组`);
  }
  return `${list.length} 个补丁: ${list.map((p) => p.id).join(',')}`;
});

await probe('profileDir', () => {
  const dir = kit.profileDir();
  if (typeof dir !== 'string' || !dir) throw new Error('返回空值');
  return dir;
});

// ---- 写操作：全部走临时目录 ---------------------------------------------

await probe('writePatch(临时)', () => {
  const before = fs.existsSync(kit.PATCH_DIR) ? fs.readdirSync(kit.PATCH_DIR).length : 0;
  const id = 'smoke-temp-' + process.pid;
  const written = kit.writePatch({
    id,
    label: 'smoke',
    target: 'node_modules/nonexistent/client.js',
    order: 9999,
    edits: [{ id: 'noop', find: '__never_matches__', replace: '__never_replaces__' }],
  });
  const file = path.join(kit.PATCH_DIR, id + '.json');
  if (!fs.existsSync(file)) throw new Error('writePatch 没有写出文件');
  fs.rmSync(file, { force: true });
  const after = fs.existsSync(kit.PATCH_DIR) ? fs.readdirSync(kit.PATCH_DIR).length : 0;
  if (before !== after) throw new Error(`清理后数量不一致 ${before} -> ${after}`);
  return written ? '已写并清理' : '已写并清理';
});

await probe('draftPatch(临时)', () => {
  const id = 'smoke-draft-' + process.pid;
  const out = kit.draftPatch({
    id,
    label: 'smoke',
    target: 'node_modules/nonexistent/client.js',
    entries: [{ find: '__never__', replace: '__never__' }],
  });
  const draftsDir = path.join(kit.PATCH_DIR, 'drafts');
  const file = path.join(draftsDir, id + '.json');
  const existed = fs.existsSync(file);
  if (existed) fs.rmSync(file, { force: true });
  if (!existed) throw new Error('draftPatch 没有写出草稿文件');
  // 草稿不能被 loadPatches 读到
  const visible = kit.loadPatches().some((p) => p.id === id);
  if (visible) throw new Error('草稿被 loadPatches 读到了，隔离失效');
  return `已写并清理，且未污染 loadPatches（${typeof out === 'object' ? 'ok' : out}）`;
});

await probe('runPatches(dry)', () => {
  const profile = kit.profileDir();
  const result = kit.runPatches({ profile, dry: true });
  if (!result || typeof result !== 'object') throw new Error('返回值不是对象');
  // 实际返回 { profileDir, patches: [{ id, status, applied, already, missing }] }
  const list = result.patches;
  if (!Array.isArray(list)) throw new Error('返回值缺少 patches 数组');

  const loaded = kit.loadPatches().map((p) => p.id);
  if (list.length !== loaded.length) {
    throw new Error(`dry run 处理了 ${list.length} 个，但磁盘上有 ${loaded.length} 个`);
  }

  // 任何一个补丁的 edits 对不上都是真问题：说明上游改了文件，补丁已失效。
  const broken = list.filter((p) => Array.isArray(p.missing) && p.missing.length > 0);
  if (broken.length) {
    throw new Error('补丁失配: ' + broken.map((p) => `${p.id}(${p.missing.length} 处)`).join(', '));
  }
  const errored = list.filter((p) => p.error);
  if (errored.length) {
    throw new Error('补丁报错: ' + errored.map((p) => `${p.id}: ${p.error}`).join('; '));
  }

  const totalAlready = list.reduce((s, p) => s + (p.already || 0), 0);
  return `${list.length} 个补丁，已应用 ${totalAlready} 处，失配 0`;
});

// ---- 体检：版本探测与拒载判定 ---------------------------------------------
//
// 这两项是 0.1.4 新加的：只查 engines.dsh 会漏掉「用 peerDependencies 钉死
// @deepseek-ai/dsh-*」的官方包，而宿主版本取不到时旧代码是静默跳过的。

await probe('dshVersion', () => {
  const saved = process.env.DSH_VERSION;
  process.env.DSH_VERSION = '0.4.1-test';
  const fromEnv = kit.dshVersion();
  if (fromEnv !== '0.4.1-test') throw new Error('DSH_VERSION 没有被优先采用');
  if (saved === undefined) delete process.env.DSH_VERSION; else process.env.DSH_VERSION = saved;

  // 回退路径：宿主没导出 DSH_VERSION 时读 DSH_INSTALL_DIR 里 @deepseek-ai/dsh 的 package.json。
  // 用临时目录模拟那个安装目录，避免依赖真实 app.asar（纯 node 读不了）。
  const savedDir = process.env.DSH_INSTALL_DIR;
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-patchkit-ver-'));
  fs.writeFileSync(path.join(fake, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-rc.2' }));
  process.env.DSH_INSTALL_DIR = fake;
  let fromDir;
  try {
    fromDir = kit.dshVersion();
  } finally {
    if (savedDir === undefined) delete process.env.DSH_INSTALL_DIR; else process.env.DSH_INSTALL_DIR = savedDir;
    fs.rmSync(fake, { recursive: true, force: true });
  }
  if (fromDir !== '0.4.0-rc.2') throw new Error('DSH_INSTALL_DIR 回退没生效，拿到 ' + String(fromDir));

  const real = kit.dshVersion();
  // 纯 node 读不了 app.asar，所以这里只要求「字符串或 null」——null 时 doctor 会报 info，不是静默。
  if (real !== null && typeof real !== 'string') throw new Error('返回值既不是字符串也不是 null');
  return 'env 优先、安装目录回退可用；真实环境=' + (real ?? '取不到（会报 dsh-version-unknown）');
});

await probe('peerDshRanges', () => {
  const rows = kit.peerDshRanges({
    peerDependencies: {
      '@deepseek-ai/dsh-session': '0.4.0-rc.2',
      '@deepseek-ai/dsh-llm': '^0.4.0',
      react: '^19.0.0',
      '@deepseek-ai/cordis': '~4.3.0',
    },
  });
  if (rows.length !== 2) throw new Error('应只收 @deepseek-ai/dsh / dsh-*，实际收到 ' + rows.length + ' 条');
  if (rows.some((r) => typeof r.range !== 'string')) throw new Error('range 丢了');
  return rows.map((r) => r.name).join(',');
});

await probe('doctor(合成 profile)', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-patchkit-doctor-'));
  const mk = (name, manifest) => {
    const dir = path.join(base, 'node_modules', ...name.split('/'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), "- insert:\n    - id: x\n      name: '" + name + "'\n");
  };
  mk('fake-engines-old', { name: 'fake-engines-old', engines: { dsh: '>=0.3.0 <0.4.0' }, dsh: { bundle: {} } });
  mk('@fake/scoped-peer', {
    name: '@fake/scoped-peer',
    dsh: { bundle: {} },
    peerDependencies: { '@deepseek-ai/dsh-session': '0.4.0-rc.2' },
  });
  // 装了、有 dsh.bundle、也在 dependencies，但清单里没登记 —— 「半移除」的形态
  mk('fake-unregistered', { name: 'fake-unregistered', version: '1.0.0', dsh: { bundle: {} } });
  // 清单里登记了、但根本没装
  // （ghost-third-party 只写进下面的 bundles，不落 node_modules）
  // 补丁 for 声明与实际版本不符（真实补丁里 aiignore 两条声明 0.38.3）
  mk('dsh-aiignore', { name: 'dsh-aiignore', version: '0.0.1', dsh: { bundle: {} } });

  fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({
    name: 'fake-profile',
    dependencies: { 'fake-unregistered': '1.0.0', 'fake-engines-old': '1.0.0' },
    dsh: { profile: { bundles: ['fake-engines-old', 'ghost-third-party'] } },
  }));

  const saved = process.env.DSH_VERSION;
  process.env.DSH_VERSION = '0.4.1-alpha.2';
  let out;
  try {
    out = kit.doctor({ profile: base });
  } finally {
    if (saved === undefined) delete process.env.DSH_VERSION; else process.env.DSH_VERSION = saved;
    fs.rmSync(base, { recursive: true, force: true });
  }

  if (out.dshVersion !== '0.4.1-alpha.2') throw new Error('doctor 没用上 DSH_VERSION');
  const codes = out.findings.map((f) => f.code);
  if (!codes.includes('engines-reject')) throw new Error('没报 engines-reject：' + codes.join(','));
  if (!codes.includes('peer-reject')) throw new Error('没报 peer-reject：' + codes.join(','));
  // 装配一致性：清单登记了没装 / 装了没登记，两种都要抓
  if (!codes.includes('bundle-not-installed')) throw new Error('没报 bundle-not-installed：' + codes.join(','));
  if (!codes.includes('bundle-not-registered')) throw new Error('没报 bundle-not-registered：' + codes.join(','));
  // 补丁声明的上游版本与实际安装不符
  if (!codes.includes('patch-for-drift')) throw new Error('没报 patch-for-drift：' + codes.join(','));
  if (out.blockers !== 3) throw new Error('blocker 应为 3（engines/peer/bundle-not-installed），实际 ' + out.blockers);
  return `blocker=${out.blockers} codes=${codes.join(',')}`;
});

// ---- 明确跳过 -----------------------------------------------------------

console.log('  SKIP  watchPatches           会阻塞，不跑');
console.log('  SKIP  restorePatches         会改动真实文件，不跑');

// ---- 结果 ---------------------------------------------------------------

console.log('');
console.log(`通过 ${pass} 项，失败 ${fail} 项`);

if (fail > 0) {
  console.log('');
  console.log('失败明细：');
  for (const f of failures) console.log(`  ${f.name}: ${f.error}`);
  process.exit(1);
}

console.log('全部通过。');
