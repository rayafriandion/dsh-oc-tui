---
name: charts
description: "Use when an answer compares numbers, shows a trend, distribution, part-to-whole, correlation, before/after, or explains a flow, sequence, state, architecture, or layout — pick the right visual (Markdown table, mermaid diagram, or generated chart image) and embed it so the TUI renders it. 回答涉及数据比较、趋势、分布、占比、流程、架构、状态或布局时使用，选择合适的表格、Mermaid 图或图表图片并正确嵌入。"
whenToUse: "The reader would understand the answer faster from a comparison table, a diagram, or a plotted chart than from prose alone."
---

# Choose and render a visual

Pick the cheapest form that answers the question. First fit wins; one visual
per idea; never show the same data twice (no table plus chart, no mermaid plus
image of the same thing).

| The answer is about | Use | How it appears |
| --- | --- | --- |
| Comparing numbers across a few rows/columns | a Markdown table | rounded terminal table |
| Flow, sequence, state, dependencies, hierarchy | a ` ```mermaid ` fence | terminal art, or an image for grammars the text engine lacks |
| Trend, distribution, part-to-whole, correlation, custom plots | a generated PNG + standalone Markdown image | inline image in the transcript |

If the point fits in one sentence or fewer than ~3 data points, prose or a
short table beats a figure. Do not decorate routine answers.

## Mermaid diagrams

```mermaid
flowchart LR
  A[Request] --> B{Authorized?}
  B -->|yes| C[Serve]
  B -->|no| D[401]
```

```mermaid
sequenceDiagram
  Client->>API: POST /orders
  API-->>Client: 201 Created
```

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Running: start
  Running --> [*]: done
```

- Drawn natively: `flowchart`/`graph`, `stateDiagram-v2`, `sequenceDiagram`,
  `classDiagram`, `erDiagram`, `pie` (plus other grammars through the image
  provider when enabled).
- Keep labels short and syntax conservative: basic node shapes, quoted labels
  when they contain punctuation, plain arrows. Avoid HTML labels, click
  actions, and heavy styling; a diagram wider than the pane falls back to its
  source, and a parse failure shows the highlighted source instead of art.
- A mermaid fence is not a chart library: for numeric plots use the image path
  below.

## Chart images (matplotlib)

Only when Python with matplotlib is available — check first
(`python -c "import matplotlib"`) and do not install it for one optional
chart; fall back to a table or mermaid instead.

- Write the file inside the workspace, e.g. `charts/<slug>.png` (create the
  directory). Never `plt.show()`; use the `Agg` backend and close the figure.
- Keep it legible at terminal size: landscape (about `figsize=(7, 3.6)` at
  `dpi=120`), label every axis with units, no more than a few series, subtle
  grid, no 3D or cramped legends.

```python
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

fig, ax = plt.subplots(figsize=(7, 3.6), dpi=120)
ax.plot(xs, ys, marker="o", linewidth=1.8)
ax.set_xlabel("Time (s)")
ax.set_ylabel("Latency (ms)")
ax.grid(True, alpha=0.25)
fig.tight_layout()
fig.savefig("charts/latency.png", bbox_inches="tight")
plt.close(fig)
```

Embed the finished file on a line of its own, alone in its paragraph, with a
workspace-relative path:

```markdown
![Latency drops from 120 ms to 45 ms after the cache](charts/latency.png)
```

- Supported extensions: png, jpeg, gif, webp. A `file://` URL or absolute path
  works too; never inline base64 data URLs in the reply.
- Only standalone Markdown images render; an image inside a sentence shows as
  alt text. Keep the alt text descriptive — it is the fallback when the
  terminal has no graphics protocol.
- A chart path is cached per file version: overwrite the same path only when
  replacing that chart; use a new file name for a new chart.

| Question | Chart |
| --- | --- |
| Change over time | line |
| Compare categories | bar, sorted by value |
| Distribution | histogram or box plot |
| Parts of a whole | stacked/100% bar, or a table |
| Relationship between two measures | scatter |
| Before vs after | paired bars or slope |
| Matrix of magnitudes | heatmap |

## Before sending

- The visual is the simplest form that works (table before mermaid, mermaid
  before a generated plot).
- The image file exists and its path is relative to the workspace root; the
  image sits alone on its own line.
- Prose adds the takeaway or interpretation; it never announces the figure or
  restates what it shows.
