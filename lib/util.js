// Text and display helpers for the TUI. No dsh dependencies.
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { t } from './i18n.js'

// Width of a rune in terminal cells: CJK/full-width runes are double width,
// combining marks are zero width, everything else is one.
const WIDE = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{2FFFD}]/u
const ZERO = /[\u0300-\u036F\u200B-\u200F\uFE00-\uFE0F]/u
// A skin tone, hair colour and the rest of the emoji modifiers ride on the glyph
// before them; counted on their own they would widen a one-cluster emoji by a
// whole cell.
const MODIFIER = /[\u{1F3FB}-\u{1F3FF}]/u

export function runeWidth(ch) {
  if (ZERO.test(ch) || MODIFIER.test(ch)) return 0
  if (WIDE.test(ch)) return 2
  return 1
}

// A joiner merges what it joins, a variation selector asks for emoji
// presentation and a flag is one glyph from two indicators: such a cluster is
// one cell wide as the widest rune in it, and the two-column forms pin it to
// two. Measuring the parts instead would count 👨‍👩‍👧 six columns wide and ☀️
// one, while both are drawn two cells wide, and a line holding either would
// fall short of its frame.
const JOINED = /[\u200D\uFE0F\u{1F1E6}-\u{1F1FF}]/u
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' })

function clusterWidth(cluster) {
  let w = 0
  let indicators = 0
  let emojiForm = false
  for (const ch of cluster) {
    if (ch === '\uFE0F') emojiForm = true
    else if (ch >= '\u{1F1E6}' && ch <= '\u{1F1FF}') indicators++
    const cw = runeWidth(ch)
    if (cw > w) w = cw
  }
  if (emojiForm && cluster.length > 1) return 2
  return indicators >= 2 ? 2 : w
}

// One string, one measure: everything that cuts, pads or wraps text walks the
// same cells it is measured by, so a joined sequence is never cut in half. The
// common case - no joiner, no flag, no variation selector - is a rune per cell.
function* cellsOf(str) {
  if (JOINED.test(str)) {
    for (const { segment } of graphemes.segment(str)) yield segment
    return
  }
  for (const ch of str) yield ch
}

export function displayWidth(str) {
  if (!/[^\x00-\x7F]/.test(str)) return str.length
  let w = 0
  if (!JOINED.test(str)) {
    for (const ch of str) w += runeWidth(ch)
  } else {
    for (const { segment } of graphemes.segment(str)) w += clusterWidth(segment)
  }
  return w
}

// ANSI escape sequence: CSI ... final byte in 0x40-0x7E.
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g
export function stripAnsi(str) {
  return str.replace(ANSI_RE, '')
}

// Truncate by display width, appending '…' whenever anything was cut. The
// marker spends one column of content on purpose: an exact hard cut at the
// column boundary reads as broken rendering, not as truncation.
export function truncateWidth(str, width) {
  if (width <= 0) return ''
  if (displayWidth(str) <= width) return str
  let out = ''
  let w = 0
  for (const cell of cellsOf(str)) {
    const cw = clusterWidth(cell)
    if (w + cw > width - 1) break
    out += cell
    w += cw
  }
  return out + '…'
}

// Keep the last `width` cells of a string (the opposite end of `truncateWidth`).
function tailWidth(str, width) {
  if (width <= 0) return ''
  let out = ''
  let w = 0
  const cells = [...cellsOf(str)]
  for (let i = cells.length - 1; i >= 0; i--) {
    const cw = clusterWidth(cells[i])
    if (w + cw > width) break
    out = cells[i] + out
    w += cw
  }
  return out
}

// Fit a filesystem path into `width` cells for display. A path is read from its
// tail — the project folder identifies the workspace, `/Users` does not — so the
// head is elided: whole trailing segments while they fit, otherwise the path's
// own tail fills the room so no space is wasted.
export function shortenPath(path, width) {
  const text = String(path ?? '')
  if (text.length === 0 || width <= 1) return ''
  if (displayWidth(text) <= width) return text
  const hasSep = /[\\/]/.test(text)
  const sep = text.includes('\\') ? '\\' : '/'
  const parts = text.split(/[\\/]+/).filter((part) => part.length > 0)
  let best = ''
  for (let take = 1; take <= parts.length; take++) {
    const candidate = '…' + (hasSep ? sep : '') + parts.slice(parts.length - take).join(sep)
    if (displayWidth(candidate) > width) break
    best = candidate
  }
  // Segment-aligned elision reads better, but only when it uses the width it was
  // given; a bare `…\lib` in a wide row is worse than a clipped tail.
  if (best && displayWidth(best) * 2 >= width) return best
  const tail = tailWidth(text, width - 1)
  if (tail) return '…' + tail
  return best || truncateWidth(text, width)
}

