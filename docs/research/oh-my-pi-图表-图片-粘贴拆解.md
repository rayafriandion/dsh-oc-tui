# oh-my-pi（omp）拆解：图表渲染 · 粘贴 · 图片显示

> 分析基线：`can1357/oh-my-pi` commit `596d0b19`（2026-12-16），MIT。
> 本地只读镜像（浅克隆）：`.workbuddy/tmp/oh-my-pi/`，下文的路径都相对它。
> 架构总纲：TS（Bun）负责会话 / 视图 / 交互（`packages/tui`、`packages/coding-agent`），
> 原生重活（Mermaid 排版、图像编解码、SIXEL、栅格化、剪贴板）在 Rust N-API 插件 `crates/natives`。

```
                       ┌───────────────────── packages/coding-agent ─────────────────────┐
 markdown 文本 ──────▶ │ transcript：table-chart / figure-markdown / mermaid fence        │
                       │   ├─ GFM 表格 → analyzeTable → planChart → buildChart → SVG      │
                       │   ├─ ```svg / 图表 SVG → prepareSvg(主题 token) → rasterizeSvg    │
                       │   └─ ```mermaid → 原生 renderMermaidAscii（纯文本图）             │
                       └───────────────┬───────────────────────────────┬─────────────────┘
                                       │ image 节点(blob,w,h)           │ text rows
                       ┌───────────────▼───────────────┐   ┌───────────▼─────────────────┐
 终端像素 ◀── frame ──│ TerminalImages（store.ts 628 行）│   │ Markdown 渲染器（rows）      │
 kitty/iTerm/SIXEL     │  预算/降级 · 行锚定 · 能力探测   │   └─────────────────────────────┘
                       └───────────────────────────────┘
 键盘/剪贴板 ─▶ tokenizer(bracketed paste + OSC 5522) ─▶ PasteEvent ─▶ InputController
               └ 系统剪贴板（arboard / CF_DIB）          └ 图片 → attachment chip
```

---

## 一、图表 / 图示渲染

omp 没有单一的「图表模块」，而是**三条互不复用的管线**，按载体分工：

| 载体 | 管线 | 产出 | 依赖终端图片协议？ |
|---|---|---|---|
| ```` ```mermaid ```` | Rust 原生布局 → Unicode/ANSI 文本图 | 文本行 | 否 |
| 回答里的数字表格 | 表格分析 → 规划 → SVG → 栅格化 | `image` 节点 | 是（Tern 终端直接收 SVG） |
| ```` ```svg ```` / `<img>` / `<iframe>` | 主题 token 替换 → 栅格化 / embed | `image` 节点 / 卡片 | 是 |
| LaTeX 数学、QR、火焰图 | 文本块 / 纯 TS 编码器 / Rust 生成 SVG | 文本行 / SVG | 视情况 |

### 1.1 Mermaid → 终端文本图（纯 Rust，进程内）

**入口**：`crates/natives/src/mermaid/mod.rs`（`render_mermaid_ascii` N-API 导出）；整个 `mermaid/` 约 1.45 万行 Rust。

- 按首行关键字分发 5 类：`flowchart/state`（`flowchart/`）、`sequenceDiagram`（`sequence/`）、`classDiagram`（`class/`）、`erDiagram`（`er/`）、`xychart-beta`（`xychart/`）；不识别的头一律当 flowchart。
- **Flowchart / state 管线**（`flowchart/mod.rs` 注释写得很清楚）：
  `parse → layering → grid placement → A* edge routing → canvas drawing`
  - `layering.rs`：最长路径分层，DFS 回边破环；同层 barycenter 扫描降交叉，子图成员保持连续；`slot` 跨轴松弛。
  - `grid.rs`：节点占逻辑网格上的 3×3 块、间距 4 格（中心格放节点，外圈挂边端点），按列宽/行高映射到画布。
  - `routing.rs` + `pathfinder.rs`：A* 寻路、正交/对角走向、避开节点；`bundling.rs` 把同起止子图、同风格、无边标签的平行边合并成束。
  - `draw.rs` + `shapes/`：9 种节点形状（矩形、圆角、菱形、六边形、圆形、体育场形、状态、特殊…），盒绘字符走 Unicode，`use_ascii` 时退化为 `+-|>`。
