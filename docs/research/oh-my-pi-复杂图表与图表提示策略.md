# oh-my-pi 拆解（续）：复杂图表能力 & 让模型主动用图表的策略

> 基线同前：`can1357/oh-my-pi` commit `596d0b19`，源码镜像 `.workbuddy/tmp/oh-my-pi/`。
> 对应截图：图 1 = `eval` 工具里 matplotlib 出图并内联回显；图 2 = omp 欢迎页（LSP Servers + Recent sessions 面板）。
> 上一篇：`docs/research/oh-my-pi-图表-图片-粘贴拆解.md`（基础渲染 / 粘贴 / 图片协议）。

---

## 一、图 1 是怎么来的：`eval` 常驻内核 + 图像帧

omp 的“复杂图表”不是画图工具，而是**给模型一个常驻的 Python 解释器，任何能画图的库（matplotlib / plotly / PIL / seaborn…）出的位图都能直接变成会话里的图片**。

### 1. 工具形态：`eval`

- `packages/coding-agent/src/tools/eval.ts`：一次调用 = 一个 cell，`{ language: "py" | "js", code, title?, timeout?, reset? }`。
- 每个 session 保留一个 Python 子进程（`python -u runner.py`，NDJSON over stdin/stdout，`packages/coding-agent/src/eval/py/{executor,kernel}.ts`），**跨调用保留全局变量**；JS 侧是常驻 Bun worker。
- prelude 是 IPython 风格便捷函数（`print / log / read / write / sh / tool.<name> / agent / completion / judge`…），`%pip`、`%load`、`%time`、`%%writefile` 等 magic 由 runner 源码改写器翻译成普通 Python，不依赖 IPython。
- `docs/python-repl.md`、`docs/tools/eval.md` 是完整说明。

### 2. 图表捕获：`runner.py`

- 启动前 `os.environ.setdefault("MPLBACKEND", "Agg")`——matplotlib 用无头后端，`plt.show()` 不会弹窗或阻塞。
- **富 print**（`runner.py` `_value_image` / `_rich_value` / `_flush_matplotlib_figures`）：
  - 尾部表达式回显或 `print()` 遇到 `matplotlib.figure.Figure` → `fig.savefig(buf, format="png", bbox_inches="tight")` → 作为 `image` 帧发出；
  - `PIL.Image.Image` → 存 PNG；
  - 任何实现 `_repr_png_` / `_repr_jpeg_` 的对象（pandas Styler、plotly、sympy 等）→ 取字节作为 image 帧；
  - 对象 `_repr_markdown_` → `markdown` view；DataFrame / Series（pandas、polars）→ `table` view；长 dict/list → `json` view。**模型只看到文本，view 只给用户看渲染**，不重复占 token。
  - **每个 cell 结束后** `_flush_matplotlib_figures()`：遍历 `plt.get_fignums()`，本 cell 没被 print/回显过的图自动存 PNG 发 image 帧并 `plt.close(fig)`；已经显示过的图不重复发（`_CURRENT_DISPLAYED_MATPLOTLIB_FIGURE_IDS`）。
- 图像帧格式：`{"type":"image","image":{"mimeType","data":<base64>,"detail"?,"url"?,"providerFile"?}}`；对应纯文本输出位置写一行 `<image image/png>` 占位。
- **图像帧同时给模型和用户**（`docs/python-repl.md`：“`image` reaches both the model and the user”）。工具结果 `content` 同时含 text 与 image blocks，所以支持视觉的模型能在下一轮**看到自己刚画的图**，自主修正布局/配色/可读性问题——这是“能输出复杂图表”真正的闭环。

### 3. 结果进入会话：文本 + 图片块

- `docs/tools/eval.md`：`execute()` 返回一个 text block + 任意多 image blocks；纯图成功时文本是 `(displayed N image(s); no text output)`。
- TUI 渲染器 `packages/coding-agent/src/ui/tools/eval.tsx` 把 cell 包成代码块 + 状态 + 输出；`views` 用 table/json/markdown 替换对应文本；images 走统一的 image 原子/附件管线（与用户粘贴的图片同一套显示）。
- 模型侧重绘制的“工艺水平”只靠模型自己：系统提示词里只有一句 `Printing an image or figure attaches it.`（`prompts/tools/eval.md`）。
- 其它入口：`read` 工具读图片文件、`browser` 截图、`generate_image` 生图、用户粘贴图片——全部汇入同一个 image 内容块 / 附件体系。

### 4. 图 2（顺带）

- `Recent sessions` + `LSP Servers` 是欢迎/首页视图（`packages/coding-agent/src/ui/welcome/welcome.tsx`，命令输出在 `modes/controllers/command-controller.ts:777` 附近），在 Tern 原生终端上以带样式面板渲染（TSP 原生路径，非行渲染器）。它体现的是 omp 整体 UI 的组件化渲染能力，不是图表管线的产物。

