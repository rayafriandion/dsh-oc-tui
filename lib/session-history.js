import { partitionSessionRows } from './std/archive.js'
import { setTimeout as delay } from 'node:timers/promises'

// A title query on dsh 0.3 can inspect the entire persisted log. Keep the
// header listing independent of those reads and only resolve rows on screen.
const LIST_TTL = 15_000
// Each fallback query re-lists the store before inspecting individual logs.
// Amortize that scan across one page, but cap work on very tall terminals.
const TITLE_BATCH = 16
const TITLE_READERS = 4
const SEARCH_DELAY_MS = 180
const SEARCH_PASSES = 20

function searchLine(text) {
  return String(text ?? '').replace(/[\x00-\x1f\x7f-\x9f\s]+/g, ' ').trim()
}

function sameSession(a, b) {
  return a != null && a.id === b.id && a.createdAt === b.createdAt && a.cwd === b.cwd
    && a.parentSession === b.parentSession && a.isSeeded === b.isSeeded
    && (a.delegationDepth ?? 0) === (b.delegationDepth ?? 0)
}

// dsh 0.3's query service re-lists every workspace before each batch.
// For a current, already-listed log use the same read-only handle directly.
// The id may have been reused between listing and opening.
async function storedTitle(store, header, signal) {
  const handle = await store.open(header.id, 'read', { signal })
  try {
    signal.throwIfAborted()
    if (!sameSession(handle.header, header)) return null
    const { events } = await handle.read(0, undefined, { signal })
    return events.findLast(event => event.type === 'session/title')?.data.title ?? null
  } finally {
    await handle.close()
  }
}

export class SessionHistory {
  constructor(ctx, archivedIds) {
    this.ctx = ctx
    this.archivedIds = archivedIds
    this.rows = []
    this.byId = new Map()
    this.loadedAt = 0
    this.pending = null
    this.titles = null
    this.searching = null
    this.visible = []
  }

  invalidate() {
    this.loadedAt = 0
    this.pending?.controller.abort()
    this.pending = null
  }

  close() {
    this.cancelSearch()
    this.titles?.abort()
    this.titles = null
    this.visible = []
    if (this.pending) this.invalidate()
  }

  get searchable() {
    try {
      const service = this.ctx.get('sessionSearch')
      return typeof service?.search === 'function' && service.capabilities?.()?.enabled !== false
    } catch { return false }
  }

  cancelSearch() {
    this.searching?.abort()
    this.searching = null
  }

  // The SQLite provider returns partial results while it catches up. A
  // continuation reuses its discovery pass instead of rescanning the store.
  async search(query, update) {
    this.cancelSearch()
    const controller = new AbortController()
    this.searching = controller
    const { signal } = controller
    try {
      await delay(SEARCH_DELAY_MS, undefined, { signal })
      await this.load()
      signal.throwIfAborted()
      const service = this.ctx.get('sessionSearch')
      for (let pass = 0; pass < SEARCH_PASSES; pass++) {
        const result = await service.search({ query }, { signal, preferContentExcerpt: true, continuation: pass > 0 })
        signal.throwIfAborted()
        const rows = []
        for (const hit of result.items) {
          // Only sessions admitted to the manager (in particular no subagents).
          const row = this.byId.get(String(hit.sessionId))
          if (!row) continue
          rows.push({ ...row, label: searchLine(hit.title) || row.label, excerpt: searchLine(hit.match?.snippet) })
        }
        update(rows, result)
        if (result.complete !== false) break
        await delay(Math.min(1000, 250 * (pass + 1)), undefined, { signal })
      }
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      if (this.searching === controller) this.searching = null
    }
  }

  load() {
    if (this.loadedAt && Date.now() - this.loadedAt < LIST_TTL) return Promise.resolve(this.rows)
    if (this.pending) return this.pending.result
    const controller = new AbortController()
    const result = this.list(controller.signal).finally(() => {
      if (this.pending?.controller === controller) this.pending = null
    })
    this.pending = { controller, result }
    return result
  }