- **画布模型**（`canvas.rs` / `text.rs`）：列主序 cell 网格；宽字符（CJK、emoji）占 `lead + WIDE_PAD(U+0000)` 两个格并保证原子写入，宽度用 grapheme cluster 计算；`LABEL_SPACE` 占位后序列化回普通空格。角色画布 `RoleCanvas` 与字符画布平行，记录每格的语义角色。
- **上色**（`ansi.rs`）：`CharRole` 六类 `Text / Border / Line / Arrow / Corner / Junction` 映射主题色；`ColorMode`：`none / ansi16 / ansi256 / truecolor / html`，默认 `auto` 按终端环境探测。HTML 模式输出 `<span>`，给浏览器端复用。
- **其它图**：
  - `sequence/`：列式时间线（参与者列固定，消息行按声明顺序堆叠）。
  - `class/`、`er/`：UML 分隔舱 / 鸦爪记号，复用 `flowchart::draw` 的 `multi_box_size / stamp_multi_box`。
  - `xychart/`：60×20 字符绘图区，柱状/折线、分类或数值轴、配色取 `colors.rs`。

**TS 侧适配**：`packages/tui/src/text/markdown/mermaid.ts`

- 主题 → 选项：从 `theme.fgResolved()` 产生的 truecolor SGR 里反解出 hex（`foregroundHex`），填 `theme { fg, border, line, arrow, corner, junction }`；主题取不到颜色就 `colorMode: "none"`。
- **宽度自适应布局竞选**：先按作者方向渲染一次；flowchart/state 再强制另一方向（TD↔LR）各渲一次（`forcedDirections`，sequence/class/er/xychart 不适用）。选择规则：
  - 有能塞进当前宽度的 → 取行数最少 → 作者方向优先 → 最窄；
  - 都塞不下 → 取最窄 → 最矮 → 作者方向优先。
- **缓存**：模块级 LRU 256 项 / 4 MB（key = options JSON + `\0` + source）。
- **失败/流式回退**：`renderCode()`（`markdown/render.ts:882`）里只有 `lang === "mermaid"` 且 `options.mermaid !== false` 才尝试；`mermaidRows` 返回 `undefined` 就落回普通代码块高亮。`streamingFence()` 特意把 mermaid 排除在「逐行稳定流式」之外——围栏没闭合前按源码渲染，闭合后整块替换为图，避免逐字闪烁。

### 1.2 表格自动图表（`tui.autoGraph`）

把助手回答里的 GFM 数值表格自动变成一张 SVG 图，画在表格下方。设置档位：`off / always / smart`（`smart` 请 judge 模型裁决，文档注明 Tern 原生终端直接收 SVG 绘制）。

**1) 切段**：`packages/coding-agent/src/session/transcript/table-chart.ts`
- 用 markdown lexer 把回答切成 `markdown` 段与 `chart`（挂 `Tokens.Table`）段；链接引用定义在切段后给每段补回。
- 流式期间只对「最后一个 table 之后已经出现了别的块」的**已定稿前缀**做切分，结果记在 `settled` memo 里，下一帧按 `source.startsWith(settled.source)` 增量续算；定稿表之后的尾部一律先按 markdown 渲染。每张表的结果按 `table.raw` 缓存（上限 256）。

**2) 读表**：`packages/coding-agent/src/auto-graph/table-data.ts`（1860 行）
- 单元格是模型写的散文而不是 CSV：`~1,400`、`**4** ✅`、`17 (21.5%)`、`24–72 h`、`12 → 15`、`5/8`、`1m 56s`、`TIMEOUT`。
- `parseCell()` 归一成 `NumberCell { value, dim, unit, fit, approx, signed, emphasis, figure, to, upper, denominator, error, values }`；`dim` ∈ `count | percent | duration | bytes | currency | ratio | fraction | rate`。
- `analyzeTable()` 给每列定角色：`measure | label | temporal | sequence | index`，并保留状态（good/bad/warn/pending）、单调性等。

**3) 规划**：`packages/coding-agent/src/auto-graph/chart-plan.ts`（5787 行）
- `ChartKind` 共 **27 种**：`bar / paired / grouped / stacked / line / calendar / heatmap / multiples / scorecard / share / treemap / diverging / scatter / change / progress / timeline / waterfall / sankey / dots / range / slope / butterfly / bullet / ladder / histogram / stat`。
- `planChart()`：`guessShape` 猜形状 → `buildChart` 试画 → `worthCharting` 判断值不值得画 → 太短的表尝试 `statShape` 降级；不成立返回 `undefined`（表格保持原样）。带语义修正：`guessMeaning`（极性 higher/lower、目标列、基线列、参照行）、`tableTakeaways`（能当标题的「最醒目事实」，带 striking 判定）。
- `buildChart()` 组装 `ChartSpec`；含 `Infinity` 的 spec 直接丢弃（防止轴无限循环）。