// Pad/truncate a string to exactly width cells.
export function fitWidth(str, width, fill = ' ') {
  const s = truncateWidth(str, width)
  const w = displayWidth(s)
  return s + fill.repeat(Math.max(0, width - w))
}

// Wrap text to lines of at most width cells. Splits on whitespace, hard-wraps
// overlong words. Existing newlines are preserved.
export function wrapText(str, width) {
  if (width <= 0) return []
  const lines = []
  for (const raw of str.split(/\r?\n/)) {
    if (raw.length <= width && displayWidth(raw) <= width) {
      lines.push(raw)
      continue
    }
    let line = ''
    let lineW = 0
    for (const token of raw.split(/(\s+)/)) {
      if (token === '') continue
      if (/^\s+$/.test(token)) {
        // Whitespace: keep if it fits on the current line.
        const tw = displayWidth(token)
        if (lineW + tw <= width) {
          line += token
          lineW += tw
        } else if (line !== '') {
          lines.push(line)
          line = ''
          lineW = 0
        }
        continue
      }
      const tw = displayWidth(token)
      if (lineW + tw <= width) {
        line += token
        lineW += tw
      } else {
        if (line !== '') {
          lines.push(line)
          line = ''
          lineW = 0
        }
        if (tw > width) {
          // Walk a long unbroken run once. Even a one-column pane has to
          // consume a double-width glyph or wrapping would never advance.
          for (const cell of cellsOf(token)) {
            const cw = clusterWidth(cell)
            if (lineW && lineW + cw > width) {
              lines.push(line)
              line = ''
              lineW = 0
            }
            line += cw > width ? '�' : cell
            lineW += cw > width ? 1 : cw
          }
        } else {
          line = token
          lineW = tw
        }
      }
    }
    lines.push(line)
  }
  return lines
}

// Detect a pasted image from its leading magic bytes. Returns the attachment
// media type when the bytes are a supported raster image, otherwise null.
export function detectImageMediaType(bytes) {
  if (!bytes || bytes.length < 4) return null
  const b = bytes
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png'
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif'
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'
  return null
}

// Map a file name / URL path extension to an image media type.
export function imageMediaTypeFromName(name) {
  if (!name) return null
  const clean = String(name).split(/[?#]/)[0].trim().toLowerCase()
  const m = /\.(png|jpe?g|gif|webp)$/.exec(clean)
  if (!m) return null
  return m[1] === 'jpg' ? 'image/jpeg' : 'image/' + m[1]
}

// Decode a `data:image/<type>;base64,...` paste into bytes, or return null.
export function decodeDataUrl(text) {
  if (typeof text !== 'string') return null
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(text.trim())
  if (!m) return null
  try {
    const data = Buffer.from(m[2].replace(/\s+/g, ''), 'base64')
    return { mediaType: m[1].toLowerCase(), data }
  } catch {
    return null
  }
}

// Normalize a pasted local-image path: strip surrounding quotes, trailing
// whitespace, and a leading file:// URI. Returns the path only when its name
// looks like a supported image, otherwise null.
export function localImagePath(text) {
  if (typeof text !== 'string') return null
  let s = text.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim()
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '')
    if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1)
  }
  if (!imageMediaTypeFromName(s)) return null
  return s
}