  async list(signal) {
    const records = await this.ctx.get('sessionQuery').listSessions(signal)
    signal.throwIfAborted()
    const { manager } = partitionSessionRows(records, this.archivedIds())
    const recordsById = new Map(records.map(record => [String(record.header.id), record]))
    for (const row of manager) {
      row.kind = 'session'
      row.sessionId = row.id
      row.record = recordsById.get(row.id)
      const prior = this.byId.get(row.id)
      row.label = sameSession(prior?.record.header, row.record.header) ? prior.label : row.id
    }
    this.titles?.abort()
    this.titles = null
    this.rows = manager
    this.byId = new Map(manager.map(row => [row.id, row]))
    this.loadedAt = Date.now()
    return manager
  }

  remove(id) {
    this.invalidate()
    this.byId.delete(id)
    this.rows = this.rows.filter(row => row.id !== id)
  }

  setTitle(id, title) {
    const row = this.byId.get(id)
    if (!row) return
    row.label = title || id
    row.resolved = true
  }

  // The live projection outranks the persisted checkpoint. A cached null
  // means the session has no title, whereas a missing key needs a fallback.
  projection({ header }) {
    try {
      const projections = this.ctx.get('sessionProjections')
      if (!projections) return
      const session = this.ctx.get('sessions')?.get?.(header.id)
      const snapshot = session
        ? (projections.getProjections ?? projections.snapshot)?.call(projections, session, ['title'])
        : projections.getProjectionsFromCache?.(header, ['title'], { acceptLowerFormatVersion: true })
      return snapshot?.values?.title
    } catch { /* older hosts and missing checkpoints need a log read */ }
  }

  async readTitles(rows, signal) {
    const current = rows.every(({ record }) => record.persisted && !record.live && record.formatStatus === 'current')
    const store = current && this.ctx.get('sessionPersistence')
    if (typeof store?.open === 'function') {
      // Recheck the viewport between groups, so a wheel burst doesn't queue
      // reads for the entire page the user has already scrolled past.
      const group = rows.slice(0, TITLE_READERS)
      const results = await Promise.allSettled(group.map(row => storedTitle(store, row.record.header, signal)))
      return results.map((result, index) => {
        const row = group[index]
        if (signal.aborted || row.resolved || result.status !== 'fulfilled') return
        // A session may have gone live while the handle was open.
        if (this.ctx.get('sessions')?.get?.(row.id)) return this.projection(row.record)
        return result.value
      })
    }
    // Hosts without current-format handles own title reads and migration.
    const results = await this.ctx.get('sessionQuery').readTitleSnapshots(rows.map(row => row.id), signal)
    return rows.map((row, index) => {
      const result = results[index]
      if (result?.status !== 'fulfilled') return
      if (result.value?.session && !sameSession(result.value.session, row.record.header)) return null
      return result.value?.title?.title ?? null
    })
  }

  show(ids, repaint) {
    this.visible = [...new Set(ids)]
    if (this.titles || !ids.some(id => this.byId.has(id) && !this.byId.get(id).resolved)) return
    const controller = new AbortController()
    this.titles = controller
    // Let the first frame through and coalesce wheel / key bursts. A slow
    // batch finishes once, then the latest viewport wins.
    setImmediate(async () => {
      if (controller.signal.aborted) return
      const rows = this.visible.map(id => this.byId.get(id)).filter(row => row && !row.resolved)
      const missing = []
      let changed = false
      for (const row of rows) {
        const title = row.needsSnapshot ? undefined : this.projection(row.record)
        if (typeof title === 'string' || title === null) {
          this.setTitle(row.id, title)
          changed = true
        } else {
          row.needsSnapshot = true
          if (missing.length < TITLE_BATCH) missing.push(row)
        }
      }
      if (changed) repaint()
      if (missing.length) {
        let results
        try {
          results = await this.readTitles(missing, controller.signal)
        } catch { results = missing.map(() => undefined) }
        if (controller.signal.aborted) return
        for (const [index, title] of results.entries()) {
          const row = missing[index]
          if (row.resolved || this.byId.get(row.id) !== row) continue
          if (title !== undefined) this.setTitle(row.id, title)
          else row.resolved = true
        }
        repaint()
      }
      this.titles = null
      this.show(this.visible, repaint)
    })
  }
}