**4) smart 模式**：`packages/coding-agent/src/auto-graph/planner.ts`
- 两轮 judge：
  1. `readingQuestions()` 读语义：哪列命名行、哪些数字是结果、更好的方向、分组/排序/参照行/焦点行、行的对手是行还是列；
  2. `candidateCharts()` 按读法生成所有合法候选图表，每个候选都渲染成一句「它实际会画出什么」的描述，再 `chartQuestions()` 让模型选一个或选 `none`，并生成标题。
- 有大量置信度阈值（`SHADING_CONFIDENCE 0.7`、`RANK_CONFIDENCE 0.6`、`REFERENCE_CONFIDENCE 0.8`、`PICK_MARGIN 0.02`…），带 `PICK_TIMEOUT_MS` 超时；失败或没 judge 时回退本地猜测。

**5) 画 SVG**：`packages/coding-agent/src/auto-graph/chart-svg.ts`（5963 行，单文件 26 个分支）
- `renderChartSvg(spec)` 纯函数输出独立 SVG：固定宽 720、`PAD=12`、标签 13px / 刻度 11px，圆角条、细网格、平滑折线 + 面积填充、点状图例、表头（标题 + 关键数字 accent 强调 + 副标题/编码说明 + 右对齐图例）、状态徽章、注解（band/referenceRule/callout）、round-step 刻度、按 dim 格式化数字，根节点带 `aria-label`。
- **颜色全部是 figure token**：`var(--fg)`、`var(--muted)`、`var(--border)`、`var(--accent)`、`var(--surface)`、`var(--c1)`…`var(--c6)`，背景透明。这样同一张 SVG 在任意主题下成立，也可以在 Tern 终端由终端自己解析 token 上色。

**6) 主题解析 + 栅格化**：`packages/coding-agent/src/ui/transcript/figures/svg.ts`
- `figurePalette(theme)`：按 OKLab 距离（`SERIES_MIN_DISTANCE 0.1`）从主题色键表里挑不重复的 6 个系列色，不够就从 24 个派生色相里补。
- `prepareSvg(svg, palette)`：正则替换所有 `var(--x)`，给根 `<svg>` 补 `color`、`font-family`、`xmlns`、`xlink`。
- `rasterizeFigure()`：调原生 `rasterizeSvg(bytes, 4096, maxHeight, cell.h / PX_PER_ROW, { widthPx: cell.w, heightPx: cell.h })`；`PX_PER_ROW = 16` 让 14 号字约等于终端一格；输出 PNG 调 `registerBlob()` 注册。
- 产物就是一个普通 `image` 节点（`<image blob role="omp.figure.chart" w h alt>`）→ 后续走第三章的图片管线。
- `SvgRaster` 支持**流式 SVG**：`closePartialSvg()` 扫描到最后一个完整标签并自动补齐未闭合元素；渲染进行中可反复重绘，失败保留上一张栅格；`rasterLabel()` 生成无图终端的替代文本。
- 行数约束：图表不少于 `CHART_MIN_ROWS = 3` 行；单张图最多占视口 80%（`figureMaxRows`）；内联图用 `holdSettle` 拖住 markdown 块定稿，直到栅格落地，避免回滚缓冲区先写入占位文本。

### 1.3 其它图形模块

- **LaTeX 数学**：`packages/tui/src/text/latex.ts` → 单行 Unicode 数学（希腊字母、上下标、分数、`\mathbb` 等字体、SGR 样式），`latex-block.ts` 做多行块（堆叠分数、根号屋顶、矩阵/分段函数拉伸括号、对齐）。纯文本，无图片协议依赖。
- **性能火焰图**：`crates/natives/src/prof/flamegraph.rs`，折叠栈 → 静态 SVG（`getWorkProfile()` 返回 `{ folded, summary, svg }`，SVG 失败软降级）。
- **QR 码**：`packages/coding-agent/src/ui/transcript/figures/qr.ts`，纯 TS ISO/IEC 18004 编码器（字节模式、自动选版本、自动挑最低惩罚 mask）。
- **HTML embed**：`figures/embed.tsx` 识别 `<img>` / `<iframe>` 块，流式尾部未闭合的标签用 `holdPartialEmbed` 先扣住不显示。

---

## 二、粘贴处理

omp 的粘贴是**两层叠加**：终端通用的 bracketed paste（兜底，所有终端），加上 OSC 5522 Enhanced Paste（富内容主通道，Kitty 等支持）。

### 2.1 驱动层：输入重组与 bracketed paste

`packages/tui/src/driver/input/tokenizer.ts`（流式 stdin 状态机）

