import assert from 'node:assert/strict'
import { setImmediate as nextFrame } from 'node:timers/promises'
import { SessionHistory } from '../lib/session-history.js'
import { App } from '../lib/ui.js'

const records = Array.from({ length: 5000 }, (_, i) => ({
  header: { id: 's' + i, createdAt: 1700000000000 - i },
  live: i === 0,
}))
records.push({ header: { id: 'child', origin: 'subagent', createdAt: 1700000000001 } })
const reads = []
let lists = 0
let paints = 0
const repaint = () => paints++
const result = id => ({ status: 'fulfilled', value: { title: { title: 'title ' + id } } })
const services = {
  sessions: { get: id => id === 's0' ? { id } : undefined },
  sessionProjections: {
    getProjections: (session, keys) => {
      assert.deepEqual(keys, ['title'])
      return { values: { title: 'live ' + session.id } }
    },
    getProjectionsFromCache: ({ id }) => {
      if (id === 's1') return { values: { title: 'cached' } }
      if (id === 's2') return { values: { title: null } }
      if (id === 's3') throw new Error('unreadable checkpoint')
    },
  },
  sessionQuery: {
    async listSessions() { lists++; return records },
    async readTitleSnapshots(ids) { reads.push(ids); return ids.map(result) },
  },
}
const history = new SessionHistory({ get: key => services[key] }, () => new Set(['s4']))
const loading = history.load()
assert.equal(loading, history.load())
const rows = await loading
assert.equal(await history.load(), rows)
assert.equal(lists, 1)
assert.equal(rows.length, 5000)
assert.equal(rows.at(-1).id, 's4')
assert.equal(reads.length, 0)
history.show(['s300'], repaint)
history.show(['s0', 's1', 's2', 's3', 's5'], repaint)
await nextFrame()
assert.deepEqual(reads, [['s3', 's5']])
assert.deepEqual(rows.slice(0, 5).map(row => row.label), ['live s0', 'cached', 's2', 'title s3', 'title s5'])
history.show(['s0', 's3', 's5'], repaint)
await nextFrame()
assert.equal(reads.length, 1)
console.log('ok   history shares listings, excludes children, groups archives and reads only visible cache misses')

const app = new App({ cols: 44, rows: 22, on() {} })
app.setSession({ id: 's0', title: 'Test' })
let offscreenReads = 0
app.openSettings(new Proxy(rows, { get(target, key) {
  if (Number(key) > 0 && Number(key) < 4900) offscreenReads++
  return target[key]
} }))
app.setSettingsSelection(rows.length - 1)
const frame = app.render()
assert.equal(offscreenReads, 0)
assert.equal(app.hitRegions.filter(hit => hit.settingsIndex === rows.length - 1).length, 2)
assert(frame.cells.some(row => row.map(cell => cell.ch).join('').includes('s4')))
app.overlay = null
for (let i = 0; i < 2000; i++) app.addUser('turn ' + i)
app.render()
assert(app._blockLineCache.size < 24)
app.scrollTranscript(100000)
assert(app.render().cells.some(row => row.map(cell => cell.ch).join('').includes('turn 0')))
assert(app.scroll < 100000)
assert(app._blockLineCache.size <= 512, 'a deep scroll retained all rendered blocks')
let rowVisits = 0
const blockRows = app._blockRows
app._blockRows = function (...args) { rowVisits++; return blockRows.apply(this, args) }
app.scrollTranscript(-3)
app.render()
assert(rowVisits < 64, 'small scroll near the top revisited ' + rowVisits + ' blocks')
app._blockRows = blockRows
app.resetView()
app.setStatus('running')
app.streamChunk({ type: 'text-delta', text: 'partial' })
app.startTool({ callId: 't', name: 'test' })
app.setStatus('idle')
assert(!app.hasAnimation())
assert.equal(app.blocks.at(-1).status, 'error')
assert.equal(app.blocks[0].streaming, false)
console.log('ok   narrow history and long transcripts skip offscreen layout, interrupted tools stop animating')

