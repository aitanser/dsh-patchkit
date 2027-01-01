# 补丁工具（dsh-patchkit）

给那些**只发布预编译 `client.js`** 的 DSH 插件做界面本地化。

## 解决什么

有些插件的 UI 字符串硬编码在预编译的浏览器 bundle 里，locale 注册也编译在内——没有 locale 资源、没有配置接缝可以覆盖。唯一能动的是**已安装的那个文件本身**，而插件下次更新就会把它冲掉。

本工具把这些编辑集中成纯数据、更新后重放、上游变了就**拒绝猜测**（只报 `missing`，不乱打）。

## 工具

| 工具 | 作用 |
|---|---|
| `patch_list` | 列出所有补丁及其安装状态（含 `drift`：补丁是否还在位） |
| `patch_doctor` | 体检已装 DSH 插件：patch 名解析不到、client id 与包名不一致、同一包多路径、engines 拒绝当前版本 |
| `patch_apply` | 应用补丁（幂等；`find` 对不上就报 missing，不猜） |
| `patch_register` | 注册新补丁（写入补丁目录） |
| `patch_restore` | 从备份回滚（单个或全部） |
| `patch_scan_ui` | 列出浏览器界面仍是纯英文的插件（无 zh locale、client bundle 无 CJK） |
| `patch_extract_strings` | 从某个 client bundle 里提取候选 UI 字符串（key + 原文） |
| `patch_draft` | 把一组替换写成**草稿**，落在 `patches/drafts/`，不会自动应用 |

## 装载体检：doctor

DSH 里「装了但不生效」几乎都是**静默失败** —— 插件页看着正常，就是不工作，也没有报错。`patch_doctor` 把这几种情况做成一次可重复的检查：

| code | 判定 | 典型症状 |
|---|---|---|
| `patch-name-unresolved` | `cordis.patch.yml` 里 `insert[].name` 在 profile 的 `node_modules` 里解析不到 | 装配 `failed to import`，插件行不激活，插件页看不到 |
| `client-id-mismatch` | `client.js` 里 `__ModuleLoader__.load({ id })` 与包名不同 | 加载器判定未注册并重试，撞 `duplicate factory registration`，左栏图标不出现 |
| `duplicate-path` | 同一个包在 `node_modules` 下有多条路径（裸名别名 / junction） | icon 校验报 `must remain inside its package directory`，并可能重复注册 |
| `engines-reject` | `engines.dsh` 不接受当前版本 | 启动时整条 bundle 被跳过 |

有一处容易误判：**bundle 插入的 name 与包名不同是合法的**（官方 `dsh-experimental-inspector-profile` 插的就是 `dsh-experimental-inspector`）。所以判据不是「名字是否相同」，而是「这个名字能不能在 profile 里解析到」。同理，`duplicate-path` 也可能是两个作者的同名包，报告里会列出两条完整路径供人判断。

`engines.dsh` 的比较是极简实现：只认 `||` 分组与 `>= > <= < =`、裸版本号；`^ ~ *` 这类写法会报成 `engines-unparsed`（无法自动比较），而不是猜一个结论。

## 补丁漂移：drift

`patch_list` 的每条补丁多一个 `drift` 字段，来自 `state/applied.json` 里记录的 `lastSha`：

| 值 | 含义 |
|---|---|
| `clean` | 当前内容与上次应用后一致，补丁在位 |
| `drifted` | 文件变了 —— 上游重装覆盖了它，或有人手工改过 |
| `missing` | 目标文件不存在 |
| `untracked` | 没有应用记录（从未跑过，或 state 被清） |

看到 `drifted` 别直接 `patch_apply`：先确认上游是不是换了实现，再决定用 `patch_extract_strings` 重新提取 `find` 串，还是重写这条补丁。

## 自动翻译：草稿模式

三个新工具串起来就是一条「发现 → 提取 → 起草 → 人工审 → 注册」的流程：

