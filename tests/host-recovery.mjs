// Exercise dsh's recovery and tool dispatch with real pi-ai requests to the
// local SSE fixture. The only tool waits for its caller's abort signal.
import assert from 'node:assert/strict'

export async function testRecovery({ ctx, agent, app, input, until, report, replies, loopback, screen, requests }) {
  const session = String(agent.session.id)
  const idle = () => agent.status === 'idle' && app.status === 'idle' && !app.hasAnimation()
  const events = type => agent.session.snapshotEvents().filter(e => e.type === type)
  const retries = () => events('llm/retry').length
  const attempts = () => events('llm/retry-started').length
  const retryPolicy = { mode: 'normal', maxRetries: 1, backoff: { initialDelayMs: 200, maxDelayMs: 5000, jitterRatio: 0 } }
  await ctx.get('settings').update('llm-pi-ai', { providers: { loopback: { ...loopback, retryPolicy } } })
  const before = requests()
  replies.push({ text: 'uncommitted prefix', stall: true }, { text: 'retried successfully' })
  input.send('retry a stalled stream\r')
  await until(() => screen().includes('uncommitted prefix'), 'provisional output before retry')
  await until(() => idle() && screen().includes('retried successfully'), 'automatic retry after idle timeout')
  assert.equal(retries(), 1)
  assert.equal(attempts(), 1)
  assert.equal(requests(), before + 2)
  assert(!app.blocks.some(b => b.streaming || b.text?.includes('uncommitted prefix')))
  assert.equal(app.blocks.filter(b => b.text === 'retried successfully').length, 1)
  report.push('ok   real retry replaces provisional output after an SSE idle timeout')

  replies.push({ status: 503, text: 'try later', headers: { 'retry-after-ms': '5000' } })
  input.send('cancel retry delay\r')
  await until(() => retries() === 2 && app.status === 'running', 'backoff before retry')
  input.send('\x1b')
  await until(idle, 'cancel retry backoff')
  assert.equal(attempts(), 1)
  assert.equal(requests(), before + 3)
  replies.push({ status: 503, text: 'unavailable' }, { status: 503, text: 'retry exhausted' })
  input.send('exhaust retry allowance\r')
  await until(() => idle() && app.blocks.some(b => b.text?.includes('retry exhausted')), 'bounded retry failure')
  assert.equal(retries(), 3)
  assert.equal(attempts(), 2)
  assert.equal(requests(), before + 5)
  report.push('ok   Esc cancels backoff and the next turn gets its own bounded retry allowance')

  const ran = []
  let signal
  const unregister = ctx.get('tools').register({
    name: 'fixture_wait', description: 'Loopback test only',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute({ id }, exec) {
      ran.push(id)
      if (id === 'second_call') {
        signal = exec.signal
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        signal.throwIfAborted()
      }
      return id + ' result'
    },
  })
  try {
    replies.push({ text: 'step one', tool: 'first_call' }, { text: 'step two', tool: 'second_call' })
    input.send('cancel the second tool\r')
    await until(() => signal && app.hasAnimation() && screen().includes('step two'), 'second tool is running')
    assert.deepEqual(ran, ['first_call', 'second_call'])
    input.send('\x1b')
    await until(() => signal.aborted && idle(), 'stop second tool')
    const tools = app.blocks.filter(b => b.kind === 'tool' && b.name === 'fixture_wait')
    assert.deepEqual(tools.map(b => [b.callId, b.status]), [['first_call', 'ok'], ['second_call', 'error']])
    assert.equal(tools[0].result, 'first_call result')
    assert(!app.blocks.some(b => b.streaming || b.status === 'running'))
    replies.push({ text: 'after tool interruption' })
    input.send('continue after tool cancellation\r')
    await until(() => idle() && screen().includes('after tool interruption'), 'send after tool interruption')
    assert.equal(requests(), before + 8)
    assert.equal(app.sessionId, session)
    assert.equal(replies.length, 0)
    report.push('ok   Esc during the second tool step preserves the first result and allows a new turn')
  } finally {
    unregister()
  }
}
