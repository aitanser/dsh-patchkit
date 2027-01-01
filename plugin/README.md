# dsh-patchkit

> Patch installed DSH plugins that are otherwise unchangeable — **localize a UI that hardcodes its strings, or keep a plugin running after a DSH upgrade while its author catches up.**
>
> 给装了却改不动的 DSH 插件打补丁：**上游不提供本地化接缝、或 DSH 升级后它还没跟上时，唯一剩下的手段是改已安装的文件。**

---

## 它修好了什么

这不是一个抽象的工具介绍，下面是它实际解决过的两个问题。

### 用例一：面板上写着 `skill.candidates`，不是「候选技能」

**症状**：`dsh-aiignore` 的面板顶部显示 `skill.candidates`、`review.empty` 这类 key 名，而不是中文。

**原因**：插件**自带**中文字典，但 locale 注册在同一作用域里执行了两次，第二次把第一次的 `translate` 绑定覆盖掉了。绑不上就回退到 key 名——于是整块界面变成变量名。

**上游不管**：这是预编译的浏览器 bundle，没有 locale 资源文件、没有配置接缝，改不了。

**补丁做了什么**：两处替换，**一个中文字都不涉及**。

```json
{ "id": "translate-fallback", "find": "    let translate = (key) => key;…", "replace": "…" },
{ "id": "locale-scope",      "find": "        try {\n          if (ctx.locale && …", "replace": "…" }
```

第一处让翻译失败时回退到本包字典而不是 key；第二处把 locale 注册挂到 `ctx.effect` 上，让重复加载不再互相覆盖。

**结果**：面板显示中文。

### 用例二：MemSearch 面板整个是英文

**症状**：`@zilliz/memsearch-dsh` 的面板全是英文——`Loading skill candidates…`、`Review`、`Collapse`、`Refresh`。

**原因**：更简单——**文案直接硬编码在 bundle 里**，上游就没打算做多语言。

**补丁做了什么**：29 处字符串替换，纯文案。

```json
{ "find": "'Loading skill candidates…'", "replace": "'正在加载候选技能…'" },
{ "find": "open[0] ? 'Collapse' : 'Review'),", "replace": "open[0] ? '收起' : '查看')," }
```

**结果**：面板中文化。

### 用例三：DSH 升到 0.4 之后，插件整个失灵

**症状**：`dsh-aiignore` 找不到工作区目录，`dsh-notify-plugin` 的通知列表为空，`@nanmicoder/dsh-agent-teams` 的帮助中心直接抛错。

**原因**：DSH 0.4 移除了 `Workspace.path`——主目录搬进了 workspace 的 `environments` 表，记录里只剩 `defaultEnvironmentId`。这几个插件仍在读 `workspace.path`，拿到 `undefined`，后面 `fs.statSync(undefined)` 就炸。

**上游不管**：作者还没跟到 0.4，而报错信息（`path must be of type string`）不会告诉你是宿主改了结构。

**补丁做了什么**：在插件内部补一个 `workspaceDirectoryOf(workspace)`，从 `environments` 表把目录解出来，替掉所有 `.path` 读法。`dsh-aiignore` 一处、`dsh-notify-plugin` 一处、`dsh-agent-teams` 四处。

**结果**：三个插件在 0.4.0-rc.1 上恢复运行，不必等作者发版，也不必回滚宿主。

> 这类补丁只改**取目录的方式**，不碰插件业务逻辑。等作者发了正式适配版，在 `patch_list` 里停用对应补丁即可。

---

## 0.1.5 变了什么

- **体检多了三根探针**：`dsh.profile.bundles` 与 `node_modules` 的互相核对（`bundle-not-installed` / `bundle-not-registered`），以及补丁 `for` 声明与实装版本的比对（`patch-for-drift`）。前两者覆盖「管理器更新到一半失败、留下半移除状态」这种静默故障，后者覆盖「上游升版后补丁该复核了」。
- **补丁支持 `for` 字段**：写明按哪一版上游写的，升级时自动提示复核。存量补丁不写也能用。
- **`auto.ps1` 不再写死本机路径**：node 按 `DSH_NODE` → `PATH` → 两处常见安装位置的顺序解析，因此换机器、换用户名都能直接跑。
- **故意没做**：「`cordis.patch.yml` 里是否重复挂载了同一个 bundle」。patch 里的 `- id: x / name: y` 既可能是新增 insert，也可能是对已存在条目的字段覆盖（改 config 就是这个形态），纯文本分不开；实测在本机 profile 上会把 `dsh-better-sidebar` 的正常覆盖误报成双挂载。**一条会误报的检查比没有检查更坏**，所以这一项留给人看。