- 分片重组 CSI / SS3 / OSC / DCS / APC；ESC 超时按 Escape 处理。
- **bracketed paste**：`#startPaste` → `#feedPaste` 累积直到 `CSI 201~`；带**超时看门狗**（默认 500 ms，应对丢失结束标记）、**字节上限**（默认 64 MiB，超限 `#pasteDrop` 丢弃正文直到结束标记）、`#pasteTimeout` 可配。
- 粘贴体里的特殊编码会被还原：`decodePasteControls` 处理 tmux + extended-keys 把控制字节重新编码成 CSI u 的情况；末端嵌入的 ConPTY win32-input 记录也解回文本。
- **回车判定**：`endsWithTypedEnter` —— 若整个多行块以「前文全是 LF、最后一个单独的 CR」结尾，视为用户粘贴后顺手敲的 Enter，把粘贴与回车拆开（粘贴先到，按键带 `afterPaste: true`）。
- 还有「多行突发且事件循环卡顿」的场景不当作粘贴，按批键入处理。

`decoder.ts`：产出 `{ type: "paste", paste: { text } }`，并给紧随其后的那个 key 标 `afterPaste: true`。终端分发路径：`widget.paste` / `onPaste` 冒泡，`InputPasteEvent` 见 `packages/tui/src/events.ts`。

### 2.2 OSC 5522 Enhanced Paste（主通道）

`packages/coding-agent/src/utils/enhanced-paste.ts`（285 行）—— `EnhancedPasteController`：

- **开启**：启动/恢复终端时向 stdout 写 `CSI ? 5522 h`；离开 raw 模式或交接给外部程序时，驱动层 `terminal-input.ts` 的恢复序列强制带 `?5522l` 和 `?2004l`，避免把该模式漏给用户的 shell。
- **协议状态机**：解析 `OSC 5522 ; metadata ; payload ST/BEL` 包。
  1. `type=read, status=OK`（列出可用剪贴板 MIME）；
  2. `status=DATA`：空载荷的数据包携带一个 MIME 类型（base64），累积成 `mimes[]`；兼容 Kitty 实际实现的`.`哨兵格式（单个 DATA，`mime="."`，载荷是空格分隔的 MIME 列表）；
  3. 选定类型后回发 `read` 请求（带 `loc=primary`、`pw`、`name`，Kitty 走 dot 协议时只带 base64 后的 mime）；
  4. 后续 `DATA` 包按 base64 分块累积载荷；`DONE` 结算。
- **选择优先级**（`choosePasteMime`）：
  `application/x-omp-richtext`（自家富文本，仅当编辑器支持且剪贴板同时有 HTML 或不需要 HTML 时走 richtext）→ `image/png > image/jpeg > image/webp > image/gif` → `text/html`（仅当接受富文本）→ `text/plain`。
- **图片乐观预览**：listing 一选中图片类型就立刻调用 `pasteImage(Promise, mime)`，composer 马上能画 loading chip；`DONE` 时用字节 resolve，空/取消 resolve `null`。
- **回退**：没有支持类型时调 `pasteNative()` 再用系统剪贴板读一次（仅当剪贴板属于本机终端，SSH 远端除外）；`primary selection` 不走 native。失败提示「Clipboard paste has no supported text or image data」。
- 驱动层没有消费的 OSC 一律作为 `{type:"osc"}` 事件交给 app（`terminal-input.ts:1321`），所以 5522 包由 coding-agent 自己拦截。

### 2.3 富文本剪贴板与 HTML 粘贴

- `packages/coding-agent/src/atoms/clipboard.ts`：自研 RichText 原子格式（与 pi-wire 共用类型）：
  - 一份剪贴板内容同时写三种表示：纯文本、带 `data-omp-atom` 属性的 HTML、`application/x-omp-richtext` JSON；
  - 原子类型：`image / video / paste / secret / mention / model / skill`；图片以 `data:image/...;base64` 内嵌在 `<img>` 中并做严格校验（base64 合法性、尺寸上限、嵌套深度 64、槽位上限 65535）；
  - 粘贴回来时能还原「折叠的大段粘贴（`paste` 原子）」「图片位置」「密钥占位符」「@mention」等，外部应用退化成 HTML/纯文本。
- `packages/coding-agent/src/utils/html-paste.ts`：外部 HTML → Markdown 片段。Turndown + GFM；`white-space: pre*` 的精确保留原文（代码编辑器复制），`<pre>` 变 fenced block；`data:` 图片抽出来作为附件，原位置替换成占位符 `\uE000` 切分；纯文本则直接走文本粘贴。omp/Tern 自家的 HTML 会先尝试 `decodeRichTextClipboardHtml` 还原出精确 RichText。
- `packages/coding-agent/src/utils/html-paste.ts` 依赖 `@oh-my-pi/pi-utils` 的 Turndown 分叉。