---

## 二、让模型“想起来用图表”：omp 的四层机制

omp 不靠一句“请多用图表”，而是把「触发条件 + 选择规则 + 风格约束 + 自动兜底」拆到不同层。

### 第 1 层：常驻系统提示词（能力感知，极短、祈使句）

`packages/coding-agent/src/prompts/system/system-prompt.md`（模板条件渲染）：

```markdown
{% if renderMermaid or renderSvg or renderEmbeds or autoGraph %}
- Visuals: first fit wins; one form per idea, NEVER the same content twice.
{% if autoGraph %}
  - Numbers to compare? Markdown table; the UI charts it underneath. NEVER also chart that data in mermaid or svg.
{% endif %}
{% if renderMermaid %}
  - Flow, sequence, state, or dependencies? ` ```mermaid `; terminal renders ASCII. Genuine structure only, not trivia.
{% endif %}
{% if renderSvg %}
  - Mermaid can't draw it (layout, mockup, geometry, chart)? You SHOULD draw it in a ` ```svg ` block;
    it renders inline as an image. Reader sees it: NEVER announce or restate it, add only what it doesn't say.
    - viewBox sets size: 1 unit ≈ 1px, font-size 14 ≈ body text, ≤1000 wide fits the screen.
    - Colors ONLY via currentColor and var(--fg), --muted, --border, --surface, --accent, --success,
      --warning, --error; series --c1…--c6: the reader's theme. NEVER paint a background.
    - Static, self-contained: NEVER scripts, animation, foreignObject, external href.
{% endif %}
{% if renderEmbeds %}
  - Picture that exists (file, URL) or a web page to show? `<img src="…" alt="…">` / `<iframe …>`;
    alone on its line; renders inline, a page live or as one screenshot, plus a link.
{% endif %}
  - Otherwise: table or prose.
{% endif %}
```

要点：
- **能力门控**：`renderMermaid / renderSvg / renderEmbeds / autoGraph` 由宿主设置决定是否注入（`system-prompt.ts` 默认 `renderMermaid=true, renderSvg=false, autoGraph=false`；TUI 下三者随设置开启）。能力没有就不提，避免模型画了没人看。
- **决策顺序 = 成本/可靠性顺序**：表格（自动成图）→ mermaid（纯文本、稳定）→ svg（自由但难）→ 文本/段落。“first fit wins” 防止模型过度设计。
- **反重复 + 反复述**：同一内容只出现一种形式；图给读者看，回复里不许再复述图的内容。
- **把渲染约束写进提示词**：SVG 的 viewBox / 配色 token / 禁止背景 / 静态自包含，全是渲染器真实支持的边界，模型一次画对，不需要多轮试错。

### 第 2 层：自动行为（不依赖模型记忆）

- **表格自动图表**（`tui.autoGraph`）：只要模型按普通 Markdown 输出数值表格，TUI 自动分析并配图（上一篇 1.2）。模型要做的只是“比较数字就用表格”——这是自然习惯，成功率远高于记住某个工具。`smart` 档由 judge 模型修正图表类型/列/标题；`always` 档纯本地启发式。
- **`ask` 表单自动图**：HTML `<pre class="mermaid">`、内联 `<svg>`、`<img>` 在 ask 表单里自动画成图（`docs/tools/ask.md`）。
- **后台任务实时图**（`job-widget-system.md`）：另一套系统提示专门教模型为长任务写 widget spec（spark / bars / meter / stat / grid / text），运行期纯代码按 regex 采样重绘；原则同样是“有可画数量才画，没数据 skip”。

### 第 3 层：工具描述与角色提示

- `eval` 工具描述（`prompts/tools/eval.md`）：`Printing an image or figure attaches it.` —— 一句话告诉模型“打印图片 = 附图”。
- `image-attachment-describe.md`：给不支持视觉的模型描述图片/图表（结构、坐标轴、系列、编码值），保证图表放进上下文也不会变成盲区。
- `autoGraph smart` 的 judge（`prompts/judge/auto-graph.json` + `judge-task.md`）：模型在候选图表里选最合适的一种或弃权，并给标题。

### 第 4 层：可观测/可迭代

- TUI 里图片与模型输入是同一份 image block；支持视觉的模型能对图自检（“文字重叠了，重新画”）。
- 设置项（`tui.renderSvg`、`tui.renderMermaid`、`tui.autoGraph`）只是开关，不涉及新工具调用协议。

---

## 三、落到 `dsh-oc-tui`：现状盘点

| 能力 | 现状（代码位置） | 缺口 |
|---|---|---|
| 图片渲染管线 | `lib/image.js` + `lib/ui.js::_imageLines`（协议探测 kitty/iterm/sixel/halfblock，`imageMaxRows`） | 无预算回收、无锚定行（见上一篇对照） |
| Markdown 图片 | `lib/ui.js::_markdownImageLines`：支持 `data:image/*` 和 `https?://` | **不支持本地文件路径**（写成 `![chart](chart.png)` 会显示“🖼 alt”） |
| 工具结果图片 | `lib/index.js` 监听 `tool/result` 的 `contentImages(msg.content)`（解 `{type:'image', attachment}`）；`lib/ui.js` 展开工具面板时渲染 `block.images` | 非 shell 工具成功时折叠态不显示图片；只认 host attachment 引用 |
| 助手消息图片 | `lib/ui.js:1991` 渲染 `block.images` | — |
| 图片附件存储 | `ctx.get('attachments')` 的 `saveImage / readImage / imageHostPath` | 模型侧工具要返回图片，需经 host attachment 或 MCP 图片块 |
| 技能通道 | `lib/mcp-skill.js`：`ctx.get('skills').register({ name, description, content, source:'bundled', resourceBase, invocation:{modelInvocable:true,userInvocable:true} })`，已用它内置 `mcp-import` skill | **还没有视觉/图表 skill** |
| 系统提示词注入 | host 包 `@deepseek-ai/dsh-system-prompt` 提供 `ctx.systemPrompt.section({ name, order, text })` | 插件目前没注册任何 section；需确认根 `ctx` 能否 `ctx.get('systemPrompt')`（或按 `agent.ctx` scoped 注册） |
| Mermaid | 文本图（lovely-mermaid）+ 图片链（mmdc / mermaid.ink），受 `mermaid` 设置控制 | — |
| 设置项 | `lib/web-settings.js` 的 `tui-graphics`：`graphics / imageFallback / imageMaxRows / mermaid` | 可新增 `autoChart` / `visuals` 等开关 |

---

## 四、建议方案：两条线并行

### A. 复杂图表能力（对标图 1 的 matplotlib 出图）

**A1. 最便宜：Markdown 本地图片路径（先做）**
- `_markdownImageLines` 识别 `file://`、`local://`、以及会话 cwd 内的相对/绝对路径 → 生成 `{ kind: 'path', path }` 源；`resolveImageBytes` 读文件（限制在会话 cwd 与附件目录内，拒绝越界路径，大小沿用 20MB 上限）。
- 收益：只要模型能通过 bash / python 写出 PNG（`plt.savefig('chart.png', bbox_inches='tight', dpi=120)`），回复里写 `![说明](chart.png)` 即可内联显示；不需要新工具契约，也不依赖 MCP 图片块。

**A2. 内置 `chart`/`python` 执行能力（按需）**
- 若宿主没有 Python/eval 工具：可像 `mcp-import` 一样以 **bundled MCP / skill** 形式提供一个小工具（输入 Python 代码或 `{data, spec}`，在有 python 的机器上跑 matplotlib/PIL 存图，返回本地路径或 host attachment）。
- 若宿主的工具结果能带图片块：返回 host attachment 引用，让现有 `contentImages` + `block.images` 直接渲染（可顺手放宽：非 shell 工具成功时也显示图片）。
- 让**模型能看到自己生成的图**（若当前模型支持视觉）：工具结果同时含图片块；不支持视觉时在工具/技能里提示模型用文本检查（或调用看图描述）。
- 安全：执行器 shell 本身已有权限模型；图表输出写到固定临时目录（如 `<artifacts>/charts/`），并做清理策略；`MPLBACKEND=Agg`、`bbox_inches="tight"` 这类细节写进 skill。

### B. 让模型“想起来用图表”（四层，按投入排序）

**B1. 常驻系统提示词短段（最高杠杆，约 8 行）**
通过 `ctx.systemPrompt.section({ name: 'dsh-oc-tui:visuals', order: 250, text })` 注册（若根 ctx 不可用则退到 agent scoped；再不行只留技能）。按设置门控：`mermaid === 'off'` 时不提 mermaid，`graphics === 'off'` 时不提图片。建议文案（英文，模型稳定；可按需本地化）：

```markdown
# Visuals
- First fit wins; one form per idea, NEVER show the same content twice.
- Comparing numbers (≥2 rows/columns, benchmarks, before/after)? Use a Markdown table.
- Flow, sequence, state, dependencies, hierarchy? Use a ```mermaid fence.
- Layout, mockup, geometry, or a custom chart mermaid can't draw? Draw a ```svg figure
  (viewBox in px, font-size 12–14, static and self-contained, no scripts/foreignObject,
  no external URLs; colors via currentColor / var(--fg, --muted, --border, --surface,
  --accent, --success, --warning, --error, --c1…--c6); never paint a background).
- Executable analysis (statistics, distributions, heatmaps, plots needing computation)?
  Generate a PNG with Python (matplotlib, Agg backend) and embed it with ![caption](path).
- Reader sees the figure: NEVER announce or restate what it shows; add only what it doesn't say.
- Otherwise: prose.
```

（只有当 A1 / svg 渲染在 TUI 中真的可用时才注入对应条目——和 omp 一样保持“说到就能做到”。）

**B2. 内置 `charts` skill（渐进披露 + 决策表）**
复用 `lib/mcp-skill.js` 的注册模式，新增 `skills/charts/SKILL.md`，`description` 就带触发词（skill 列表常驻系统提示，模型靠它“想起”技能存在）：

```yaml
---
name: charts
description: Choose and render a visual when explaining data or structure — comparison tables, trends, distributions, part-to-whole, flowcharts, sequence/state diagrams, architecture, or custom SVG figures. Use whenever the answer involves numbers to compare, relationships, processes, or layout.
---
```

正文写：决策表（问题类型 → 形式：比较/趋势/分布/占比/相关/流程/状态/时序/架构/版面）、每种图的最小示例、硬性风格规范（轴标签/单位/图例/不超过 1–2 个强调色/不堆 3D/不截断轴）、Mermaid 常用语法骨架、SVG 模板骨架、matplotlib 模板（含 `Agg`、`bbox_inches="tight"`、`dpi`、中文字体注意）、以及“一张图只讲一件事、配文不复述图”。这是唯一能承载“选哪种图更合适”这类 nuanced 知识的地方，常驻提示词只留触发规则。

**B3. 自动兜底（不靠模型自觉）**
- 表格自动成图：在 UI 渲染 Markdown 表格时检测“数值列 ≥2 或 行数 ≥3 的表格”，给一个低调的「生成图表」按钮/快捷键，或直接内联一张小图（可复用 CSS/SVG/终端方块图；先在 `lib/markdown.js` + `lib/ui.js` 的 table 行上做）。模型只要写 Markdown 表格就自然得到可视化。
- 若实现 SVG 内联渲染（` ```svg ` fence → 渲染成图片），流式时先显示源码、闭合后替换为图，避免闪烁（omp 的 `streamingFence` 做法）。

**B4. 工具描述与反馈闭环**
- 如果加了 Python/图表工具，schema description 里写明「打印/返回的图会作为附件出现在回复里，模型下一轮也能看到这张图，可据此检查后重画」（omp 的 `Printing an image or figure attaches it.` 等价物）。
- 支持视觉的模型：把生成的图作为 image block 回传，让它自检（文字是否重叠、标签是否可读）；不支持视觉的模型：给文本化的图表摘要（类型、轴、系列、关键数值），避免盲画。

### 实施顺序建议（性价比）

1. **B1 系统提示词短段**（半小时级，立即提升“想起用图”概率）+ **B2 `charts` skill**（复用现有注册代码）。
2. **A1 Markdown 本地图片路径**（让 matplotlib 出的 PNG 能被回复内联引用）。
3. **B3 表格自动成图**（最不依赖模型记忆的一层，omp 验证过的高价值路径）。
4. **A2 Python 图表工具 / MCP**（提供复杂统计图能力；若宿主已有 bash+python，可只用 skill 教它生成 PNG + A1 显示）。
5. 进阶：SVG fence 渲染、SVG token 主题化、smart 图表规划（judge）。

---

## 五、相关文件索引

- **图 1 管线**：`docs/python-repl.md`（Matplotlib / Rich print 节）、`docs/tools/eval.md`、`packages/coding-agent/src/eval/py/runner.py`（`_value_image` L1354、`_flush_matplotlib_figures` L1816、`_rich_value` L1709）、`packages/coding-agent/src/prompts/tools/eval.md`（`Printing an image or figure attaches it.`）、`packages/coding-agent/src/ui/tools/eval.tsx`
- **提示词策略**：`packages/coding-agent/src/prompts/system/system-prompt.md`（Visuals 段）、`src/system-prompt.ts`（`renderMermaid/renderSvg/renderEmbeds/autoGraph` 开关与默认值）、`prompts/system/job-widget-system.md`、`prompts/judge/auto-graph.json`、`prompts/tools/image-attachment-describe.md`、`docs/settings.md`（`tui.autoGraph / renderMermaid / renderSvg`）
- **图 2 面板**：`packages/coding-agent/src/ui/welcome/welcome.tsx`、`modes/controllers/command-controller.ts:777`
- **dsh-oc-tui 接入点**：`lib/mcp-skill.js`（skill 注册范式）、`lib/ui.js::_markdownImageLines`（本地图片缺口）、`lib/ui.js` 工具面板 `block.images`（约 L2116）、`lib/index.js` `contentImages` 工具结果图片、`lib/web-settings.js`（新增开关）、宿主 `@deepseek-ai/dsh-system-prompt` 的 `ctx.systemPrompt.section({name, order, text})`