// Compare the indexed viewport against a full forward layout, including
// gaps at page boundaries, invisible notes and adjacent tool cards.
const transcript = new App({ cols: 80, rows: 25, on() {} })
for (let i = 0; i < 135; i++) {
  transcript.addUser('message ' + i + ' 你好 '.repeat(i % 11))
  transcript.addNote('note ' + i + '\nmore context', 'system-reminder')
  for (const callId of ['a' + i, 'b' + i]) {
    transcript.startTool({ callId, name: 'echo', args: { i } })
    transcript.updateTool(callId, { status: 'ok', result: 'tool output ' + i + '\nsecond row' })
  }
  transcript.setAssistantText(i % 4 ? 'answer ' + i : '')
}
function checkWindow(width, height) {
  const all = []
  let previous
  for (const block of transcript.blocks) {
    const lines = transcript._blockRows(block, width)
    if (!lines.length) continue
    if (previous && !(block.kind === 'tool' && previous === 'tool')) all.push({ segs: [] })
    all.push(...lines)
    previous = block.kind
  }
  for (const distance of [1e6, 0, 1, 7, 43, 132, 513, all.length - height + 1, all.length - height - 2, 33]) {
    transcript.scroll = Math.max(0, distance)
    const { spans, offset } = transcript._transcriptWindow(width, height)
    const expected = Math.max(0, all.length - height - transcript.scroll)
    assert.equal(transcript.scroll, Math.max(0, Math.min(distance, all.length - height)))
    assert.deepEqual(spans.flat().slice(offset, offset + height), all.slice(expected, expected + height))
  }
}
checkWindow(54, 13)
transcript.toggleTool(transcript.blocks.at(-2))
checkWindow(54, 13)
transcript.toggleNote(transcript.blocks.at(-4))
checkWindow(54, 1)
transcript.setContextDetails('hide')
checkWindow(54, 17)
checkWindow(28, 23)
transcript.addUser('newest')
checkWindow(28, 23)
transcript.startAssistant()
transcript.streamChunk({ type: 'text-delta', text: 'first' })
checkWindow(28, 23)
const beforeStream = transcript._scrollIndex
transcript.streamChunk({ type: 'text-delta', text: '\nmore'.repeat(20) })
transcript._streamingRenderAt = Date.now() + 1000
transcript.scroll = 800
transcript._transcriptWindow(28, 23)
transcript._streamingRenderAt = 0
checkWindow(28, 23)
assert.equal(transcript._scrollIndex, beforeStream)
transcript.finalizeAssistant({ discard: true })
checkWindow(28, 23)
console.log('ok   scrolling matches a full layout across gaps, resize, expansion, hidden context and streaming')

// Compare the live tail with a full layout, including style, wrapping,
// definitions outside the viewport and a fence opened far above it.
for (const text of [
  '[ref]: https://example.org\n\n' + 'Some **mixed** [中文][ref] and 🧑‍💻\n\n'.repeat(600),
  '一二三四五六七八九'.repeat(2200),
  'aB34'.repeat(5000),
  '~~~js\n' + 'const result = call("中文");\n'.repeat(700),
]) {
  const live = new App({ cols: 80, rows: 25, on() {} })
  live.streamChunk({ type: 'reasoning-delta', text: 'thinking' })
  live.streamChunk({ type: 'text-delta', text })
  const block = live.blocks.at(-1)
  for (const width of [80, 39]) {
    const height = 23
    live.scroll = 0
    const start = live._transcriptWindow(width, height)
    assert(live._preview?.rows && live._preview.rows.length < 100)
    assert(!live._blockLineCache.has(block), 'live preview must not replace or allocate the full layout')
    const all = live._blockRows(block, width)
    assert.deepEqual(start.spans.flat().slice(start.offset), all.slice(-height))
    live._dropBlockLines(block)
    for (const distance of [10, 50, 600, 0]) {
      live.scroll = distance
      const { spans, offset } = live._transcriptWindow(width, height)
      const from = Math.max(0, all.length - distance - height)
      assert.deepEqual(spans.flat().slice(offset, offset + height), all.slice(from, from + height))
    }
    live._clearBlockCache()
  }
  live._transcriptWindow(80, 23)
  live.streamChunk({ type: 'text-delta', text: '\nlast' })
  live.finalizeAssistant()
  assert(!live._preview)
  const final = live._transcriptWindow(80, 23)
  assert(live._preview?.rows && !live._blockLineCache.has(block))
  const rows = live._blockRows(block, 80)
  assert.deepEqual(final.spans.flat().slice(final.offset), rows.slice(-23))
  assert.equal(block.text, text + '\nlast')
  assert(rows.some(row => row.segs.some(seg => seg.text.includes('last'))))
  assert(rows.at(-1).segs.some(seg => seg.text === 'dsh'))
}
console.log('ok   large live replies keep a bounded viewport, scroll exactly and settle with the full text and footer')