### 2.4 Composer 粘贴调度（`modes/controllers/input-controller.ts`，4125 行）

入口汇总：`#onComposerPaste`（任何来源的粘贴事件）、`handleImagePaste`（粘贴图片快捷键：Linux/Win `ctrl+v`，mac `cmd+v`，Win 额外 `alt+v`）、`handleImagePathPaste`、`handleLargePaste`。

**文本粘贴顺序**（`#handleComposerTextPaste`）：
1. 换行统一 `\r\n → \n`；命中「刚复制的富文本文档」缓存则直接 `#pasteClipboardDocument`（还原原子与图片）；
2. **密钥保护**（`secrets` 设置开启时）：`detectPastedSecrets()` 扫描 → 逐个弹「命名保存为 @s: id / 临时密钥 / 明文粘贴」；期间 `#secretPastes` 计数挂起后续输入，落定后回放；
3. **折叠**：`collapsesPaste(text)`（`ui/composer/attachments.ts`：`PASTE_MAX_LINES = 10` 或 `PASTE_MAX_CHARS = 1000`）→ 变成文本 chip（RichText `paste` 原子，`composer.insertTextAttachment`）；否则插普通文本；
4. **大粘贴菜单**：行数 ≥ `paste.largeMenuThreshold`（可配，0 关闭）时弹选择：
   - `Attach as a wrapped block`：包 `<attachment>` 标签的折叠 chip（提交时展开）；
   - `Attach as local file`：写到会话 `local://paste-N.md` 并只插入引用（失败回退 chip，内容不丢）；
   - `Paste inline`：普通折叠 chip；
   - `Insert as editable text`：不折叠直接插入；
   - Esc 默认走 inline chip。

**图片粘贴顺序**（`handleImagePaste` → `#pasteClipboard(hold)`）：
1. 非本机终端（SSH）直接拒：`Clipboard here belongs to the SSH host…`；
2. 当前焦点是只收文本的弹窗输入框时只允许文本落进去，图片不污染主编辑器；
3. **macOS 先读文件 URL**（Finder 复制的图片文件往往同时带一份 1024×1024 的 Finder 图标位图，`arboard.get_image()` 会拿到图标，所以先 `readMacFileUrls` 找可解析的图片路径）；
4. 路径批量 `#pasteImagePaths` → `#pasteImagePath`：音频/视频分流；`loadImageInput` 按路径加载；路径不存在时先尝试剪贴板位图（Win+Shift+S 的场景），还是不行则给 SSH 感知的格式化提示；
5. 否则 `clipboard.readImage()`（原生 arboard，Windows 有 CF_DIB 兜底）→ 成功则由 `sink.attach` 进入 attachment 流程；
6. 还没有则「智能回退」：读剪贴板文本，若文本本身是图片路径就按路径加载，否则按文本粘贴。

**图片落地与暂存（很值得抄的体验细节）**：
- `#trackImagePaste` / `#holdInput`：图片粘贴结算（chip 出现在草稿里）之前到达的所有按键与粘贴都进 `#heldInput` 队列，落地后按序 `#replayHeldInput()` 回放；此时按 Esc / Ctrl+C 会 `abort` 取消这次粘贴，尚未加载的路径降级为文本；「粘贴图片后立刻按 Enter」因此能带着附件一起提交。
- `afterPaste` 协同：大粘贴菜单还挂起时同一读取里到达的提交键，先 `#stagePendingPaste` 把粘贴落成 chip，再正常提交（因为人不可能在一瞬间回答菜单）。
- 加载阶段：`beginComposerAttachment` 先占位 loading chip（带进度），`#landAttachment` 解析尺寸、注册 blob、生成 chip link（`materializeImageChipLinks`，可持久化并在草稿恢复时还原）。blob 注册在 `ui/composer/attachments.ts`（`draftImageBlob`，`registerBlob`）。
- 粘贴进普通弹窗/表单输入框（login、API key、ask 等）的图片走 `#routeImagePaste` → `#beginPromptImagePaste`，只收集文本 + 按序 attach 的图片，不落到主 composer。

**桌面粘贴是另一回事**：`crates/natives/src/desktop/paste/{windows,macos,linux}.rs` + `cf_html.rs` 是 computer-use 的「把内容粘贴进其他桌面应用的 AX 控件」能力（Windows 私有 CF_HTML、避免全局剪贴板竞争），与终端里的粘贴无关。