// Resolve a markdown image src that names a local image to an absolute path.
// Remote/data URLs and unknown schemes return null (the caller handles them or
// falls back to alt text); relative paths resolve against `baseDir`, the
// session's working directory. Only png/jpeg/gif/webp names qualify so a text
// file can never be routed into the image decoder. A `file://` URL with a
// remote host is refused — that is not a path on this machine.
export function resolveMarkdownImagePath(src, baseDir) {
  if (typeof src !== 'string') return null
  let s = src.trim()
  if (!s || /^(?:data|https?|ftp|mailto):/i.test(s)) return null
  if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim()
  // Drop a query/fragment before decoding, so an encoded `%23` stays in the name.
  s = s.split(/[?#]/, 1)[0]
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\//i, '')
    if (/^localhost\//i.test(s)) s = s.slice('localhost'.length)
    else if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1)
    else if (!s.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(s)) return null
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(s) && !/^[A-Za-z]:[\\/]/.test(s)) {
    return null
  }
  try { s = decodeURIComponent(s) } catch { /* keep the raw text */ }
  s = s.trim()
  if (!s || !imageMediaTypeFromName(s)) return null
  if (/^[A-Za-z]:[\\/]/.test(s) || isAbsolute(s)) return s
  if (!baseDir || typeof baseDir !== 'string') return null
  return resolvePath(baseDir, s)
}

// What a bracketed paste contributes to a single-line text field.
//
// An image has no text form — decoding its bytes would type mojibake — so it
// yields null and the caller drops it. A newline run is removed entirely for a
// secret (a key pasted across lines is still one key) and folded into a single
// space otherwise, which leaves a pasted JSON blob parseable. Remaining control
// characters are stripped: some terminals pad their clipboard payload with NULs.
export function fieldPasteText(bytes, { secret = false } = {}) {
  if (!bytes || bytes.length === 0) return null
  if (detectImageMediaType(bytes)) return null
  const raw = bytes.toString('utf8')
  const folded = secret ? raw.replace(/[\r\n]+/g, '') : raw.replace(/[\r\n]+/g, ' ')
  const clean = folded.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  return clean === '' ? null : clean
}

// Reasoning as it should be displayed, with the transport's thinking signature
// removed.
//
// Some endpoints prefix the reasoning text with `<signature>…</signature>`: the
// opaque blob a later request replays to prove the chain of thought is the one
// the model produced. It is routing data, not prose, and it is long enough to
// fill the whole thinking box on its own. Mirrors the host's own
// `reasoningText()` so both frontends show the same thing.
//
// Streaming is why this is a function of the raw text rather than a one-shot
// strip: a delta can stop anywhere, including inside the tag itself. Anything
// that could still turn out to be the opening tag — a lone `<`, `<sig`, the
// complete opening tag with no close yet — yields empty text, so the box stays
// hidden instead of flashing a partial tag and then vanishing. Text that merely
// starts with `<` but cannot be that tag is returned untouched.
export function reasoningText(text) {
  if (typeof text !== 'string' || text[0] !== '<') return text ?? ''
  const opening = '<signature>'
  if (opening.startsWith(text)) return ''
  if (!text.startsWith(opening)) return text
  const end = text.indexOf('</signature>', opening.length)
  if (end === -1) return ''
  let start = end + '</signature>'.length
  // The signature sits on its own lines; dropping the break that follows it
  // keeps the first real paragraph from inheriting its indentation.
  while (start < text.length) {
    if (text[start] === '\n') start++
    else if (text[start] === '\r' && text[start + 1] === '\n') start += 2
    else break
  }
  return text.slice(start)
}

// A stored image reference is usable in message content only while it still
// carries the media type every adapter reads to describe the image. The
// attachment store returns the complete reference; a partial object reduced to
// its id cannot be serialized into a request.
export function usableImageRef(ref) {
  return !!ref && typeof ref.attachmentId === 'string' && typeof ref.mediaType === 'string'
}

// Reconstruct ordered user content for one submitted composer value. `[Image N]`
// markers resolve to the saved attachment at that position, and the complete
// stored reference is what the image block carries: message content is the
// adapter's only description of an image, so a reference reduced to its id
// fails there rather than in the composer. A marker without a usable
// attachment is preserved as literal text so no user input silently
// disappears. An empty result falls back to the raw text so a submission is
// never empty.
export function userContentBlocks(text, resolved) {
  const blocks = []
  const parts = String(text).split(/\[Image (\d+)\]/g)
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      if (parts[i].length > 0) blocks.push({ type: 'text', text: parts[i] })
    } else {
      const ref = resolved[Number(parts[i]) - 1]
      if (usableImageRef(ref)) blocks.push({ type: 'image', attachment: ref })
      else if (parts[i]) blocks.push({ type: 'text', text: '[Image ' + parts[i] + ']' })
    }
  }
  if (blocks.length === 0 && text.length > 0) blocks.push({ type: 'text', text })
  return blocks
}

// Image sources carried by message content, in the shape the renderer's image
// pipeline resolves: a stored attachment reference keyed by its id. Text and
// tool-call blocks are ignored; a partial reference is skipped exactly like
// userContentBlocks skips it when sending.
export function contentImages(content) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (block?.type !== 'image') continue
    const ref = block.attachment
    if (usableImageRef(ref)) {
      out.push({ kind: 'ref', key: 'ref:' + ref.attachmentId, ref, mediaType: ref.mediaType })
    }
  }
  return out
}