const queued = new App({ cols: 80, rows: 25, on() {} })
queued.streamChunk({ type: 'text-delta', text: 'queued **answer** 中文\n\n'.repeat(1000) })
const answer = queued.blocks[0]
queued.addUser('another request')
queued.applyInboxSplice({ target: 'next-turn', start: 0, inserted: [{ id: 'pending', content: [] }] })
queued.updateInboxBlock()
for (const distance of [0, 1, 3, 7, 50, 400]) {
  queued.scroll = distance
  const { spans, offset } = queued._transcriptWindow(69, 20)
  assert(queued._preview?.rows && !queued._blockLineCache.has(answer))
  const all = queued.blocks.flatMap((block, i) => [...(i ? [{ segs: [] }] : []), ...queued._blockRows(block, 69)])
  assert.deepEqual(spans.flat().slice(offset, offset + 20), all.slice(all.length - 20 - distance, all.length - distance))
  queued._dropBlockLines(answer)
}
queued._preview.time = 0
queued.streamChunk({ type: 'text-delta', text: 'continued' })
queued.scroll = 0
const updated = queued._transcriptWindow(69, 20)
assert(updated.spans.flat().some(row => row.segs.some(seg => seg.text.includes('continued'))))
queued.finalizeAssistant({ discard: true })
assert(!queued._preview && !queued.blocks.includes(answer))
console.log('ok   queued input below a long stream keeps the preview, gaps and scrolling correct')

// The beginning of this comment falls outside the synchronous preview.
const syntax = new App({ cols: 80, rows: 25, on() {} })
const corrected = Promise.withResolvers()
let repaints = 0
syntax._needsRepaint = () => { repaints++; corrected.resolve() }
syntax.setAssistantText('~~~js\n/*\n' + 'const highlighted = true\n'.repeat(900) + '*/\n~~~\n')
syntax.addSystem('resumed')
const draft = syntax._transcriptWindow(80, 24)
assert(syntax._preview?.worker && !syntax._blockLineCache.has(syntax.blocks[0]))
const staleWorker = syntax._preview.worker
const stopped = new Promise(resolve => staleWorker.once('exit', resolve))
syntax.setTheme('dracula')
syntax._transcriptWindow(64, 24)
assert(syntax._preview?.worker && syntax._preview.worker !== staleWorker)
await Promise.all([stopped, corrected.promise])
assert.equal(repaints, 1)
assert(!syntax._preview.worker && syntax._preview.rows)
const exact = syntax._transcriptWindow(64, 24)
const reference = [...syntax._blockRows(syntax.blocks[0], 64), { segs: [] }, ...syntax._blockRows(syntax.blocks[1], 64)]
assert.deepEqual(exact.spans.flat().slice(exact.offset), reference.slice(-24))
assert(draft.spans.flat().some(row => row.segs.some(seg => seg.text.includes('highlighted'))))
syntax._transcriptWindow(76, 24)
const closing = new Promise(resolve => syntax._preview.worker.once('exit', resolve))
syntax.resetView()
await closing
assert(!syntax._preview && repaints === 1)
console.log('ok   settled code regains full multiline colors and ignores stale work after resizing or clearing')

