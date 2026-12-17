# 补丁工具（dsh-patchkit）

给那些**只发布预编译 `client.js`** 的 DSH 插件做界面本地化。

## 解决什么

有些插件的 UI 字符串硬编码在预编译的浏览器 bundle 里，locale 注册也编译在内——没有 locale 资源、没有配置接缝可以覆盖。唯一能动的是**已安装的那个文件本身**，而插件下次更新就会把它冲掉。

本工具把这些编辑集中成纯数据、更新后重放、上游变了就**拒绝猜测**（只报 `missing`，不乱打）。

## 工具

| 工具 | 作用 |
|---|---|
| `patch_list` | 列出所有补丁及其安装状态 |
| `patch_apply` | 应用补丁（幂等；`find` 对不上就报 missing，不猜） |
| `patch_register` | 注册新补丁（写入补丁目录） |
| `patch_restore` | 从备份回滚（单个或全部） |
| `patch_scan_ui` | 列出浏览器界面仍是纯英文的插件（无 zh locale、client bundle 无 CJK） |
| `patch_extract_strings` | 从某个 client bundle 里提取候选 UI 字符串（key + 原文） |
| `patch_draft` | 把一组替换写成**草稿**，落在 `patches/drafts/`，不会自动应用 |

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