```
1. patch_scan_ui            找出界面还是英文的插件
2. patch_extract_strings    从目标 client bundle 提取候选文案
3. 由 agent 翻译所选条目
4. patch_draft              写成 patches/drafts/<id>.json
5. 人审阅、修改草稿
6. patch_register           把草稿提升为正式补丁
```

**草稿永远不会被自动应用**：`loadPatches()` 只读 `patches/*.json`，不递归子目录。草稿里带 `__draft: true`，方便识别。

**提取是启发式的**，只认这两种形态：

| 能提取 | 提取不到 |
|---|---|
| 多语言字典对象 `"key": "English text"` | 写成 `t('key')` 且字典在别处的 |
| 值含空格，或是「首字母大写 + 全小写」的单词 | 纯 camelCase / snake_case 标识符、URL、CSS 值 |

实测：`dsh-mobile` 的字典能正确提取 10/10 条真文案；`dsh-context` 提取 0 条（结构不同）。**提取不到时不要硬造补丁**，手写反而更快。

## 补丁格式

补丁是**纯数据**，放在补丁目录下的 `*.json`：

```json
{
  "id": "my-patch",
  "label": "面板中文化",
  "order": 10,
  "target": "node_modules/<pkg>/client.js",
  "needsRestart": false,
  "syntaxCheck": true,
  "edits": [
    { "id": "e1", "find": "原文精确片段", "replace": "替换后的片段" }
  ]
}
```

**加一个补丁 = 丢一个 JSON 文件**，不需要改代码。

## 数据目录

| 内容 | 位置 |
|---|---|
| 补丁定义 | `~/.dsh/patchkit/patches/` |
| 应用状态 | `~/.dsh/patchkit/state/applied.json` |
| 原始文件备份 | `~/.dsh/patchkit/state/backup/` |

可用环境变量 `DSH_PATCHKIT_DIR` 覆盖。**开发形态**（项目根存在 `patches/`）优先用本地目录，保持编辑习惯。

**为什么不在包目录里**：装进 `node_modules` 后，插件一更新会连目录一起覆盖，用户写的补丁和备份全丢。

## 已知限制

- `find` 是**精确字符串匹配**：上游改一个字符就失效。这是刻意的——宁可报错也不猜位置
- 补丁生效通常需要**重启**（client 半有 HMR，但 host 半没有）
- 不处理压缩后变量名重排的情况；那种改动没法用字符串匹配表达
- 自动翻译生成的是**草稿**，必须人工审阅后才能注册为正式补丁
- 体检里**不检查**「`cordis.patch.yml` 是否重复挂载同一个 bundle」：patch 里的 `- id: x / name: y` 既可能是新增 insert，也可能是对已存在条目的字段覆盖（改 config 就是这种形态），纯文本分不开。实测会把正常覆盖误报成双挂载，所以这一项留给人看
- 官方包（`@deepseek-ai/*`）由宿主安装目录提供，profile 的 `node_modules` 里可能没有，也不能靠文件系统枚举——所以「清单登记了但没装」这条只对第三方包生效

## 0.1.5 新增的体检项

`patch_doctor` 从五类扩到八类，新增三根探针，前两根是**清单对清单**、单看任何一个包都发现不了的：

| code | 级别 | 判据 |
|---|---|---|
| `bundle-not-installed` | blocker | `dsh.profile.bundles` 里有、profile 的 `node_modules` 里没有（只看第三方包） |
| `bundle-not-registered` | warn | 装了、在 `dependencies` 里、自带 bundle 补丁，却不在 `bundles` 清单里 —— **半移除**状态 |
| `patch-for-drift` | warn | 补丁 `for` 字段声明的上游版本与实际安装不符 |

`bundle-not-registered` 对应一次真实事故：插件页点更新时，管理器先把清单条目摘掉、再去删包，第二步失败就停在那里；插件页看起来一切正常，重启后整条不装配，且不报错。

补丁的 `for` 字段写法见 README「补丁的 `for` 字段」一节：写精确版本表示「只在这一版验证过」，复核通过后改成当前版本即可。