---

## 三、图片显示

### 3.1 能力探测与协议选择

- **静态档案**（`packages/tui/src/driver/caps/identity.ts`）：24 个 `TerminalId`，每个带 `images: "kitty" | "iterm" | null`、truecolor、sync output、hyperlink、通知协议、emoji 宽度、styledUnderline 等 quirk；`PROGRAM_IDS` 把 `TERM_PROGRAM` 映射过去。
- **环境归一**（`caps/env.ts`）：`capabilitiesFromEnv()` 由环境变量给出预探测的 `TerminalCapabilities`（`images` ∈ `kitty | sixel | iterm | null`、`cell`、`cellAspect`、`multiplexer`、`tsp`…）。`PI_FORCE_IMAGE_PROTOCOL=kitty|sixel|iterm|none` 可强制覆盖。
- **tmux 特判**（`caps/detect.ts` + `driver/mux/tmux.ts`）：tmux 里 pane 自身的 `TERM` 不代表客户端，启动时向 tmux server 查 `#{client_termtype}` / `#{client_termname}`（`tmuxClientTerminalNames`）来识别外层终端；tmux 内 Kitty 直放需要 passthrough + Unicode placeholders，否则留给 SIXEL 探测。
- **启动探针**（`driver/process/terminal-input.ts`）：
  - `DA1`（`CSI c`）：SIXEL attribute 4；Windows Terminal 会广告 SIXEL 但不回 XTSMGRAPHICS，代码专门特判；
  - `XTSMGRAPHICS` 查 SIXEL 几何（宽/高）只在不认识任何协议时才发；tmux 下要额外确认 passthrough 才升级 `images: "sixel"`；
  - `CSI 16 t`（cell 像素尺寸）与 iTerm2 的 `OSC 1337;ReportCellSize`（带 backing scale）；Windows Terminal 报的 10×20 SIXEL 虚拟格会被 `cellAspect` 校正为真实字体比例（`fit.ts::layoutCell`）；
  - Kitty 文件读取探针：启动时发一个 `a=q,t=f` 查 1×1 PNG 文件能否被终端读到，成功才启用 `t=f` 路径；
  - TSP `hello`（APC `tsp`）握手：支持 Tern Surface Protocol 的终端走原生渲染，绕过行/历史渲染器；
  - 探针回复按 DA1 sentinel owner 路由（`driver/input/replies.ts`），不会漏成用户输入。

### 3.2 渲染骨架：节点 → 行 → 帧

`image` 节点（`packages/wire/src/tsp.ts` 的 `TspImageProps`：`blob`、`w`、`h`、`alt`、`min/max` extent，可写 `"20ch"` / `"4lines"` / 比例）。

`term/painters/image.ts`：
- `pictureRows(picture, cx, {label, cells})`：没有图片协议 / 没注册 blob / 缺像素尺寸 → 返回 `undefined`，painter 只画 `truncate(alt, width)` 的 muted 文本。
- `maxColumns / maxRows` 由 `max` 或 terminal 补全决定；`fits` 时用自然尺寸，否则把 caps 交给 `store` 内部缩放。
- `cx.images.rows(source, request)` 返回 `ImageRows { rows: string[], columns, state: "image" | "pending" | "fallback" }`。等待转换/编码时返回保留行（`reservedRows`），失败返回 fallback 行。

`driver/images/store.ts`（`TerminalImages`）是核心：

| 协议 | 编码 | 行形态 | 备注 |
|---|---|---|---|
| `kitty` | 传输一次 `a=t,f=100,i=<id>`（base64 分块 4096）或 `t=f` 文件路径 | 直接放置：每行一个 `a=p,i=id,p=<slot+row>,C=1,x,y,w,h,c,r` 的 placement（可带源矩形裁剪）；或 Unicode placeholder（`U+10EEEE` + 变音符编码行列，前景色=图像 id，下划线色=placement id，配一个 `a=p,U=1` 虚拟放置） | 非 PNG 图片先 off-thread 转 PNG（`Bun.Image`）；`t=f` 路径要求终端启动探针通过、文件存在且大小没变、路径 base64 后 ≤4096，否则自动回退内联数据 |
| `sixel` | 原生 `encodeSixelAsync`（`crates/natives/src/sixel.rs`） | 整张图作为一个文本序列挂在**最后一行**上：前 `rows-1` 行是 `\x1b[0m` 保留行，最后一行是 `ESC 7 ESC [ rows-1 A <sixel> ESC 8`（保存光标→上移→绘制→恢复） | 高过屏幕时会被二次收缩进屏幕行数，否则上移会把终端滚乱（`anchor.ts` 注释） |
| `iterm` | `OSC 1337;File=inline=1;width=cols;height=rows:<base64>` | 同上锚定行 | 终端收 `CSI 16 t` 用点而不用像素；tmux 下 `wrapPassthrough` 包 `ESC Ptmux`；Warp 虽然自称 kitty 实际按 iTerm2 走（避开其 kitty 源矩形 bug） |

