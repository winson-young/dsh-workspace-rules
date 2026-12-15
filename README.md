<div align="center">

<img src="https://raw.githubusercontent.com/winson-young/dsh-workspace-rules/main/icon.svg" width="88" height="88" alt="dsh-workspace-rules">

# dsh-workspace-rules

在 DeepSeek Harness 里按项目管理规则，让新会话自动加载。

简体中文 | [English](<README.en.md>)

[![npm version](https://img.shields.io/npm/v/dsh-workspace-rules?style=flat-square&label=npm&color=cb3837)](https://www.npmjs.com/package/dsh-workspace-rules)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](<LICENSE>)
[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

</div>

[安装与更新](#安装与更新) · [隐藏与恢复规则](#隐藏与恢复规则) · [管理规则](#管理规则) · [待确认的规则](#待确认的规则) · [限制与兼容性](#限制与兼容性) · [更新日志](<CHANGELOG.md>)

## 安装与更新

### DSH 桌面版

- **安装**时打开 **插件 → 插件市场**，搜索 `dsh-workspace-rules` 并安装。也可以在 **插件 → 添加插件** 里输入包名。
- **更新**时打开桌面端插件市场的 **已安装** 页，找到 `dsh-workspace-rules`。有新版本时点击该插件的 **更新** 按钮，按界面提示完成。若市场打开了桌面端的插件管理页，在该页面完成更新。

### CLI 管理的配置

```bash
dsh plugin --profile web add dsh-workspace-rules
```

把 `web` 换成目标 profile 名，安装后按宿主提示重启。`desktop` 由桌面应用管理，请在应用内安装和更新。

<details>
<summary>从 GitHub 安装或链接本地源码</summary>

```bash
dsh plugin --profile web add github:winson-young/dsh-workspace-rules
dsh plugin --profile web add link:D:/Projects/dsh-workspace-rules
```

GitHub 源码可能比 npm 发布版更新。本地开发用 `link:` 链接工作目录。`file:` 安装的是副本，后续源码改动需要重新安装。

</details>

## 隐藏与恢复规则

打开 **设置 → 工作区规则**，选中工作区，在 **规则内容** 卡片里找逐条输入框。右上角显示 **直接编辑 Markdown** 时，当前已经是逐条编辑。

1. **暂时停用**一条规则时，勾选该条右侧的 **隐藏**，然后点 **保存**。新会话将跳过该文件里的这条规则。**×** 会删除条目，暂时停用时请用 **隐藏**。
2. **恢复**时，在同一工作区和写入模式中取消勾选 **隐藏**，再点 **保存**。新会话会再次加载它。

隐藏条目仍可在条目编辑器里看到，保存在本机的 DSH 数据目录中，按工作区和写入目标分别管理。开启 **同步到项目** 时，隐藏并保存也会把该条从共享文件 `CLAUDE.md` 移除。团队拉取这项改动后，也会从共享文件里移除这条规则。当前会话可能仍按已经读到的旧规则工作。

![工作区规则编辑器的示例规则和隐藏勾选框](<docs/screenshots/rules-editor.png>)

*条目编辑器截图使用了示例规则。*

## 管理规则

在 **设置 → 工作区规则** 选中项目，选定写入目标，按一条一个输入框填写，再点 **保存**。<kbd>Enter</kbd> 在当前条目下方新增一条，**↑ / ↓** 调整顺序，**×** 删除，空条目会在保存时略过。

| 规则用途 | 设置 | 写入文件 |
| --- | --- | --- |
| 留在这台机器上 | 关闭 **同步到项目**（默认） | `CLAUDE.local.md` |
| 与团队共享 | 打开 **同步到项目**，并提交规则文件 | `CLAUDE.md` |

标题、说明段落和代码块保留在 Markdown 文件里，可点 **直接编辑 Markdown** 修改。遇到嵌套列表、分组标题或缩进续行等复杂结构，面板会说明原因并自动切到文本编辑。隐藏与恢复在条目编辑器中操作。

## 待确认的规则

在会话里说「记到项目规则里」，助手可以把约定交到 **待确认的规则**。打开 **自动收集规则** 后，助手也可以主动提交候选。该开关默认关闭，设置对所有项目通用。

- **加入**把候选放到条目编辑器里，点 **保存**才写入规则文件。文本编辑模式下需先切回条目编辑。
- **忽略**移除当前候选，**全部忽略**经确认后清空列表。

每个工作区最多保留最新 8 条候选。候选保存在 `$DSH_HOME/workspace-rules/pending/`。

![待确认区的示例规则与加入、忽略操作](<docs/screenshots/pending-review.png>)

*待确认区截图使用了示例规则。*

## 限制与兼容性

- **规则由 DSH 加载。** DSH 的内置加载器按目录链读取指令文件。同一目录里的 `CLAUDE.local.md` 和 `CLAUDE.md` 都可以被读取，面板分别编辑。`AGENTS.md` 和 `AGENTS.local.md` 仅在诊断中显示存在状态。同一工作区的会话共享规则。必须强制执行的规范请交给 lint 或 CI。
- **Git 检查在保存时进行。** 在 Git 仓库中，保存本机规则时会尝试把 `CLAUDE.local.md` 加到本地的 `.git/info/exclude`。文件已被 Git 跟踪时，插件会拒绝保存。工作区不属于 Git 仓库时，面板会警告并允许保存。共享模式会提醒你检查被忽略的 `CLAUDE.md`。
- **加载诊断和备份。** 面板可比对会话加载的规则与磁盘内容，并显示文件加载链与 Git 忽略状态。覆盖前的旧内容备份在 `$DSH_HOME/backups/workspace-rules/`。
- **兼容范围。** DSH `>=0.2.1-rc.5 <0.3.0-0`，以及 `0.3.0` 的所有预发布版本与正式版。此前已验证 `0.2.1-rc.5` 和 `0.2.2-rc.1` 的插件接口。`0.3.0-alpha.1`、`0.3.0-rc.1` 和 `0.3.0-rc.2` 均通过链接安装和 Web 配置加载检查。插件要求 Node.js `>= 20`，无需构建，运行时无额外依赖。

## 许可证

[MIT](<LICENSE>)