## 什么时候用得上

| 你的情况 | 能用 |
|---|---|
| **DSH 升级后某插件报错 / 功能失灵，作者还没适配** | ✅ 见上方用例三 |
| 某插件界面是英文，且它没有 locale 资源文件 | ✅ |
| 某插件界面显示的是 key 名 / 变量名，而不是文案 | ✅ 而且这往往只能这么修 |
| 某插件有逻辑缺陷，但上游长时间不修 | ✅ |
| 环境离线，不能依赖运行时翻译 | ✅ |
| 只是想看文档、不想改任何东西 | ✅ `patch_list` 是只读的 |

**用不上的情况**：

| 你的情况 | 该用什么 |
|---|---|
| 想让**整个界面**变中文 | 用运行时翻译插件（如 `dsh-translate`） |
| 插件本身有 locale 资源，只是没加载 | 先去插件设置里看语言选项 |
| 上游愿意修 | 提 issue 比打补丁好 |

**和运行时翻译的区别**：

| | 本工具（文件补丁） | 运行时翻译（如 dsh-translate） |
|---|---|---|
| 时机 | 构建时一次性写死 | 每次渲染时翻 |
| 持久性 | 改了文件，**卸载后仍在** | 卸载即恢复 |
| 精确度 | 精确到某一句 | 全量，可能误翻 |
| 成本 | 一次性，之后零开销 | 每次渲染都翻 |
| 离线 | ✅ | ❌ 需要模型路由 |
| **能改逻辑** | ✅ | ❌ 只能翻文本 |
| **属性文案**（`title`/`placeholder`） | ✅ 能改 | ❌ 通常不覆盖 |

---

## 补丁长什么样

**补丁是纯数据**，落在 `~/.dsh/patchkit/patches/<id>.json`：

```json
{
  "id": "memsearch-zh",
  "label": "MemSearch 面板中文化",
  "order": 10,
  "target": "node_modules/@zilliz/memsearch-dsh/client.js",
  "needsRestart": false,
  "edits": [
    { "id": "loading", "find": "'Loading skill candidates…'", "replace": "'正在加载候选技能…'" }
  ]
}
```

**加一个补丁 = 丢一个 JSON 文件进去**。定时任务、watcher、DSH 插件三者自动拾取，不需要改任何代码。

**`target` 是相对 profile 的路径**，不写绝对路径——换个 profile 不用改补丁。

### 补丁的 `for` 字段：写明它按哪一版上游写的

补丁靠**精确字符串**替换，上游一改文案就失配。加一个 `for` 字段，补丁自己就能说明「我是按哪一版写的」：

```json
{
  "id": "aiignore-locale",
  "label": "AIignore 面板本地化修复",
  "for": "dsh-aiignore@0.38.3",
  "target": "node_modules/dsh-aiignore/client.js",
  "edits": [ ... ]
}
```

- 写精确版本（`dsh-aiignore@0.38.3`）表示「只在这一版上验证过」；实际装的版本不同时，`patch_doctor` 会给一条 `patch-for-drift` warn，提醒你复核。
- 确认过新版仍然适用，就把 `for` 改成当前版本，免得每次体检都提。
- 也接受范围写法（`>=0.38.3`、`^0.38.0`）。
- 不写 `for` 就不检查——**存量补丁不必改**，新写的建议都带上。

这条的价值在升级那一刻：`patch_doctor` 会直接告诉你「哪几条补丁是按旧版写的」，而不是等界面又变回英文才发现。

---

## 怎么用

### 查看现有补丁

```
patch_list
```

### 确认装的是哪一份

```
patch_versions            # 本地身份 + GitHub 最新版对比
patch_versions { "offline": true }   # 只报本地，不联网
patch_versions
```

**为什么需要这个工具**：本插件的依赖是固定地址
`releases/latest/download/dsh-patchkit.tgz`。发布新版后地址不变、内容变了，
而 `pnpm-lock.yaml` 里记的 `version` 也是这同一个 URL、没有内容哈希——
于是 pnpm 认为「已满足」，跳过下载。结果是**装了新版却仍是旧版**，而且
从外面看不出来。这不是 pnpm 的 bug，是固定 URL 依赖的固有代价：
内容不可寻址，版本就不可知。

它报告三样东西：

