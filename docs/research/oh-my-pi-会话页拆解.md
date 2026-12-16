# oh-my-pi 会话页面拆解

> 分析基线：`can1357/oh-my-pi` commit `596d0b19`，本地只读镜像 `.workbuddy/tmp/oh-my-pi/`。
> 对应实现：`lib/omp-symbols.js`、`lib/themes.js` 的 `oh-my-pi` 主题、`lib/ui.js` 的 user bubble / footer / tool icon。

## 一、会话页的骨架

omp 的交互壳子在 `packages/coding-agent/src/ui/shell/shell.ts`：一个 surface 分成
`main`（transcript）和 `dock`（composer 区域），没有固定在顶部的 header，也没有常驻侧栏。
终端里看到的一屏就是：

1. **Transcript**：逐块追加的 `omp.user` / `omp.assistant` / `omp.tool.<name>` / `omp.note` 等。
2. **Dock**：composer 的 `band` 形状（默认）——顶上一条状态带，下面是 `╰─ ` 引出的输入行。
3. 状态行不是底部 status row，而是 `omp.status` 的 **top-band**（`composer.shape` 默认
   `band` → `statusAttachment: "top-band"`）。

`packages/coding-agent/src/modes/settings.ts:148` 的 `composer.shape` 默认值是 `band`；
`packages/coding-agent/src/ui/styles/composer/shapes.ts:247` 的 band 定义：

- `top(cx)`：整条 `omp.status` 的状态带（powerline-thin 分隔，默认 preset 见下）。
- `row(cx)`：`╰─ ` gutter + 文本。
- 无边框、无填充。

默认 status line preset（`packages/coding-agent/src/modes/view-model/status-line/presets.ts:6`）：
`pi, vim, model, mode, collab, stream, path, git, pr, context_pct, cost` + 右侧 `session_name`，
`separator: "powerline-thin"`（unicode preset 的 `sep.powerlineThinLeft` 是 `>`）。

## 二、消息的终端画法

### 用户消息 `omp.user`（`ui/styles/messages/user.ts`）

- **填满 `userMessageBg`** 的卡片，不是描边框：正文上下各留一空行（也是填充色），左右各内缩 1 格。
- 正文用 `userMessageText`（`dark` 主题里是空 → 终端默认，实为前景色）。
- 附加图片画在气泡下方；live-steering 标记 `*` 在顶部填充行左、reaction 在右。
- 没有左边框。旧式 OpenCode 的蓝色左竖线在这里不存在。

### 助手消息 `omp.assistant`（`ui/styles/messages/assistant.ts`）

- Markdown 标准缩进，正文 `assistantMessageText`（未设置即默认前景）。
- 思考块：斜体 `thinkingText`，流式时 `✻ Thinking` 脉冲帧是
  `PULSE_FRAMES = ["✻","✼","❉","❊","✺","✹","✸","✶"]`，帧 150ms。
- **本轮 usage 脚注**：`theme.symbols.symbol("icon.time")`（`⏱`，accent 色）+ 其后的文字用 dim。
  就贴在回复下方，没有 `▣` 那种方块。
- 错误行 `Error: …` 用 `error` 色，悬垂下续。

### 工具块

- 每个工具一种 `theme.symbols.symbol("tool.<name>")` 的标题符：bash `❯`、edit/write `✎`、
  webSearch `⌕`、todo `☑`、task `⇶`、review `◉`、goal `◎`、ask `?`。
- bash 是**圆角框**：顶边带标题，框内命令（dim `$ ` 前缀）+ Output 段，底边放时长/退出码。
- 状态图标 `statusIcon`：`status.success` `✔`、`status.error` `✘`、`status.warning` `⚠`、
  `status.running` `⟳`、`pending` `⏳`。

## 三、符号表与颜色（data files）

`packages/tui/src/theme/data/symbols.json` → `presets.unicode` 是默认的 symbol preset
（`symbolPreset` 默认 `unicode`）。本次复刻用到的字样：

| key | glyph |
| --- | --- |
| `icon.omp`（品牌） | `π` |
| `tool.bash` | `❯` |
| `tool.write` / `tool.edit` | `✎` |
| `tool.webSearch` | `⌕` |
| `tool.todo` / `checkbox.checked` | `☑` |
| `checkbox.unchecked` | `☐` |
| `status.success` / `status.error` | `✔` / `✘` |
| `icon.time` | `⏱` |
| `context.content` | `⛁` |

`packages/tui/src/theme/data/dark.json` 的 `terminal` 段：
`background #18181e`、`foreground #d4d4d4`、`chrome #121212`、`widget #1e1e24`；
`vars.accent #febc38`、`cyan #4ca1ff`、`green #89d281`、`red #ff5c61`、`yellow #e1d22a`、
`userMsgBg #221d1a`、`selectedBg #292d36`。`mdHeading #febc38`、`mdCode #e0b7ff`、
`mdCodeBlock #98dbff`、`syntaxKeyword #569CD6` 等取 `colors` 段。整套色在
`lib/themes.js` 的 `oh-my-pi` 主题里（`userMessageBg: 221d1a`）。

## 四、落到 dsh-oc-tui 的映射（本次改动）

- `lib/omp-symbols.js`：上面这张表的最小集合 + `ompToolIcon(name)`。
- `lib/themes.js`：新增 `oh-my-pi` 内置主题（THEME_IDS 第 6 个），原主题全部保留；
  `DEFAULT_THEME` 仍是 `deepseek`。
- `lib/ui.js`：用户消息改 `userBubble`（userMessageBg 填充、上下填充行、左右内缩 1）；
  助手 footer 的 `▣` → `⏱`；工具标题符换 omp 的 `❯/✎/⌕/☑` 等；todo 未选框 `□` → `☐`；
  顶栏品牌符 `◈` → `π`；统计条 `▤` → `⛁`；图片占位 `🖼` → `▧`。
- `lib/screenshot.js`：截图 SVG 的 font stack 改为 SC 序（见下）并给 `<svg>` 加
  `xml:lang="zh-CN" lang="zh-CN"`。
