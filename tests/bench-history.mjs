// Opt in with node tests/host-live.test.mjs --bench-history on dsh 0.3.
// Use the host's own zstd writer in the test's temporary home. Timings are
// observations, never pass/fail thresholds or measurements of a cold OS cache.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

const sessions = 128
const turns = 8192
const runs = 20
const longId = 'bench-0'

async function seed(store, index) {
  const id = 'bench-' + index
  const createdAt = Date.now() - 3600000 + index
  const writer = await store.create({ id, cwd: process.cwd(), createdAt, version: 4, isSeeded: false })
  let seq = 0
  const batch = []
  function event(type, data, surfaceOp) {
    batch.push({ type, time: createdAt + seq, seq: seq++, data, ...(surfaceOp && { surfaceOp }) })
  }
  try {
    for (let turn = 1; turn <= (index ? 64 : turns); turn++) {
      const message = {
        role: 'user', source: { kind: 'user' }, id: 'u' + turn,
        content: [{ type: 'text', text: 'Question ' + turn }],
      }
      event('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
      event('turn/start', { turn })
      event('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
      event('step/start', { turn, step: 1 })
      event('user/message', message, 'append')
      if (turn === 1) event('session/title', { title: 'History ' + index, messageSeqs: [seq - 1], source: { kind: 'fallback' } })
      event('assistant/message', {
        turn, step: 1, stream: [],
        message: {
          role: 'assistant', id: 'a' + turn, source: { kind: 'model', provider: 'fixture', model: 'first' },
          content: [{ type: 'text', text: '## Answer ' + turn + '\n\nA **Markdown** sample 中文\n\n- one\n- two' }],
        },
      }, 'append')
      event('step/end', { turn, step: 1 })
      event('turn/end', { turn, reason: { kind: 'completed' } })
      if (turn % 16 === 0) await writer.append(batch.splice(0))
    }
    if (batch.length) await writer.append(batch)
  } finally {
    await writer.close()
  }
}

function summary(samples) {
  samples.sort((a, b) => a - b)
  const percentile = p => +samples[Math.ceil(samples.length * p) - 1].toFixed(3)
  return { n: samples.length, median: percentile(0.5), p95: percentile(0.95) }
}

export async function benchmarkHistory({ ctx, tui, input, Terminal, App, SessionMetrics, getApp }) {
  const store = ctx.get('sessionPersistence')
  for (let i = 0; i < sessions; i++) await seed(store, i)
  const metrics = {}
  const storeLists = new Set()
  const visibleRows = new Set()
  const record = (name, ms) => (metrics[name] ??= []).push(ms)
  const paint = Terminal.prototype.paint
  const agents = ctx.get('agents')
  const resume = agents.resume
  const reset = SessionMetrics.prototype.reset
  const setMetrics = App.prototype.setMetrics
  const render = App.prototype.render
  const settings = ctx.get('settings')
  const describe = settings.describe
  const settingsReads = new Set()
  const list = store.list
  const open = store.open
  const projections = ctx.get('sessionProjections')
  const projectionMethods = projections
    ? ['getProjections', 'snapshot'].filter((name) => typeof projections[name] === 'function')
    : []
  const projectionFns = Object.fromEntries(projectionMethods.map((name) => [name, projections[name]]))
  let scans = []
  let onPaint
  let phase
  settings.describe = function (...args) {
    const start = performance.now()
    try { return describe.apply(this, args) }
    finally {
      if (phase && !phase.paintStart) {
        phase.settingsMs += performance.now() - start
        phase.reads++
      }
    }
  }
  // The plugin's replay is synchronous, from metrics.reset() through its
  // first setMetrics(). Exclude construction and later projection updates.
  agents.resume = async function (...args) {
    phase.hostStart = performance.now()
    phase.resumeActive = true
    try {
      return await resume.apply(this, args)
    } finally {
      phase.resumeActive = false
      phase.hostEnd = performance.now()
    }
  }
  SessionMetrics.prototype.reset = function (...args) {
    if (phase?.hostEnd) phase.replayStart ??= performance.now()
    return reset.apply(this, args)
  }
  App.prototype.setMetrics = function (...args) {
    const result = setMetrics.apply(this, args)
    if (phase?.replayStart && this.sessionId === longId) phase.replayEnd ??= performance.now()
    return result
  }
  App.prototype.render = function (...args) {
    if (phase?.replayEnd && this.sessionId === longId) phase.paintStart ??= performance.now()
    return render.apply(this, args)
  }
  store.list = async function (...args) {
    const start = performance.now()
    try { return await list.apply(this, args) }
    finally { scans.push(performance.now() - start) }
  }
  store.open = async function (...args) {
    const start = performance.now()
    try {
      const handle = await open.apply(this, args)
      if (phase?.resumeActive && typeof handle?.read === 'function' && !handle.read.__benchHistoryWrapped) {
        const read = handle.read
        const wrapped = async function (...readArgs) {
          const readStart = performance.now()
          try { return await read.apply(this, readArgs) }
          finally { if (phase?.resumeActive) phase.resumeReadMs += performance.now() - readStart }
        }
        wrapped.__benchHistoryWrapped = true
        handle.read = wrapped
      }
      return handle
    } finally {
      if (phase?.resumeActive) phase.resumeOpenMs += performance.now() - start
    }
  }
  for (const name of projectionMethods) {
    projections[name] = function (...args) {
      const start = performance.now()
      try { return projectionFns[name].apply(this, args) }
      finally { if (phase?.resumeActive) phase.resumeProjectionMs += performance.now() - start }
    }
  }
  Terminal.prototype.paint = function (screen) {
    const result = paint.call(this, screen)
    onPaint?.(getApp(), performance.now(), screen)
    return result
  }
  try {
    ctx.get('tuiStartup').resume = longId
    for (let i = 0; i <= runs; i++) {
      phase = { settingsMs: 0, reads: 0, resumeOpenMs: 0, resumeReadMs: 0, resumeProjectionMs: 0 }
      const ready = Promise.withResolvers()
      const complete = Promise.withResolvers()
      const previous = getApp()
      const timeout = AbortSignal.timeout(30000)
      const fail = () => {
        const app = getApp()
        const stage = !firstFrame ? 'resume' : !firstList ? 'list' : 'titles'
        const info = [app?.sessionId, app?.blocks.length, app?.blocks.at(-1)?.text, app?.settingsItems[0]?.label]
        const waiting = firstFrame ? complete : ready
        waiting.reject(new Error(stage + ' timed out on run ' + i + ': ' + info.join(' ')))
      }
      let firstFrame, firstList, allTitles
      timeout.addEventListener('abort', fail)
      onPaint = (app, time, screen) => {
        if (!firstFrame) {
          if (app === previous || app?.sessionId !== longId || app.blocks.length < turns * 2) return
          firstFrame = time
          ready.resolve(screen)
        } else if (!allTitles && app.overlay === 'settings' && app.settingsItems.length >= sessions) {
          firstList ??= time
          const visible = app.hitRegions.filter(hit => hit.kind === 'settings-item')
          if (visible.length && visible.every(hit => app.settingsItems[hit.settingsIndex].resolved)) {
            allTitles = time
            complete.resolve(visible.map(hit => app.settingsItems[hit.settingsIndex]))
          }
        }
      }
      const start = performance.now()
      const fiber = ctx.plugin(tui, { defaultProvider: 'fixture', defaultModel: 'first', startupCheck: 'off' })
      try {
        await fiber
        const frame = await ready.promise
        assert(frame.cells.some(row => row.map(cell => cell.ch).join('').includes('Answer ' + turns)))
        const { hostStart, hostEnd, replayStart, replayEnd, paintStart } = phase
        assert(start <= hostStart && hostStart <= hostEnd && hostEnd <= replayStart && replayStart <= replayEnd
          && replayEnd <= paintStart && paintStart <= firstFrame, 'expected resume, replay and paint in order')
        const app = getApp()
        assert(app._blockLineCache.size < 32)
        scans = []
        const open = performance.now()
        input.send('/sessions\r')
        const visible = await complete.promise
        assert(visible.every(item => item.label !== item.sessionId))
        assert(scans.length > 0)
        if (i) {
          storeLists.add(scans.length)
          visibleRows.add(new Set(visible).size)
          record('resumeFrame', firstFrame - start)
          record('agentsResume', hostEnd - hostStart)
          record('tuiReplay', replayEnd - replayStart)
          record('firstPaint', firstFrame - paintStart)
          record('otherStartup', hostStart - start + (replayStart - hostEnd) + (paintStart - replayEnd))
          record('settingsDescribeTotal', phase.settingsMs)
          settingsReads.add(phase.reads)
          record('listFrame', firstList - open)
          record('visibleTitles', allTitles - open)
          record('storeListTotal', scans.reduce((a, b) => a + b, 0))
          record('storeListFirst', scans[0])
          record('resumeOpen', phase.resumeOpenMs)
          record('resumeRead', phase.resumeReadMs)
          record('resumeProjection', phase.resumeProjectionMs)
          app.overlay = null
          const render = delta => {
            const from = performance.now()
            app.scrollTranscript(delta)
            app.render()
            return performance.now() - from
          }
          for (let j = 0; j < 30; j++) record('pageUp', render(30))
          record('firstJumpToTop', render(Number.MAX_SAFE_INTEGER))
          const maxScroll = app.scroll
          assert(maxScroll > 100010)
          for (let j = 0; j < 30; j++) record('nearTop', render(j % 2 ? 30 : -30))
          for (let j = 0; j < 30; j++) record('randomJump', render((j * 7919 % maxScroll) - app.scroll))
          app.scroll = 100000
          input.send('\x1b[5~')
          assert.equal(app.scroll, 100010)
          input.send('\x1b[6~')
          assert.equal(app.scroll, 100000)
        }
      } finally {
        onPaint = null
        timeout.removeEventListener('abort', fail)
        await fiber.dispose()
      }
    }
    return {
      syntheticSessions: sessions, turns, settingsReads: [...settingsReads], visibleRows: [...visibleRows], storeLists: [...storeLists],
      ms: Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, summary(v)])),
    }
  } finally {
    agents.resume = resume
    settings.describe = describe
    SessionMetrics.prototype.reset = reset
    App.prototype.setMetrics = setMetrics
    App.prototype.render = render
    Terminal.prototype.paint = paint
    store.list = list
    store.open = open
    for (const name of projectionMethods) projections[name] = projectionFns[name]
  }
}