**SIXEL 编码细节**（`crates/natives/src/sixel.rs` + `sixel_codec.rs`）：
- 解码支持 PNG/JPEG/WebP/GIF/BMP；带 alpha 的图先转 RGBA8 预乘，Lanczos3 缩放，再与终端背景色（`sixelBackground()`：OSC 11 可信背景 → 否则深色黑/浅色白）合成；半透明像素合成后变不透明，全透明保留；`icy_sixel` 量化输出。编码按 `宽x高@背景色` 缓存最多 4 个，换背景要重编。
- `sixel-window.ts` 对**已编码的 SIXEL**做无损切片：解析 header/调色板/每 6 像素一条 band，全屏视口裁剪时只重发可见 band（利用 6 像素对齐的位移/合并技巧，不重新解码）。

### 3.3 视口裁剪、预算与生命周期

- **锚定行**（`anchor.ts` / `viewport.ts`）：sixel/iTerm 的序列是「光标处绘制」，所以渲染器把图片占的每一行都当作特殊行（保留行 / 带图形转义的行）不允许文本 trim；全屏或滚动裁剪时 `clipViewportImages` 重算锚点起点，SIXEL 用 `sliceSixel` 切出可见带重发，iTerm2 无源矩形只能留空占位等完整可见时重现。
- **Kitty 逐行引用**：`takeSequences(screen, rows)` 看当前写入的 `rows` 引用了哪些 kitty id/placement，只上传该屏还没持有的图，并为 placeholder 生成对应的虚拟放置；main/alternate 两屏分账，切到备用屏时清空，避免每帧重传 base64（文档强调：绝不在每帧重发整张 base64）。
- **预算与降级**（`store.ts::settle`）：
  - 默认 `DEFAULT_IMAGE_BUDGET = 8` 张同时绘制；按「最近被引用（`refs` 引用计数 + `seq` 序号）」排序，超出的老图 `live=false` 降级为文本 fallback（占同样行数，布局不跳），Kitty 的旧图同时发 `a=d,d=I` 删除释放像素；
  - iTerm2 图片本质是文本单元、随回滚缓冲保留，不参与预算（budget 视为 0 不降级）；
  - 每帧固定流程：paint（painter 引图，`refs++`）→ `settle()`（预算变更返回 false/true 决定是否重画）→ `takeSequences` + 写行。
- **尺寸适配**（`fit.ts::fitImage`）：`cell` 是显示格，`raster` 是协议光栅格（两者 aspect 可能不同）；列数向下取整（不超 caps），行数向上取整（不丢像素行），有上限时等比缩、绝不放大；无上限时按自然像素向上取整。`DEFAULT_CELL = 9×18` 是未探测到时的兜底。
- **Tern 原生路径**（`packages/tui/src/native/backend.ts`）：TSP 握手的终端走 `describe()` → `reconcile` → 帧，不经过上述行渲染器；图表/图片作为带 blob 的节点交给终端自己排。`PI_TUI_NATIVE=0`、`TERN_TSP=0` 可关。

---

## 四、与你当前 `dsh-oc-tui` 的对照（可借鉴点）

