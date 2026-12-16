// oh-my-pi's "unicode" symbol preset, limited to the glyphs this TUI draws.
// Copied from packages/tui/src/theme/data/symbols.json (presets.unicode) so the
// two interfaces mark the same states with the same text glyphs; the nerd and
// ascii presets need a patched font or read too plainly here, and colour emoji
// do not belong in a terminal transcript.
export const OMP_SYMBOLS = Object.freeze({
  toolBash: '❯',              // tool.bash
  toolWrite: '✎',             // tool.write
  toolEdit: '✎',              // tool.edit
  toolSearch: '⌕',            // tool.webSearch
  toolTodo: '☑',              // tool.todo
  toolAsk: '?',               // tool.ask
  toolReview: '◉',            // tool.review
  toolGoal: '◎',              // tool.goal
  toolTask: '⇶',              // tool.task
  statusSuccess: '✔',         // status.success
  statusError: '✘',           // status.error
  statusWarning: '⚠',         // status.warning
  statusRunning: '⟳',         // status.running
  checkboxChecked: '☑',       // checkbox.checked
  checkboxUnchecked: '☐',     // checkbox.unchecked
  contextContent: '⛁',        // context.content
  iconTime: '⏱',              // icon.time
  navExpand: '▸',             // nav.expand
  navCollapse: '▾',           // nav.collapse
})

// The tool-name → glyph mapping is the one oh-my-pi's own renderers use; a
// tool with no named symbol keeps the neutral diamond this TUI always drew.
export function ompToolIcon(name) {
  const n = String(name ?? '').toLowerCase()
  if (['bash', 'pwsh', 'shell', 'run', 'command'].includes(n)) return OMP_SYMBOLS.toolBash
  if (['write', 'edit', 'str_replace_editor', 'str-replace-editor', 'multiedit', 'patch'].includes(n)) return OMP_SYMBOLS.toolEdit
  if (['glob', 'grep', 'web_search', 'webfetch', 'fetch', 'ls'].includes(n)) return OMP_SYMBOLS.toolSearch
  if (['todo', 'todo_write'].includes(n)) return OMP_SYMBOLS.toolTodo
  if (['task', 'agent', 'subagent'].includes(n)) return OMP_SYMBOLS.toolTask
  if (n === 'goal') return OMP_SYMBOLS.toolGoal
  if (n === 'ask' || n === 'ask_user_question') return OMP_SYMBOLS.toolAsk
  if (n === 'review') return OMP_SYMBOLS.toolReview
  return '◇'
}
