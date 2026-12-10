// Pure helpers behind the TUI's session-archiving surface: the /archive
// commands, the session manager's `a` key, and the sidebar's archived filter.
//
// ZERO imports, deliberately — lib/index.js loads this on every profile boot,
// and the archive feature must stay answerable without any optional peer.
// The host half of the feature (dsh 0.2.3's `WorkspaceRegistry`) is reached
// from lib/index.js directly; everything here only decides *what* to call.

// Resolve a `/archive <prefix>` argument against the persisted session
// records. A full id matches exactly; a shorter prefix must match exactly one
// record, because archiving is a durable write and guessing between several
// sessions is how the wrong one gets hidden. `records` is whatever
// `sessionQuery.listSessions()` returned — only `header.id` is read.
//
//   → { id }                    one session: archive it
//   → { ambiguous: [id, ...] }  several sessions share the prefix
//   → { missing: true }         nothing matched
export function resolveSessionPrefix(records, idPrefix) {
  const prefix = String(idPrefix ?? '')
  if (prefix === '') return { missing: true }
  const records_ = Array.isArray(records) ? records : []
  const exact = records_.find((r) => String(r?.header?.id) === prefix)
  if (exact) return { id: String(exact.header.id) }
  const matches = records_
    .filter((r) => String(r?.header?.id).startsWith(prefix))
    .map((r) => String(r.header.id))
  if (matches.length === 1) return { id: matches[0] }
  if (matches.length > 1) return { ambiguous: matches }
  return { missing: true }
}

// Directory equality for grouping persisted sessions under the current
// working directory. Exact match wins outright — a `stat` round-trip per
// candidate is not worth it here. On Windows spellings compare
// case-insensitively, because the drive-letter and segment case drifts
// between `D:\x` and `d:\x` while naming the same directory; POSIX stays
// case-sensitive. `platform` is injectable so a test can pin either branch.
export function sameDirectory(a, b, platform = process.platform) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a === b) return true
  if (platform === 'win32') return a.toLowerCase() === b.toLowerCase()
  return false
}

// Split one `listSessions()` result the way the TUI's surfaces consume it.
// Subagent sessions never group (they belong to their parent), archived ones
// leave the sidebar but stay visible in the session manager so `a` can
// unarchive them. Both arrays carry { id, time, archived } — titles are
// overlaid by the caller, which is the one step that needs an await.
//
//   → { sidebar: rows, manager: rows }  sidebar: unarchived only;
//                                       manager: unarchived first, then archived
export function partitionSessionRows(records, archivedIds) {
  const records_ = Array.isArray(records) ? records : []
  const archived = archivedIds instanceof Set ? archivedIds : new Set()
  const rows = records_
    .filter((r) => r?.header?.origin !== 'subagent')
    .map((r) => ({
      id: String(r.header.id),
      time: r.header.createdAt,
      archived: archived.has(String(r.header.id)),
    }))
  const byTimeDesc = (a, b) => b.time - a.time
  const sidebar = rows.filter((row) => !row.archived).sort(byTimeDesc)
  const manager = rows.slice().sort((a, b) => Number(a.archived) - Number(b.archived) || byTimeDesc(a, b))
  return { sidebar, manager }
}
