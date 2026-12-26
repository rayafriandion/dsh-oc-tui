// node --expose-gc tests/host-live.test.mjs --stress-stream
// Keep the real loop, log and TTY, but pace bursts at the adapter so transport
// buffering doesn't hide a slow renderer. Timing and memory are observations.
import assert from 'node:assert/strict'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { setTimeout as pause } from 'node:timers/promises'

const workloads = [
  ['prose', i => 'Paragraph ' + i + ' with **emphasis** and 中文 mixed prose.\n\n'],
  ['cjk', () => '连续的宽字符增量输出'.repeat(4)],
  ['code', i => 'const value' + i + ' = compute(' + i + ', "中文")\n'],
  ['cancel', i => 'Interruptible progress ' + i + ' **in flight**.\n\n'],
]
const mb = bytes => +(bytes / 1024 / 1024).toFixed(2)
const ms = n => +n.toFixed(2)

export async function stressStreaming({ agent, app, input, until, scenarios, screen }) {
  const rounds = Number(process.env.DSH_TUI_STRESS_ROUNDS ?? 1)
  assert(Number.isSafeInteger(rounds) && rounds > 0)
  const session = app.sessionId
  const samples = []
  const idle = () => app.status === 'idle' && agent.status === 'idle' && !app.hasAnimation()
  const render = app.render
  for (let round = 0; round < rounds; round++) {
    for (const [name, chunk] of workloads) {
      const cancel = name === 'cancel'
      const title = name + '-' + round
      const total = 4096
      const prefix = title + '\n\n' + (name === 'code' ? '~~~js\n' : '')
      const suffix = (name === 'code' ? '~~~\n' : '') + '\nDone ' + title
      const expected = prefix + Array.from({ length: total }, (_, i) => chunk(i)).join('')
      let delivered = 0
      let canceledAt
      let highlightStarted, highlightDone
      const renders = []
      let maxSettled = 0
      let peak = 0
      let maxRss = 0
      const sample = () => {
        const { heapUsed, rss } = process.memoryUsage()
        peak = Math.max(peak, heapUsed)
        maxRss = Math.max(maxRss, rss)
        return heapUsed
      }
      async function* generate(signal) {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: prefix }
        for (let i = 0; i < total; i++) {
          signal.throwIfAborted()
          yield { type: 'text-delta', index: 0, text: chunk(i) }
          delivered++
          if (delivered % 8 === 0) await pause(12)
          if (delivered === total / 2) {
            input.send('\x1b[5~')
            assert.equal(app.scroll, 10)
            input.send('\x1b[6~')
            assert.equal(app.scroll, 0)
          }
        }
        if (cancel) {
          canceledAt = performance.now()
          input.send('\x1b')
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
          signal.throwIfAborted()
        }
        yield { type: 'text-delta', index: 0, text: suffix }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: expected + suffix } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      scenarios.push({ generate })
      global.gc?.()
      const initial = sample()
      const delay = monitorEventLoopDelay({ resolution: 10 })
      app.render = function () {
        const start = performance.now()
        const frame = render.call(this)
        const elapsed = performance.now() - start
        if (this._streamingAssistant?.streaming) renders.push(elapsed)
        else if (delivered === total) {
          maxSettled = Math.max(maxSettled, elapsed)
          if (this._preview?.worker) highlightStarted ??= start
          else if (highlightStarted) highlightDone ??= performance.now()
        }
        sample()
        return frame
      }
      delay.enable()
      const start = performance.now()
      let elapsed
      try {
        input.send('stress ' + title + '\r')
        await until(() => delivered > 0 && app.blocks.some(b => b.streaming) && screen().includes('▍'), 'live ' + title)
        await until(idle, 'settle ' + title, 180000)
        elapsed = performance.now() - start
        await until(() => maxSettled > 0, 'paint final ' + title)
        if (highlightStarted) {
          await until(() => { sample(); return highlightDone }, 'full syntax colors ' + title)
          assert(app._preview?.rows, 'background highlighting failed')
        }
        await pause(40)
        assert.equal(delivered, total)
        assert(renders.length > 1)
        assert.equal(app.sessionId, session)
        const last = app.blocks.findLast(b => b.kind === 'assistant')
        assert(last.text === expected + (cancel ? '' : suffix), 'streamed text differs from expected ' + title)
        assert(!app.blocks.some(b => b.streaming))
        if (!cancel) assert(screen().includes('Done ' + title))
      } finally {
        delay.disable()
        delete app.render
      }
      global.gc?.()
      const after = sample()
      renders.sort((a, b) => a - b)
      samples.push({
        title, delivered, chars: expected.length, elapsedMs: ms(elapsed),
        ...(cancel && { cancelMs: ms(start + elapsed - canceledAt) }),
        ...(highlightDone && { fullColorMs: ms(highlightDone - highlightStarted) }),
        liveFrames: renders.length, p95RenderMs: ms(renders[Math.ceil(renders.length * 0.95) - 1]),
        maxRenderMs: ms(renders.at(-1)), maxSettledMs: ms(maxSettled),
        p95LoopMs: ms(delay.percentile(95) / 1e6), maxLoopMs: ms(delay.max / 1e6),
        cachedLines: [...app._blockLineCache.values()].reduce((sum, entry) => sum + entry.lines.length, app._preview?.rows?.length ?? 0),
        heapBeforeMiB: mb(initial), peakHeapMiB: mb(peak), heapAfterMiB: mb(after), peakRssMiB: mb(maxRss),
      })
    }
  }
  scenarios.push({ text: 'stress recovered' })
  input.send('after stress\r')
  await until(() => idle() && screen().includes('stress recovered'), 'new turn after stress')
  assert.equal(app.sessionId, session)
  global.gc?.()
  const beforeClearMiB = mb(process.memoryUsage().heapUsed)
  app.resetView()
  global.gc?.()
  return { forcedGcBetweenTurns: !!global.gc, beforeClearMiB, afterClearMiB: mb(process.memoryUsage().heapUsed), samples }
}