| 字段 | 含义 |
| --- | --- |
| `version` | 包内 `package.json` 的版本 |
| `contentDigest` | 对实际发货文件（`index.js`、`patchkit.mjs`、`patches/*.json`）算的 sha256 前 16 位。**同版本号但内容不同时，它也会变** |
| `status` | `current` / `stale` / `unknown`（GitHub 不可达）/ `local-only`（`offline: true`） |

`status` 为 `stale` 时，`hint` 会给出该执行的重装命令。要点是**必须强制重装**，
普通 `pnpm install` 不会动它：

```
pnpm install --force
# 或
rm -rf node_modules/dsh-patchkit && pnpm install
```

然后重启 DSH。报问题时附上 `contentDigest`，维护者就能确认你装的是哪一份，
不用再靠版本号猜。

#### `status` 报 `unknown` 怎么办

`unknown` 只表示**查不到**，不代表已是最新。两种常见原因：

1. **本机证书链不被 Node 信任**。私有 CA 或企业代理环境下，Node 内置 CA 不认系统
   证书，`fetch` 会抛 `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`。工具会自动回退到 `gh`
   CLI（它有自己的 TLS 栈）；`gh` 也没装或没登录时，结果仍是 `unknown`。
2. **网络不通**：离线、代理未生效、DNS 解析失败。

排查三步：

```sh
# 1. 直连能不能通
node -e "fetch('https://api.github.com/repos/aitanser/dsh-patchkit/releases/latest').then(r=>console.log(r.status)).catch(e=>console.log(e.cause?.code))"

# 2. 加系统 CA 再试
node --use-system-ca -e "…同上…"

# 3. gh 是否可用
gh api repos/aitanser/dsh-patchkit/releases/latest --jq .tag_name
```

若第 2 步能通，就是 CA 问题：用 `NODE_OPTIONS=--use-system-ca` 启动 DSH，或确保
`gh` 已完成 `gh auth login`——工具会自己走回退，不需要改任何配置。

### 体检：装了但不生效

插件装了、插件页也显示，但功能没出现、左栏没图标？先跑一次体检：

```
patch_doctor
```

它会扫 profile 里所有带 `cordis.patch.yml` 或 `dsh` 清单字段的包，报八类问题，每条附一行修法：

- `cordis.patch.yml` 里插入的模块名在 profile 里**解析不到** —— 最常见的是写了裸名，而包名带 scope（`dsh-trash` vs `@aitanser/dsh-trash`）。症状是装配 `failed to import`，插件行不激活。
- `client.js` 里 `__ModuleLoader__.load({ id })` 与包名不一致 —— 加载器判定未注册后会重试，第二次撞 `duplicate factory registration`，界面元素不出现。
- 同一个包被装成**两条路径**（裸名别名 / junction）—— icon 校验会报 `must remain inside its package directory`。
- `engines.dsh` 不接受当前 DSH 版本 —— 启动时整条 bundle 被跳过。
- **没写 `engines.dsh`、却用 `peerDependencies` 把 `@deepseek-ai/dsh-*` 钉成精确版本** —— 宿主一升级，peer 就不满足，同样整条拒载。官方 `dsh-subagent-claude-code`、`dsh-subagent-codex` 就是这样。这一类只能靠版本比对发现：装的是官方包，没人会想到去查 peer。

后三类是**清单对清单**的检查（0.1.5 新增）。单看任何一个包都正常，只有拿清单互相对照才看得出来：

- **`dsh.profile.bundles` 登记了、`node_modules` 里却没有**（`bundle-not-installed`，blocker）—— 装配时解析不到，整条被跳过。官方包（`@deepseek-ai/*`）由宿主安装目录提供，不在 profile 里是正常的，所以这一类只看第三方包。
- **装了、`dependencies` 里也有、自带 bundle 补丁，却不在 `dsh.profile.bundles` 里**（`bundle-not-registered`，warn）—— 这是**半移除**状态：管理器更新插件时先把清单条目摘掉、再去删包，第二步失败就停在这里。插件页看起来一切正常，重启后整条不装配，而且不报错。
- **补丁声明的上游版本与实际安装不符**（`patch-for-drift`，warn）—— 见下面「补丁的 `for` 字段」。

注意：bundle 里插入的 name 与包名不同**本身是合法的**（官方 `dsh-experimental-inspector-profile` 插的就是另一个包），所以判据是「能否解析到」，不是「是否同名」。

### 升级 DSH 之前先跑什么

第 4、5 两类检查要用到**当前宿主版本**。宿主不一定导出 `DSH_VERSION`（实测 `0.4.0-rc.2` 就没有），所以工具会退一步读 `DSH_INSTALL_DIR` 里 `@deepseek-ai/dsh` 的 `package.json`。两处都拿不到时，体检表里会出现一条 `dsh-version-unknown`——**那不是可忽略的提示**，而是「版本未知，这两项其实没查」，升级前必须让它消失。