// Compact local timestamp with date, e.g. 2026-08-04 14:03:22.
export function timeString(ms = Date.now()) {  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}

// Rough token estimate: CJK-heavy text ~1 token per rune, latin ~1 per 4 chars.
export function roughTokens(text) {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    if (/[\u2E80-\u9FFF\uF900-\uFAFF\uAC00-\uD7A3]/.test(ch)) cjk += 1
    else other += 1
  }
  return Math.max(1, cjk + Math.round(other / 4))
}

// Compact token count (mirrors the web StatsLine format): 517 / 12.2K / 517K / 1.2M.
export function formatTokens(n) {
  const scaled = (v) => (v >= 100 ? String(Math.round(v)) : String(Math.round(v * 10) / 10))
  if (n < 1_000) return String(n)
  if (n < 1_000_000) return scaled(n / 1_000) + 'K'
  return scaled(n / 1_000_000) + 'M'
}

// Compact preview of a raw JSON tool-arguments string.
export function jsonPreview(raw) {
  if (raw === undefined || raw === null) return ''
  let text = String(raw)
  try {
    const parsed = JSON.parse(text)
    text = JSON.stringify(parsed)
  } catch {
    // Keep the raw string; it is already a preview.
  }
  if (text.length > 160) text = text.slice(0, 159) + '…'
  return text
}

// Human-readable tool-invocation summary. Known tools surface their primary
// value (path, command, pattern, query) without leaking the JSON field names;
// unknown tools fall back to the value-led fields, then a compact preview.
export function toolSummary(name, args) {
  const label = name ?? 'tool'
  const obj = argObject(args)
  const pick = (...keys) => {
    if (obj === null || typeof obj !== 'object') return ''
    for (const key of keys) {
      const value = obj[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    return ''
  }
  const withValue = (verb, ...keys) => {
    const value = pick(...keys)
    return value ? `${verb} ${value}` : verb
  }
  switch (label) {
    case 'read': return withValue('read', 'file_path', 'path')
    case 'write': return withValue('write', 'file_path', 'path')
    case 'edit': return withValue('edit', 'file_path', 'path')
    case 'str_replace_editor': {
      const command = pick('command')
      const path = pick('path', 'file_path')
      return ['str_replace_editor', command, path].filter(Boolean).join(' ')
    }
    case 'glob': return withValue('glob', 'pattern')
    case 'grep': return withValue('grep', 'pattern')
    case 'pwsh':
    case 'bash':
    case 'shell': {
      const command = pick('command')
      return command ? t('tool.run', { command }) : 'run'
    }
    case 'web_search': return withValue('search', 'query')
    case 'todo_write': return 'todo'
    case 'ask_user_question': {
      // One question reads as the question itself; a batch reads as a count —
      // the full text is in the modal, not on the tool row.
      const questions = Array.isArray(obj?.questions) ? obj.questions : []
      if (questions.length === 0) return t('tool.askUser')
      if (questions.length > 1) return t('tool.askQuestions', { count: questions.length })
      const text = String(questions[0]?.question ?? questions[0]?.header ?? '').trim()
      return text ? `ask ${text}` : t('tool.askUser')
    }
    default: {
      const value = pick('file_path', 'path', 'command', 'pattern', 'query', 'url')
      if (value) return `${label} ${value}`
      if (obj) {
        const preview = typeof obj === 'string' ? obj : JSON.stringify(obj)
        return `${label} ${jsonPreview(preview)}`
      }
      return label
    }
  }
}

function argObject(args) {
  if (args === undefined || args === null) return null
  if (typeof args === 'string') {
    try { return JSON.parse(args) } catch { return null }
  }
  return args
}

// Extract plain text from an array of content blocks (llm ContentBlock[]).
// Pass { skipReasoning: true } to exclude reasoning blocks — assistant output
// keeps reasoning in its own box, never mixed into the visible text.
export function contentText(blocks, { skipReasoning = false } = {}) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .map((block) => {
      switch (block?.type) {
        case 'text': return block.text ?? ''
        case 'reasoning': return skipReasoning ? '' : block.text ?? ''
        case 'tool-call': return ''
        default: return ''
      }
    })
    .join('')
}

export function formatError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}
