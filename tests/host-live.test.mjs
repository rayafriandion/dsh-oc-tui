// Real host services, session log and agent loop, driven through the TUI's TTY.
// The pi-ai transport talks only to a loopback fixture.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { hasHostFixture, hostRuntime } from './host-runtime.mjs'

const host = hostRuntime()
if (!hasHostFixture(host)) {
  console.log('skip host-live tests (requires dsh 0.2.2-rc.5, 0.3.0-rc.3–5 or 0.4.0-rc.2)')
  process.exit(0)
}
const modern = !host.version.startsWith('0.2.')
const v4 = host.version.startsWith('0.4.')
const benchHistory = process.argv.includes('--bench-history')
const stressStream = process.argv.includes('--stress-stream')
if (benchHistory || stressStream) assert(modern, 'benchmarks require dsh 0.3 or later')
console.log('Testing dsh ' + host.version)
const root = process.env.DSH_TUI_TEST_ROOT ? pathToFileURL(resolve(process.env.DSH_TUI_TEST_ROOT) + '/').href : new URL('../', import.meta.url).href
const home = mkdtempSync(join(tmpdir(), 'tui-rc5-host-'))
process.env.DSH_HOME = home
process.env.DSH_TUI_LOCALE = 'en'
process.env.DSH_TUI_FIXTURE_KEY = 'test-only'
const originalEntry = process.argv[1]
process.argv[1] = host.entry
const { Context, Service } = await host.load('cordis')
const { LlmAdapter, ReasoningEffortId } = await host.load('dsh-llm')
const { Terminal } = await import(root + 'lib/term.js')
const { App } = await import(root + 'lib/ui.js')
const tui = await import(root + 'lib/index.js')
const { teamSnapshot } = await import(root + 'lib/team.js')
const realIn = Object.getOwnPropertyDescriptor(process, 'stdin')
const realOut = Object.getOwnPropertyDescriptor(process, 'stdout')
class Input extends EventEmitter {
  isTTY = true
  setRawMode() {}
  resume() {}
  pause() {}
  send(text) { this.emit('data', Buffer.from(text)) }
}
class Output extends EventEmitter {
  isTTY = true; columns = 120; rows = 40
  write() { return true }
}
const input = new Input()
Object.defineProperty(process, 'stdin', { configurable: true, value: input })
Object.defineProperty(process, 'stdout', { configurable: true, value: new Output() })
const report = []
let app
const render = App.prototype.render
App.prototype.render = function (...args) { app = this; return render.apply(this, args) }
let lastFrame = ''
const paint = Terminal.prototype.paint
Terminal.prototype.paint = function (screen) {
  lastFrame = screen.cells.map((row) => row.map((cell) => cell.ch ?? '').join('')).join('\n')
  return paint.call(this, screen)
}
const pause = () => new Promise((resolve) => setTimeout(resolve, 25))
async function until(check, label, timeout = 12000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (check()) return; await pause() }
  throw new Error('Timed out: ' + label + '\n' + lastFrame)
}
const requests = []
const scenarios = []
const replies = []
let piRequests = 0
const server = createServer((req, res) => {
  req.resume()
  piRequests++
  const reply = replies.shift() ?? { status: 400, text: 'unexpected request' }
  if (reply.status) {
    res.writeHead(reply.status, { 'Content-Type': 'application/json', ...reply.headers })
    res.end(JSON.stringify({ error: { message: reply.text } }))
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
    id: 'chatcmpl-local', object: 'chat.completion.chunk', created: 1, model: 'local',
    choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n')
  send({ role: 'assistant', content: reply.text })
  if (reply.stall) return
  if (reply.tool) {
    send({ tool_calls: [{ index: 0, type: 'function', id: reply.tool,
      function: { name: 'fixture_wait', arguments: JSON.stringify({ id: reply.tool }) } }] })
  }
  send({}, reply.tool ? 'tool_calls' : 'stop')
  res.end('data: [DONE]\n\n')
})
const longModel = 'very-long-model-' + 'abcdefghij'.repeat(12) + '-end'
class Adapter extends LlmAdapter {
  async resolveModel(provider, id) {
    return {
      provider, id, name: id, input: ['text'],
      reasoning: { efforts: ['low', 'high'].map((id) => ({ id: ReasoningEffortId(id), name: id })), defaultEffort: ReasoningEffortId('low') },
    }
  }
  async *stream(options) {
    requests.push({ provider: options.provider, model: options.model, effort: options.reasoningEffort })
    const scenario = scenarios.shift()
    if (scenario?.generate) return yield* scenario.generate(options.signal)
    const text = scenario?.text ?? 'rc5 answer ' + requests.length
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    if (scenario?.wait) await scenario.wait
    if (scenario?.fail) throw new Error('fixture transport ended early')
    if (scenario?.stall) await new Promise(resolve => {
      if (options.signal.aborted) resolve()
      else options.signal.addEventListener('abort', resolve, { once: true })
    })
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
const ctx = new Context()

async function testSessionTabs() {
  const first = app
  const parent = ctx.get('agents').list()[0]
  parent.model.select({ provider: 'fixture', model: 'first' })
  await until(() => first.model === 'first', 'restore fixture route')
  const click = hit => input.send('\x1b[<0;' + (hit.x + 1) + ';1M')
  const agents = () => ctx.get('agents').list()
  if (v4) await ctx.get('agentTeams').setEnabled(parent, true)
  const gate = Promise.withResolvers()
  scenarios.push({ text: 'alpha stream', wait: gate.promise }, { text: 'beta stream', stall: true })
  let second
  try {
    input.send('alpha input\r')
    await until(() => lastFrame.includes('alpha stream') && first.status === 'running', 'first tab streaming')
    input.send('draft A')
    click(first.hitRegions.find(hit => hit.kind === 'tab-new'))
    await until(() => app.titleScreen && app.sessionTabs.length === 2, 'new tab from a running session')
    assert(app.sessionTabs[0].running)
    input.send('\x0e')
    assert.equal(app.sessionTabs.length, 2)
    input.send('beta input\r')
    await until(() => agents().length === 2 && lastFrame.includes('beta stream'), 'concurrent second session')
    second = app
    if (v4) assert(ctx.get('agentTeams').isEnabled(agents().find(agent => agent !== parent)))
    assert(second.sessionTabs.every(tab => tab.running))
    assert(!lastFrame.includes('alpha stream'))
    input.send('\x17')
    assert.equal(agents().length, 2)
    assert.equal(app, second)
    input.send('draft B')
    input.send('\x1b[1;5D')
    assert.equal(app, first)
    assert.equal(app.inputText, 'draft A')
    assert(!lastFrame.includes('beta stream'))
    input.send('\x1b[1;5C')
    assert.equal(app.inputText, 'draft B')
    input.send('\x15')
    input.send('\x1b')
    await until(() => second.status === 'idle', 'cancel only the second turn')
    assert.equal(parent.status, 'running')
  } finally {
    gate.resolve()
  }
  await until(() => first.status === 'idle' && !second.sessionTabs[0].running, 'background completion')
  assert.equal(app, second)
  assert.equal(first.blocks.filter(b => b.text === 'alpha stream' && !b.streaming).length, 1)
  assert(!second.blocks.some(b => b.text === 'alpha stream'))
  const secondId = second.sessionId
  const secondTitle = second.tabTitle()
  input.send('/resume ' + first.sessionId + '\r')
  await until(() => app === first, 'focus an already open session')
  assert.equal(app.inputText, 'draft A')
  assert.equal(app.sessionTabs.length, 2)
  input.send('\x15')
  click(app.hitRegions.find(hit => hit.kind === 'tab-close' && hit.index === 1))
  await until(() => agents().length === 1 && app.sessionTabs.length === 1, 'release inactive handle')
  input.send('/sessions\r')
  await until(() => app.settingsItems.some(item => item.sessionId === secondId), 'closed session in history')
  app.setSettingsSelection(app.settingsItems.findIndex(item => item.sessionId === secondId))
  input.send('\r')
  await until(() => app.sessionId === secondId && agents().length === 2, 'history opens in a separate tab')
  assert.equal(first.overlay, null)
  assert.equal(app.tabTitle(), secondTitle)
  assert.equal(app.sessionTabs.length, 2)
  input.send('\x17')
  await until(() => agents().length === 1 && app === first, 'close active tab')
  input.send('/new\r')
  await until(() => app.titleScreen && app.sessionTabs.length === 2, '/new opens a welcome tab')
  input.send('/resume ' + secondId + '\r')
  await until(() => app.sessionId === secondId, 'resume in the welcome tab')
  assert.equal(app.sessionTabs.length, 2)
  click(app.hitRegions.find(hit => hit.kind === 'session-tab' && hit.index === 0))
  assert.equal(app, first)
  input.send('/rewind last conversation\r')
  await until(() => agents().length === 3 && app.sessionTabs.length === 3 && app !== first, 'rewind in a new tab')
  assert.notEqual(app.sessionId, first.sessionId)
  const child = agents().find(agent => agent.session.id === app.sessionId)
  assert.equal(child.session.header.parentSession, first.sessionId)
  assert.equal(child.session.header.isSeeded, true)
  assert.equal(child.inbox.nextTurn.length, 0)
  assert(!app.blocks.some(block => block.text === 'alpha input'))
  input.send('\x1b[1;5C')
  assert.equal(app, first)
  assert(first.blocks.some(block => block.text === 'alpha input'))
  report.push('ok   independent concurrent streams, drafts, cancellation, tab close and history resume')
  report.push('ok   conversation rewind preserves the parent tab')
  if (v4) {
    input.send('/fork\r')
    await until(() => agents().length === 4 && app !== first && app.blocks.some(block => block.text === 'alpha input'), 'fork keeps final prompt')
    const forkId = app.sessionId
    assert(app.blocks.some(block => block.text === 'alpha stream'))
    input.send('\x17')
    await until(() => agents().length === 3, 'release the fork')
    input.send('/sessions\r')
    await until(() => app.settingsItems.some(row => row.sessionId === forkId), 'find fork for deletion')
    app.setSettingsSelection(app.settingsItems.findIndex(row => row.sessionId === forkId))
    const store = ctx.get('sessionPersistence')
    const lock = await store.reserveDeletion(forkId)
    try {
      input.send('\x04\x04')
      await until(() => lastFrame.includes('delete session'), 'store refuses deletion of a locked session')
      assert(await store.stat(forkId))
    } finally { await lock.release() }
    input.send('\x04\x04')
    await until(() => !app.settingsItems.some(row => row.sessionId === forkId), 'delete fork through backend')
    assert.equal(await store.stat(forkId), undefined)
    assert(await store.stat(first.sessionId))
    report.push('ok   team inheritance, completed turn fork and lock-aware deletion')
  }
}

const fibers = []
async function mount(name, config = {}) {
  const module = await host.load(name)
  const fiber = ctx.plugin(module.default ?? module, config)
  fibers.push([name, fiber])
  await fiber
  return fiber
}
let tuiFiber
let failure
try {
  await mount('cordis-plugin-timer')
  if (modern) {
    await mount('dsh-session-store')
    await mount('dsh-session-data-persisted')
  }
  await mount('dsh-session-projection')
  if (!modern) await mount('dsh-session')
  await mount('dsh-agent')
  await mount('dsh-system-prompt')
  await mount('dsh-tools')
  await mount(modern ? 'dsh-tool-registry-native' : 'dsh-tool-executor-native')
  await mount('dsh-llm')
  await mount('dsh-session-persistence-jsonl', { root: join(home, 'sessions'), compression: benchHistory ? 'zstd' : 'none' })
  if (modern) {
    await mount('dsh-session-title', { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 })
    await mount('dsh-session-query-sqlite', { path: ':memory:', openAt: 'never' })
    if (v4) await mount('dsh-session-search-sqlite', { indexPath: ':memory:' })
  }
  await mount('dsh-agent-loop')
  await mount('dsh-fs-local')
  await mount('dsh-working-directory')
  await mount('dsh-subagent')
  await mount('dsh-agent-team')
  const profile = join(home, 'profile')
  mkdirSync(profile)
  const patchPath = join(profile, 'cordis.patch.yml')
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'tui-rc5-test', private: true, dsh: { profile: { bundles: [] } } }))
  const rows = [
    { id: 'config-editor', name: '@deepseek-ai/dsh-config-editor' },
    { id: 'settings', name: '@deepseek-ai/dsh-settings' },
    { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model', config: { provider: 'fixture', model: 'first' } },
    { id: 'renamed-web', name: '@deepseek-ai/dsh-web' },
    { id: 'renamed-web-api', name: '@deepseek-ai/dsh-web-deepseek-api' },
    { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: {
      providers: { custom: { api: 'google-generative-ai', baseURL: 'http://127.0.0.1:1', models: [{ id: 'gemini-fixture' }, { id: longModel }] } },
    } },
  ]
  if (v4) {
    rows.push({ id: 'auxiliary-model', name: '@deepseek-ai/dsh-auxiliary-model' })
    for (const task of ['session-title', 'translation', 'timeline-report', 'auto-review']) {
      rows.push({ id: 'auxiliary-model-' + task, name: '@deepseek-ai/dsh-auxiliary-model/slot' })
    }
  }
  const patches = [{ insert: rows }]
  writeFileSync(patchPath, JSON.stringify(patches))
  const configPath = join(profile, 'cordis.yml')
  writeFileSync(configPath, '[]')
  ctx.provide('profileContext', {
    name: 'test', dir: profile, patchPath, home, cwd: process.cwd(), installAnchor: host.entry,
    overlays: [], overlayPaths: [], startedBundles: [],
  })
  await mount('cordis-plugin-loader')
  const { mountRootInclude } = await host.load('dsh-app-boot')
  await mountRootInclude(ctx, configPath, patches, pathToFileURL(host.entry).href)
  await ctx.get('loader').await()
  assert(ctx.get('settings'))
  class Startup extends Service {
    constructor(ctx) { super(ctx, 'tuiStartup'); this.resume = undefined }
  }
  new Startup(ctx)
  ctx.plugin({ apply(ctx) { ctx.get('llm').registerAdapter(['fixture'], new Adapter()) } })
  await mount('dsh-commands')
  await until(() => ctx.get('agentLoop') && ctx.get('agentTeams'), 'host services')
  const tuiOptions = { defaultProvider: 'fixture', defaultModel: 'first', startupCheck: 'off' }
  tuiFiber = ctx.plugin(tui, tuiOptions)
  await tuiFiber
  input.send('hello rc5\r')
  await until(() => requests.length === 1 && lastFrame?.includes('rc5 answer 1'), 'real agent response')
  const agent = ctx.get('agents').list()[0]
  assert(agent)
  const id = String(agent.session.id)
  assert.equal(agent.model.current().model, 'first')
  assert.equal(app.blocks.find((block) => block.kind === 'user')?.steering, false)
  report.push('ok   dsh ' + host.version + ' creates a session, accepts TTY input and renders an agent response')
  input.send('/model second\r')
  await until(() => agent.model.current().model === 'second', 'model switch')
  await until(() => app.effortSlider?.current === 'low', 'reasoning choices')
  input.send('\t')
  await until(() => agent.model.current().reasoningEffort === 'high', 'reasoning switch')
  input.send('second turn\r')
  await until(() => requests.length === 2 && lastFrame?.includes('rc5 answer 2'), 'second response')
  assert.deepEqual(requests[1], { provider: 'fixture', model: 'second', effort: 'high' })
  report.push('ok   model and reasoning switches reach the actual model request')
  const { loadWebSettings, loadModelSettings, loadModelOverview, loadMcpSettings, saveWebSetting } = await import(root + 'lib/web-settings.js')
  const auxRows = async () => (await loadModelOverview(ctx)).items.filter(item => item.ns?.startsWith('auxiliary-model'))
  assert.equal((await auxRows()).length, v4 ? 10 : 0)
  if (v4) {
    const row = async () => (await auxRows()).find(item => item.ns === 'auxiliary-model-session-title' && item.path[0] === 'model')
    const option = (await row()).options.find(item => item.route?.model === 'gemini-fixture')
    assert(option)
    for (const value of [option.value, 'primary', 'auxiliary', 'default']) {
      await saveWebSetting(ctx, ctx.get('settings'), await row(), value)
      assert.equal((await row()).value, value)
    }
    report.push('ok   per-task auxiliary model stores an exact route, primary, auxiliary and reset')
  }
  const webPage = await loadWebSettings(ctx)
  const search = webPage.items.find((item) => item.path?.[0] === 'searchProvider')
  assert(search)
  assert.equal(search.ns, 'renamed-web')
  await saveWebSetting(ctx, ctx.get('settings'), search, 'custom-search')
  const updatedPage = await loadWebSettings(ctx)
  await saveWebSetting(ctx, ctx.get('settings'), updatedPage.items.find((item) => item.path?.[0] === 'searchProvider'), 'default')
  const savedPage = await loadWebSettings(ctx)
  assert.equal(savedPage.items.find((item) => item.path?.[0] === 'searchProvider').value, 'default')
  assert(readFileSync(patchPath, 'utf8').includes('reasoningEffort'))
  report.push('ok   real SettingsForms saves volatile edits to the profile patch and resets automatic search')
  const retryPage = await loadModelSettings(ctx)
  const maxRetries = retryPage.items.find((item) => item.ns === 'llm-pi-ai' && item.path?.at(-1) === 'maxRetries')
  assert(maxRetries)
  await saveWebSetting(ctx, ctx.get('settings'), maxRetries, '7')
  const piConfig = ctx.get('settings').describe().find((entry) => entry.ns === 'llm-pi-ai').value
  assert.deepEqual(piConfig.providers.custom.retryPolicy.mode, 'normal')
  assert.equal(piConfig.providers.custom.retryPolicy.maxRetries, 7)
  assert(readFileSync(patchPath, 'utf8').includes('maxRetries'))
  report.push('ok   actual provider retry edits pass SettingsForms validation and persist to the profile')
  await ctx.get('settings').update('agent-default-model', { provider: 'custom', model: 'gemini-fixture' })
  input.send('/settings\r')
  await until(() => app.overlay === 'settings' && app.settingsMenuIndex === 0, 'main settings for model picker')
  input.send('\t')
  await until(() => app.settingsItems.some((item) => item.kind === 'default-model' && item.options?.length > 1), 'model settings')
  const modelRow = app.settingsItems.findIndex((item) => item.kind === 'default-model')
  for (let moves = 0; app.settingsSelection !== modelRow && moves < app.settingsItems.length; moves++) input.send('\x1b[B')
  assert.equal(app.settingsSelection, modelRow)
  input.send('\r')
  await until(() => app.settingsItems.some((item) => item.optionValue === longModel), 'default model choices')
  const longRow = app.settingsItems.findIndex((item) => item.optionValue === longModel)
  assert.equal(app.settingsItems[longRow].modelLabel, true)
  for (let moves = 0; app.settingsSelection !== longRow && moves < app.settingsItems.length; moves++) input.send('\x1b[B')
  assert.equal(app.settingsSelection, longRow)
  const modelY = app.hitRegions.find((region) => region.kind === 'settings-item' && region.settingsIndex === longRow).y
  const initialLine = lastFrame.split('\n')[modelY]
  await until(() => app.hasAnimation() && lastFrame.split('\n')[modelY] !== initialLine, 'focused model label scrolls on the animation timer')
  assert.equal(app.settingsSelection, longRow)
  input.send('\x1b')
  await until(() => app.settingsMenuIndex === 1 && app.settingsItems.some((item) => item.kind === 'default-model'), 'return from model choices')
  input.send('\x1b')
  await until(() => app.overlay === null, 'close model settings')
  await ctx.get('settings').update('agent-default-model', { provider: 'fixture', model: 'first' })
  report.push('ok   real default-model choices scroll the focused long label without input')
  await mount('dsh-mcp-manager', { servers: {
    'host-fixture': { transport: 'stdio', command: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/stdio-server.mjs', import.meta.url))] },
    'host-disabled': { transport: 'stdio', command: process.execPath, enabled: false },
  } })
  const manager = ctx.get('mcpManager')
  await until(() => manager.list().some((server) => server.name === 'host-fixture' && server.status.state === 'connected'), 'host MCP connection')
  const mcpPage = await loadMcpSettings(ctx)
  assert(mcpPage.items.some((item) => item.kind === 'host-mcp-restart' && item.serverName === 'host-fixture' && !item.disabled))
  assert(mcpPage.items.some((item) => item.serverName === 'host-disabled' && item.disabled))
  let reconnected = false
  ctx.on('mcp-manager/status', (name, status) => {
    if (name === 'host-fixture' && status.state === 'connected') reconnected = true
  }, { global: true })
  input.send('/settings\r')
  await until(() => app.overlay === 'settings' && app.settingsMenuIndex === 0, 'main settings')
  input.send('\x1b[Z')
  await until(() => app.settingsItems.some((item) => item.kind === 'host-mcp-restart'), 'MCP settings tab')
  const target = app.settingsItems.findIndex((item) => item.serverName === 'host-fixture')
  for (let moves = 0; app.settingsSelection !== target && moves < app.settingsItems.length; moves++) input.send('\x1b[B')
  assert.equal(app.settingsSelection, target)
  input.send('\r')
  await until(() => reconnected && app.settingsItems.some((item) => item.serverName === 'host-fixture' && !item.disabled), 'host MCP restart through Enter')
  input.send('\x1b')
  await until(() => app.overlay === null, 'close MCP settings')
  report.push('ok   real host MCP manager connects a local stdio server, exposes status and restarts it')
  input.send('/team on\r')
  await until(() => ctx.get('agentTeams').isEnabled(agent), 'Team mode on')
  await ctx.get('agentTeams').createTask(agent, { subject: 'Shared rc5 task', description: 'Inspect the board' })
  input.send('/team\r')
  await until(() => lastFrame?.includes('Shared rc5 task'), 'shared task board')
  assert(app.settingsItems.some((item) => item.label === 'Shared rc5 task'))
  input.send('\x1b[B')
  assert.equal(app.settingsItems[app.settingsSelection].label, 'Shared rc5 task')
  input.send('\r')
  assert.equal(app.settingsItems[app.settingsSelection].label, 'Shared rc5 task')
  input.send('\x1b')
  await until(() => app.settingsMenu.length > 0, 'return from Team board')
  input.send('\x1b')
  await until(() => app.overlay === null, 'close settings')
  input.send('/team off\r')
  await until(() => !ctx.get('agentTeams').isEnabled(agent), 'Team mode off')
  assert.equal(teamSnapshot(ctx, agent).tasks.length, 1)
  input.send('/team\r')
  await until(() => app.settingsItems.some((item) => item.label === 'Shared rc5 task'), 'disabled Team board')
  input.send('\x1b')
  await until(() => app.settingsMenu.length > 0, 'return from disabled Team board')
  input.send('\x1b')
  await until(() => app.overlay === null, 'close disabled Team settings')
  report.push('ok   actual Team mode persists and the shared task board renders without losing tasks on disable')
  await tuiFiber.dispose()
  await until(() => ctx.get('agents').list().length === 0, 'first TUI disposal')
  ctx.get('tuiStartup').resume = id
  tuiFiber = ctx.plugin(tui, tuiOptions)
  await tuiFiber
  await until(() => ctx.get('agents').list().length === 1 && lastFrame?.includes('rc5 answer 2'), '--resume replay')
  const resumed = ctx.get('agents').list()[0]
  assert.equal(String(resumed.session.id), id)
  assert.equal(resumed.model.current().model, 'second')
  assert.equal(ctx.get('agentTeams').isEnabled(resumed), false)
  assert.equal(teamSnapshot(ctx, resumed).tasks.length, 1)
  assert(app.blocks.filter((block) => block.kind === 'user').every((block) => !block.steering))
  input.send('after resume\r')
  await until(() => requests.length === 3 && lastFrame?.includes('rc5 answer 3'), 'resumed response')
  assert.equal(requests[2].model, 'second')
  report.push('ok   apply-time --resume restores the actual persisted session and sends another turn')
  if (modern) {
    input.send('/sessions\r')
    await until(() => app.settingsItems.some(item => item.sessionId === id), 'active session in history')
    const title = app.blocks.find(block => block.kind === 'user').text
    await until(() => app.settingsItems.find(item => item.sessionId === id)?.label.includes(title), 'live title in history')
    if (v4) {
      input.send('/answer 2')
      await until(() => app.settingsItems.some(item => item.sessionId === id && item.excerpt?.includes('answer 2')), 'full-text search for assistant reply')
      assert(lastFrame.includes('answer 2'))
      input.send('\x1b')
      await until(() => app.settingsItems.some(item => item.sessionId === id && !item.excerpt), 'Esc restores history')
      report.push('ok   SQLite search finds an answer in the restored session')
    }
    input.send('\x1b')
    await until(() => app.settingsMenu.length > 0, 'back from history')
    input.send('\x1b')
    await until(() => app.overlay === null, 'return to resumed session')
    report.push('ok   /sessions lists the live session and resolves its title')

    const gate = Promise.withResolvers()
    scenarios.push({ text: 'in flight', wait: gate.promise }, { text: 'queued response', stall: true })
    try {
      input.send('first queued turn\r')
      await until(() => lastFrame?.includes('in flight') && app.blocks.some(b => b.streaming), 'paint before response finishes')
      input.send('next queued turn\r')
    } finally {
      gate.resolve()
    }
    await until(() => lastFrame?.includes('queued response') && app.status === 'running', 'queued turn is cancellable')
    assert.equal(app.blocks.filter(b => b.text === 'in flight').length, 1)
    assert.equal(app.blocks.filter(b => b.text === 'next queued turn').length, 1)
    if (v4) {
      scenarios.push({ text: 'queue recovered' })
      input.send('keep me pending\r')
      await until(() => resumed.inbox.nextTurn.length === 1, 'pending turn before stop')
    }
    input.send('\x1b')
    await until(() => resumed.status === 'idle' && app.status === 'idle' && !app.hasAnimation(), 'cancel stalled request')
    if (v4) {
      assert.equal(resumed.inbox.nextTurn.length, 1)
      assert(lastFrame.includes('Enter resume queue'))
      input.send('/fork\r')
      await until(() => app.sessionId && app.sessionId !== id && app.blocks.some(b => b.text === 'next queued turn'), 'fork a manually stopped turn')
      assert.equal(app.inbox.nextTurn.length, 0)
      assert(!app.blocks.some(b => b.text === 'keep me pending'))
      input.send('\x17')
      await until(() => app.sessionId === id && ctx.get('agents').list().length === 1, 'return to stopped parent')
      assert.equal(resumed.inbox.nextTurn.length, 1)
      input.send('\r')
      await until(() => lastFrame.includes('queue recovered') && app.status === 'idle', 'empty Enter wakes pending input')
      assert.equal(resumed.inbox.nextTurn.length, 0)
      assert.equal(app.blocks.filter(block => block.text === 'keep me pending').length, 1)
      report.push('ok   Esc retains pending input and empty Enter resumes it exactly once')
    }
    report.push('ok   live chunks render before completion, queued turn stays running and Esc stops the stream')

    scenarios.push({ text: 'discarded partial', fail: true })
    input.send('force failure\r')
    await until(() => app.blocks.some(b => b.text?.includes('fixture transport ended early')) && app.status === 'idle', 'surface model failure')
    assert(!app.blocks.some(b => b.text === 'discarded partial' || b.streaming))
    assert(!app.hasAnimation())
    const followup = resumed.followup
    try {
      resumed.followup = () => { throw new Error('fixture inbox rejected') }
      input.send('force enqueue failure\r')
      await until(() => app.blocks.some(b => b.text?.includes('fixture inbox rejected')) && app.status === 'idle', 'recover from throwing inbox')
    } finally {
      resumed.followup = followup
    }
    scenarios.push({ text: 'recovered OK' })
    input.send('continue after errors\r')
    await until(() => lastFrame?.includes('recovered OK') && app.status === 'idle', 'send after errors')
    assert.equal(String(resumed.session.id), id)
    report.push('ok   a failed stream and a rejected enqueue both allow a new turn in the same session')

    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    const loopback = {
      api: 'openai-completions', baseURL: 'http://127.0.0.1:' + server.address().port + '/v1',
      apiKeyEnv: 'DSH_TUI_FIXTURE_KEY', models: [{ id: 'local' }], streamIdleTimeoutMs: 1500,
    }
    await ctx.get('settings').update('llm-pi-ai', { providers: { loopback } })
    replies.push({ status: 400, text: 'fixture bad request' }, { text: 'slow pi 2', stall: true },
      { text: 'slow pi 3', stall: true }, { text: 'pi recovered' })
    resumed.model.select({ provider: 'loopback', model: 'local' })
    input.send('test bad request\r')
    await until(() => piRequests === 1 && app.status === 'idle' && app.blocks.some(b => b.text?.includes('fixture bad request')), 'pi-ai HTTP 400')
    input.send('test stream idle timeout\r')
    await until(() => lastFrame?.includes('slow pi 2'), 'pi-ai partial response')
    await until(() => app.status === 'idle' && app.blocks.some(b => b.text?.includes('idle timeout')), 'pi-ai idle timeout')
    assert(!app.hasAnimation())
    input.send('test interrupt\r')
    await until(() => lastFrame?.includes('slow pi 3'), 'pi-ai manual cancel')
    input.send('\x1b')
    await until(() => resumed.status === 'idle' && app.status === 'idle' && !app.hasAnimation(), 'pi-ai cancellation')
    input.send('test recovery\r')
    await until(() => lastFrame?.includes('pi recovered') && app.status === 'idle', 'pi-ai recovered response')
    assert.equal(piRequests, 4)
    assert.equal(String(resumed.session.id), id)
    report.push('ok   real pi-ai recovers from HTTP 400, idle timeout and Esc on stalled SSE in the same session')
    await mount('dsh-llm-retry')
    const { testRecovery } = await import('./host-recovery.mjs')
    await testRecovery({ ctx, agent: resumed, app, input, until, report, replies, loopback,
      screen: () => lastFrame, requests: () => piRequests })
    await tuiFiber.dispose()
    await until(() => ctx.get('agents').list().length === 0, 'disposal after interruption')
    tuiFiber = ctx.plugin(tui, tuiOptions)
    await tuiFiber
    await until(() => app.sessionId === id && lastFrame.includes('after tool interruption'), 'replay after interruption')
    assert(!app.hasAnimation())
    assert(!app.blocks.some(b => b.streaming || b.text?.includes('uncommitted prefix')))
    assert.equal(app.blocks.filter(b => b.text === 'retried successfully').length, 1)
    const replayedTools = app.blocks.filter(b => b.kind === 'tool')
    assert.deepEqual(replayedTools.map(b => [b.callId, b.status]), [['first_call', 'ok'], ['second_call', 'error']])
    assert.equal(replayedTools[0].result, 'first_call result')
    report.push('ok   --resume restores the successful retry and interrupted tool without transient state')
    if (!stressStream && !benchHistory) await testSessionTabs()
    if (stressStream) {
      const agent = ctx.get('agents').list()[0]
      agent.model.select({ provider: 'fixture', model: 'first' })
      const { stressStreaming } = await import('./stress-stream.mjs')
      const samples = await stressStreaming({ agent, app, input, until, scenarios, screen: () => lastFrame })
      report.push(JSON.stringify(samples, null, 2))
    }
    if (benchHistory) {
      await tuiFiber.dispose()
      const { benchmarkHistory } = await import('./bench-history.mjs')
      const { SessionMetrics } = await import(root + 'lib/metrics.js')
      const measurements = await benchmarkHistory({ ctx, tui, input, Terminal, App, SessionMetrics, getApp: () => app })
      report.push(JSON.stringify(measurements, null, 2))
    }
  }
} catch (error) {
  failure = error
} finally {
  server.close()
  server.closeAllConnections()
  try { await tuiFiber?.dispose() } catch {}
  for (const [, fiber] of fibers.reverse()) { try { await fiber.dispose() } catch {} }
  App.prototype.render = render
  Terminal.prototype.paint = paint
  Object.defineProperty(process, 'stdin', realIn)
  Object.defineProperty(process, 'stdout', realOut)
  process.argv[1] = originalEntry
  try { rmSync(home, { recursive: true, force: true }) } catch {}
}
console.log(report.join('\n'))
if (failure) { console.error(failure); process.exit(1) }
console.log('all actual dsh ' + host.version + ' host tests passed')
process.exit(0)
