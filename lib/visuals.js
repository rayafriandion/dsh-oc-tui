// The system-prompt section that teaches the model which visual forms this
// TUI can actually draw. It mirrors omp's Visuals block: short imperative
// rules, gated per enabled pipeline so the model is never told to emit a
// figure the reader cannot see. The text is a function evaluated at every
// prompt assembly, so flipping Graphics or Mermaid rendering in Settings
// takes effect on the next turn without re-registering.
//
// Pure module: no top-level @deepseek-ai import, and registration takes the
// ctx as a plain object so a host without `systemPrompt` just gets a verdict.

export const VISUALS_SECTION_NAME = 'dsh-oc-tui:visuals'

// First-party guidance, sitting after the persona/policy sections and before
// the first tool section (`TOOL_BASH` is 1000 in @deepseek-ai/dsh-system-prompt).
export const VISUALS_SECTION_ORDER = 950

/** The prompt text for the given Graphics settings; empty when nothing can render. */
export function buildVisualsPrompt({ graphics = 'auto', mermaid = 'auto' } = {}) {
  const images = graphics !== 'off'
  const diagrams = mermaid !== 'off'
  if (!images && !diagrams) return ''
  const lines = [
    '# Visuals',
    '- First fit wins; one form per idea, NEVER show the same content twice (no table plus chart of the same data).',
    '- Comparing numbers? Use a Markdown table.',
  ]
  if (diagrams) {
    lines.push('- Flow, sequence, state, dependencies, or hierarchy? Use a ```mermaid fence; it renders as a diagram.')
  }
  if (images) {
    lines.push(
      '- Trend, distribution, part-to-whole, or a chart a table cannot express? When Python is available, generate a PNG inside the workspace with matplotlib (Agg backend, `savefig(..., bbox_inches="tight")`), then embed it alone on its own line: `![caption](charts/<name>.png)`.',
      '- Images: workspace-relative png/jpeg/gif/webp paths (or file URLs), never inline base64 in replies. Keep figures legible at terminal size: label axes and units, few series.',
    )
  }
  lines.push('- Reader sees the figure: NEVER announce or restate what it shows; add only what it does not say.')
  return lines.join('\n')
}

/**
 * Register the visuals section on the host's systemPrompt service.
 * Returns `{ ok: true, name, dispose }` or `{ ok: false, reason }`; never throws,
 * so a host without the service keeps booting with the TUI untouched.
 */
export function registerVisualsPrompt(ctx, text) {
  let systemPrompt
  try {
    systemPrompt = ctx?.get?.('systemPrompt')
  } catch (error) {
    return { ok: false, reason: 'systemPrompt lookup failed: ' + (error?.message ?? String(error)) }
  }
  if (!systemPrompt || typeof systemPrompt.section !== 'function') {
    return { ok: false, reason: 'the host systemPrompt service is unavailable' }
  }
  try {
    const dispose = systemPrompt.section({ name: VISUALS_SECTION_NAME, order: VISUALS_SECTION_ORDER, text })
    return { ok: true, name: VISUALS_SECTION_NAME, ...(typeof dispose === 'function' ? { dispose } : {}) }
  } catch (error) {
    return { ok: false, reason: 'visuals section registration failed: ' + (error?.message ?? String(error)) }
  }
}