const large = new App({ cols: 80, rows: 25, on() {} })
const code = '~~~\n' + 'line\n'.repeat(4300) + '~~~'
for (let i = 0; i < 4; i++) {
  large.addUser('request ' + i)
  large.setAssistantText(code)
  large._blockRows(large.blocks.at(-1), 80)
}
assert(large._blockLineCache.size < 4)
assert(large._blockHeights.get(large.blocks[1]).height >= 4300)
const lineCost = large._cachedLineCost
large._blockRows(large.blocks.at(-1), 90)
assert.equal(large._cachedLineCost, lineCost, 'resize double counted the same rows')
large.scrollTranscript(Number.MAX_SAFE_INTEGER)
const top = large._transcriptWindow(90, 20)
assert(top.spans.flat().some(row => row.segs.some(seg => seg.text === 'request 0')))
large.resetView()
assert.equal(large._cachedLineCost, 0)
large.streamChunk({ type: 'text-delta', text: code })
large._transcriptWindow(80, 20)
assert(large._preview?.rows)
large.finalizeAssistant({ discard: true })
assert(!large._preview && large._cachedLineCost === 0 && !large.blocks.length)
console.log('ok   repeated oversized replies evict styled rows, keep scroll heights and release abandoned previews')

const delayed = Promise.withResolvers()
services.sessionQuery.readTitleSnapshots = (ids, signal) => {
  reads.push(ids)
  return delayed.promise
}
history.show(rows.slice(10, 50).map(r => r.id), repaint)
await nextFrame()
assert(reads.at(-1).length <= 16)
const oldBatch = reads.at(-1)
history.setTitle(oldBatch[0], 'new title')
history.remove(oldBatch[1])
history.show(['s91'], repaint)
services.sessionQuery.readTitleSnapshots = async ids => { reads.push(ids); return ids.map(result) }
delayed.resolve(oldBatch.map(result))
await nextFrame()
await nextFrame()
assert.equal(history.byId.get(oldBatch[0]).label, 'new title')
assert(!history.byId.has(oldBatch[1]))
assert.deepEqual(reads.at(-1), ['s91'])
assert.equal(history.byId.get('s91').label, 'title s91')
const late = Promise.withResolvers()
let titleSignal
services.sessionQuery.readTitleSnapshots = (ids, signal) => { titleSignal = signal; return late.promise }
history.show(['s92'], repaint)
await nextFrame()
history.close()
assert(titleSignal.aborted)
const before = paints
late.resolve([result('s92')])
await nextFrame()
assert.equal(paints, before)
assert.equal(history.byId.get('s92').label, 's92')
services.sessionQuery.readTitleSnapshots = async () => { throw new Error('bad archive') }
history.show(['s92'], repaint)
await nextFrame()
assert.equal(history.titles, null)
assert.equal(history.byId.get('s92').label, 's92')
const stale = Promise.withResolvers()
services.sessionQuery.listSessions = () => stale.promise
const closed = history.load()
history.close()
services.sessionQuery.listSessions = async () => records.slice(0, 2)
await history.load()
stale.resolve(records)
await assert.rejects(closed, { name: 'AbortError' })
assert.equal(history.rows.length, 2)
console.log('ok   late reads cannot undo live titles, deletion, scrolling, closing or a newer listing')