升级前建议按这个顺序：

```
patch_doctor     # 有没有会被拒载的包（blocker 就是升级后一定少功能的那几个）
patch_list       # drift 是不是 clean；upstream 若已发新版，补丁可能要重写
patch_apply      # 装完新版之后再跑一次，把本地化打回去
```

`blocker` 那条如果是**官方包**（`@deepseek-ai/dsh-*`），修法是升级到与宿主同版本；如果是第三方包，先看去不去得了上游仓库，不然只能等。

另外 `patch_list` 的每条补丁现在带 `drift` 字段：`clean` 表示补丁还在位，`drifted` 表示上游重装已把文件覆盖 —— 这时别直接重放，先确认上游是不是换了实现。

### 应用

```
patch_apply          # 应用全部
patch_apply { "id": "memsearch-zh" }   # 只应用一个
patch_apply { "dry": true }            # 只看会改什么，不写盘
```

**幂等**：已经应用过的补齐返回 `already`，不会重复写入。

### 回滚

```
patch_restore { "id": "memsearch-zh" }   # 回滚一个
patch_restore { "all": true }            # 全部回滚
```

回滚用**打补丁前的原始副本**（保存在 `~/.dsh/patchkit/state/backup/`）。

### 写新补丁

**手工**：`patch_register`，直接给出 `find`/`replace`。

**半自动**（草稿模式）：

```
patch_scan_ui            → 列出界面还是英文的插件
patch_extract_strings    → 从目标 bundle 提取候选文案
（agent 翻译所选条目）
patch_draft              → 写成草稿，落在 patches/drafts/
（人审阅、修改）
patch_register           → 提升为正式补丁
```

**草稿永远不会被自动应用**：`loadPatches()` 只读 `patches/*.json`，不递归子目录。

---

## 安全边界

| 机制 | 说明 |
|---|---|
| **上游变了就拒绝** | `find` 字符串对不上时报 `missing`，**不做“尽力匹配”**。静默改错比报错危险得多 |
| **写前留原始副本** | 每份补丁第一次应用时，把目标文件拷到 `state/backup/` |
| **只接受相对 target** | 补丁的 `target` 必须在 profile 内，写绝对路径或 `..` 会被拒 |
| **干跑** | `patch_apply { dry: true }` 只回报会改什么，不写盘 |
| **补丁是数据，不是代码** | 没有 eval、没有脚本，只做精确字符串替换 |

**它改的是已安装文件**——这一点必须清楚。插件更新会覆盖你的改动，所以需要重放（watcher 或定时任务）。

---

## 已知限制

| 限制 | 说明 |
|---|---|
| **依赖文件的当前形态** | 上游改一个字，对应补丁就 `missing`。这是设计选择，不是缺陷 |
| 需要重放 | 插件更新后要重新 `patch_apply`（或由 watcher 自动做） |
| 只处理文本替换 | 不能注入逻辑、不能改结构 |
| 提取是启发式的 | `patch_extract_strings` 只认「多语言字典对象」形态，复杂结构提取不到时手写更快 |
| 仅测试于 Windows | macOS / Linux 未验证 |
| **包名必须与 `cordis.patch.yml` 一致** | bundle 的 `cordis.patch.yml` 里 `name` 是装配时 `import` 的模块名，必须等于 `package.json` 的 `name`。写成裸名 `dsh-patchkit` 而包名是 `@aitanser/dsh-patchkit`，装完就是 `failed to import: Cannot find package 'dsh-patchkit'`：那一行不激活，插件页也看不到它。0.1.2 起两者统一为带 scope 的包名 |

---

## 开发

```
plugin/
├── index.js        host 半，7 个工具
├── patchkit.mjs    12 个导出：补丁读写、应用、回滚、扫描、提取
├── tools/smoke.mjs 冒烟测试（对每个导出真调一次）
├── locale/          详情页标题与描述
├── docs/DETAIL.md   详情页正文
└── assets/icon.png
```

**改完代码必须跑冒烟**：

```powershell
node tools/smoke.mjs
```

`node --check` 只验语法，缺导入、缺常量、调用签名不匹配这三类它都查不出来。

---

## 许可

Apache-2.0 —— 见 [LICENSE](./LICENSE)。

简单说：可以自由使用、修改、分发（含商业用途），需保留版权与许可声明；提供明确专利授权；不提供任何担保。