| 维度 | oh-my-pi | 当前 dsh-oc-tui | 建议 |
|---|---|---|---|
| Mermaid | 纯 Rust 进程内排版（5 类图、6 角色上色），零网络零浏览器；跨方向竞选最合适布局；LRU 缓存；流式闭合后才替换 | `lib/mermaid.js` 走 `mmdc` / mermaid.ink，`lib/mermaid-ascii.js` 用 lovely-mermaid 的 JS 文本图 | 现有文本图路线方向是对的。优先补：①「能装下优先、否则最窄最矮」的多布局竞选（omp 的 `mermaidRows` 逻辑很短，可直接照抄思路）；②主题色注入；③mermaid fence 流式时保持源码、闭合再替换。若想摆脱 mmdc/网络，omp 的 MIT 代码可借鉴，但注意保留版权声明 |
| 表格图表 | 27 种图型 + 本地猜测 + judge 两轮裁决；SVG 用 `var(--token)` 透明底，主题切换只重染 | 无 | 若要做，抄「表格数值分析（含单位/误差/范围）→ ChartSpec → token 化 SVG → 栅格/终端直绘」的分层；不要直接生成位图 |
| 图片渲染 | `TerminalImages`：预算回收 + 文字 fallback、按行引用才上传 kitty、`t=f` 文件传输、锚定行 + SIXEL 切片、cell aspect 校正 | `lib/image.js`：单图 sharp 缩放 + 协议编码 + payload LRU + halfblock 兜底 | 最值得补的是**预算/回收**（长会话大量图片时的内存与终端 id 泄漏）和 **kitty 每图只传一次 + placement id 复用**（当前若每帧重发会被大 base64 拖垮）；SIXEL 可先不做切片，但锚定行上移的思路必须处理（否则图片高过屏幕会滚屏错位） |
| 粘贴 | bracketed paste 兜底 + OSC 5522 增强粘贴；RichText 原子；图片: 剪贴板位图/路径/HTML data URL/文件 URL 多级回退；大粘贴 chip/文件菜单；粘贴期间输入暂存；密钥保护 | 主要是 bracketed paste 文本；图片走 URL/data URL | 按性价比：①**粘贴图片 + 立刻 Enter 不丢**（输入暂存 `#holdInput` 模式）；②剪贴板图片读取（原生模块或 sharp/clipboard 等价物）与「路径/剪贴板位图」双回退；③大段粘贴折叠 chip + `local://paste-N` 文件化；④OSC 5522 可选实现但支持终端少，务必保留 bracketed paste 通道，退出/交接时发 `?5522l` |
| 探测 | DA1 / XTSMGRAPHICS / `CSI 16 t` / kitty 文件探针 / TSP；tmux 查客户端 | 已有协议探测与设置项 | 可补 `PI_FORCE_IMAGE_PROTOCOL` 类强制开关、tmux 内客户端识别、Windows Terminal SIXEL/cell 特判（omp 的注释里记录了多个终端 bug，参考价值高） |

---

## 五、关键文件索引（按阅读顺序）

**图表**
1. `packages/tui/src/text/markdown/mermaid.ts`（98 行）—— 主题映射 + 多布局竞选 + LRU，最易读
2. `packages/tui/src/text/markdown/render.ts:870-990` —— markdown 代码块渲染与流式 fence 规则
3. `crates/natives/src/mermaid/mod.rs`（渲染分发、选项）→ `flowchart/{layering,routing,draw}.rs` → `canvas.rs`、`ansi.rs`
4. `packages/coding-agent/src/session/transcript/table-chart.ts`（切段/流式 memo）→ `auto-graph/table-data.ts` → `auto-graph/chart-plan.ts` → `auto-graph/chart-svg.ts` → `auto-graph/planner.ts`
5. `packages/coding-agent/src/ui/transcript/figures/{figure-markdown.tsx,table-chart.tsx,svg-figure.tsx,svg.ts}`
6. `packages/tui/src/text/latex.ts`、`latex-block.ts`；`crates/natives/src/prof/flamegraph.rs`；`figures/qr.ts`

**粘贴**
1. `packages/tui/src/driver/input/tokenizer.ts`（bracketed paste：超时/上限/`endsWithTypedEnter`）
2. `packages/tui/src/driver/input/decoder.ts`（PasteEvent、`afterPaste`）
3. `packages/coding-agent/src/utils/enhanced-paste.ts`（OSC 5522 全状态机）
4. `packages/coding-agent/src/modes/controllers/input-controller.ts`：`#onComposerPaste` / `#handleComposerTextPaste` / `handleImagePaste` / `#pasteClipboard` / `handleLargePaste` / `#holdInput`
5. `packages/coding-agent/src/atoms/clipboard.ts`、`utils/html-paste.ts`、`ui/composer/attachments.ts`、`ui/composer/composer.tsx`
6. `crates/natives/src/clipboard.rs`；`crates/natives/src/desktop/paste/*`（computer-use 用）

**图片显示**
1. `docs/tui-core-renderer.md` §5-§6、`docs/tui-runtime-internals.md`（先读文档再看代码）
2. `packages/tui/src/driver/contract.ts`（`TerminalCapabilities`）、`caps/identity.ts`、`caps/env.ts`
3. `packages/tui/src/term/painters/image.ts`
4. `packages/tui/src/driver/images/{store,kitty,sixel,iterm,fit,anchor,viewport,sixel-window}.ts`
5. `packages/tui/src/driver/process/terminal-input.ts`（探针）、`crates/natives/src/sixel.rs`