// Current 0.3 logs can be opened from the listing without scanning the
// entire workspace again. Read handles belong to the group even on abort.
const logs = records.slice(0, 12).map(({ header }) => ({ header, persisted: true, live: false, formatStatus: 'current' }))
const opened = []
const released = []
const live = new Map()
let wait = Promise.withResolvers()
let queryReads = 0
let readSignal
const storeServices = {
  sessionQuery: {
    listSessions: async () => structuredClone(logs),
    readTitleSnapshots: async ids => { queryReads++; return ids.map(result) },
  },
  sessions: { get: id => live.get(id) },
  sessionProjections: { getProjections: session => ({ values: { title: session.title } }) },
  sessionPersistence: {
    async open(id, mode, { signal }) {
      opened.push([id, mode])
      const { header } = logs.find(log => log.header.id === id)
      return {
        header: id === 's3' ? { ...header, createdAt: 0 } : header,
        async read(offset, limit, options) {
          assert.equal(offset, 0)
          assert.equal(limit, undefined)
          assert.equal(options.signal, signal)
          readSignal = signal
          await wait.promise
          if (id === 's2') throw new Error('corrupt log')
          return { events: ['earlier', 'latest ' + id].map(title => ({ type: 'session/title', data: { title } })) }
        },
        async close() { released.push(id) },
      }
    },
  },
}
const stored = new SessionHistory({ get: key => storeServices[key] }, () => new Set())
await stored.load()
stored.show(logs.map(log => log.header.id), repaint)
await nextFrame()
assert.equal(opened.length, 4)
assert(opened.every(([, mode]) => mode === 'read'))
stored.setTitle('s0', 'renamed')
live.set('s1', { title: 'new live title' })
stored.show(['s11', 's11'], repaint)
wait.resolve()
await nextFrame()
await nextFrame()
assert.equal(queryReads, 0)
assert.deepEqual(opened.map(([id]) => id), ['s0', 's1', 's2', 's3', 's11'])
assert.deepEqual(released.sort(), ['s0', 's1', 's11', 's2', 's3'])
assert.deepEqual(stored.rows.slice(0, 4).map(row => row.label), ['renamed', 'new live title', 's2', 's3'])
assert.equal(stored.byId.get('s11').label, 'latest s11')
wait = Promise.withResolvers()
stored.show(['s10'], repaint)
await nextFrame()
stored.close()
assert(readSignal.aborted)
const beforeClose = paints
wait.resolve()
await nextFrame()
assert.equal(released.at(-1), 's10')
assert.equal(paints, beforeClose)
assert.equal(stored.byId.get('s10').label, 's10')
logs[11].header = { ...logs[11].header, createdAt: 1 }
logs[11].formatStatus = 'historical'
stored.invalidate()
await stored.load()
assert.equal(stored.byId.get('s11').label, 's11')
stored.show(['s11'], repaint)
await nextFrame()
assert.equal(queryReads, 1)
assert.equal(stored.byId.get('s11').label, 'title s11')
console.log('ok   bounded title reads close on success, error and abort, respect live changes and guard reused ids')

const searchServices = { sessionQuery: { listSessions: async () => records } }
const searchable = new SessionHistory({ get: key => searchServices[key] }, () => new Set(['s4']))
assert.equal(searchable.searchable, false)
const searching = Promise.withResolvers()
const releaseSearch = Promise.withResolvers()
const queries = []
searchServices.sessionSearch = {
  async search({ query }, options) {
    queries.push([query, options.continuation])
    if (query === 'old') {
      searching.resolve(options.signal)
      await releaseSearch.promise
    }
    return {
      complete: options.continuation, items: [
        { sessionId: 'child', title: 'hidden' },
        { sessionId: 's4', title: 'A\nB', match: { snippet: '测试\r\n\x1b\t正文' } },
      ],
    }
  },
}
assert(searchable.searchable)
const never = () => assert.fail('stale result was rendered')
const debounce = searchable.search('skip', never)
const prior = searchable.search('old', never)
const signal = await searching.promise
const results = []
const current = searchable.search('测试', (rows, result) => results.push([rows, result.complete]))
assert(signal.aborted)
releaseSearch.resolve()
await Promise.all([debounce, prior, current])
assert.deepEqual(queries, [['old', false], ['测试', false], ['测试', true]])
assert.deepEqual(results.map(([, complete]) => complete), [false, true])
const hits = results[1][0]
assert.equal(hits.length, 1)
assert.deepEqual([hits[0].archived, hits[0].label, hits[0].excerpt], [true, 'A B', '测试 正文'])
assert.equal(searchable.byId.get('s4').label, 's4')
const abandoned = searchable.search('closed', never)
searchable.close()
await abandoned
assert.equal(queries.length, 3)
console.log('ok   session search coalesces edits, cancels stale work and keeps archived, single-line excerpts separate')
