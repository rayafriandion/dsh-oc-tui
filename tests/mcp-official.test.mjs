// Official MCP connector tests: the mcp-manager Config entry read/write
// contract, form validation, and the legacy-file notice. No dsh process is
// booted; SettingsForms and the manager are fakes that record their calls.
//   node tests/mcp-official.test.mjs
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MCP_TYPES, SERVER_NAME_PATTERN,
  describeMcpStatus, draftFromEntry, emptyDraft, findMcpDescriptor, legacyMcpFiles,
  normalizeEntry, parseArgs, parseKeyValueJson, readMcpState, removeMcpServer,
  saveMcpServer, validateDraft,
} from '../lib/mcp-official.js'
import { setLocale } from '../lib/i18n.js'

setLocale('en')
const root = mkdtempSync(join(tmpdir(), 'dsh-oc-tui-mcp-official-'))
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ } })

let failed = 0
const ok = (name, cond, extra = '') => {
  if (cond) console.log('ok   ' + name)
  else { failed++; console.log('FAIL ' + name + (extra ? '  ' + extra : '')) }
}
const eq = (name, actual, expected) => ok(name, JSON.stringify(actual) === JSON.stringify(expected), JSON.stringify(actual) + ' != ' + JSON.stringify(expected))

// ---- constants and parsing ------------------------------------------------
eq('the form offers the official transports', MCP_TYPES, ['stdio', 'http'])
ok('the default and maximum timeouts are the frozen values', DEFAULT_TIMEOUT_MS === 30000 && MAX_TIMEOUT_MS === 3600000)
ok('names follow the official pattern', SERVER_NAME_PATTERN.test('a-b_C9') && !SERVER_NAME_PATTERN.test('a.b') && !SERVER_NAME_PATTERN.test(''))
eq('arguments tokenize with quotes', parseArgs('one "two three" four'), ['one', 'two three', 'four'])
eq('a JSON argument array survives', parseArgs('["a b", 2]'), ['a b', '2'])
ok('an unclosed quote is an error', (() => { try { parseArgs('"oops'); return false } catch { return true } })())
eq('an empty env field is an empty map', parseKeyValueJson(''), { ok: true, value: {} })
eq('env values are stringified', parseKeyValueJson('{"A": 1, "B": true}'), { ok: true, value: { A: '1', B: 'true' } })
ok('a non-object env is refused', parseKeyValueJson('[]').ok === false)
ok('an invalid header name is refused', parseKeyValueJson('{"bad name": "x"}', { header: true }).ok === false)
ok('an invalid env name is refused', parseKeyValueJson('{"bad=name": "x"}').ok === false)

// ---- entry normalization and drafts --------------------------------------
eq('an empty entry reads with the official defaults',
  normalizeEntry({}),
  { transport: 'stdio', command: '', args: [], env: {}, cwd: '', url: '', headers: {}, enabled: true, startupTimeoutMs: DEFAULT_TIMEOUT_MS })
eq('transport names normalize', normalizeEntry({ transport: 'streamable-http' }).transport, 'streamable-http')
const stored = {
  transport: 'stdio', command: 'node', args: ['server.js'], env: { TOKEN: 'x' }, cwd: '/work',
  url: '', headers: {}, enabled: false, startupTimeoutMs: 1234,
  oauth: { credentialKey: 'mcp-client/a' }, toolLoading: 'on-demand', toolCallTimeoutMs: 99,
}
const draft = draftFromEntry('fixture', stored)
eq('a draft carries the edited fields', [draft.name, draft.originalName, draft.type, draft.timeoutMs, draft.command, draft.args, draft.env, draft.enabled], ['fixture', 'fixture', 'stdio', '1234', 'node', '["server.js"]', '{\n  "TOKEN": "x"\n}', false])
eq('the empty draft starts as stdio', [emptyDraft().type, emptyDraft().timeoutMs, emptyDraft().enabled], ['stdio', '30000', true])

// ---- validation -----------------------------------------------------------
const bad = (name, d, opts) => ok(name, validateDraft(d, opts).ok === false)
bad('a bad name is refused', { ...emptyDraft(), name: 'bad name', command: 'x' })
bad('a duplicate name is refused', { ...emptyDraft(), name: 'taken', command: 'x' }, { existingNames: ['taken'] })
ok('editing keeps its own name legal', validateDraft({ ...emptyDraft(), name: 'taken', command: 'x' }, { originalName: 'taken', existingNames: [] }).ok)
bad('a missing stdio command is refused', { ...emptyDraft(), name: 'a' })
bad('a timeout outside 1..max is refused', { ...emptyDraft(), name: 'a', command: 'x', timeoutMs: String(MAX_TIMEOUT_MS + 1) })
bad('a bad URL is refused', { ...emptyDraft(), name: 'a', type: 'http', url: 'not a url' })
bad('a non-http URL is refused', { ...emptyDraft(), name: 'a', type: 'http', url: 'ftp://example.com/x' })
const stdio = validateDraft({ ...emptyDraft(), name: 'local', command: ' node ', args: 'a b', env: '{"K":"v"}', timeoutMs: '5000' }, { preserved: { cwd: '/keep', oauth: { credentialKey: 'x' }, toolLoading: 'on-demand' } })
ok('a valid stdio entry is produced', stdio.ok)
eq('stdio carries the official fields', stdio.entry, { cwd: '/keep', toolLoading: 'on-demand', transport: 'stdio', enabled: true, startupTimeoutMs: 5000, command: 'node', args: ['a', 'b'], env: { K: 'v' } })
const http = validateDraft({ ...emptyDraft(), name: 'remote', type: 'http', url: 'https://example.com/mcp', headers: '{"Authorization":"Bearer x"}' }, { preserved: { oauth: { credentialKey: 'x' }, command: 'old', args: ['old'], cwd: '/old' } })
ok('a valid http entry is produced', http.ok)
eq('http drops the stdio fields', http.entry, { oauth: { credentialKey: 'x' }, transport: 'streamable-http', enabled: true, startupTimeoutMs: 30000, url: 'https://example.com/mcp', headers: { Authorization: 'Bearer x' } })

// ---- reading the official state -------------------------------------------
const settings = {
  descriptor: {
    ns: 'mcp-manager', revision: 7,
    value: { servers: {
      local: { transport: 'stdio', command: 'node', args: ['s.js'], enabled: true },
      off: { transport: 'stdio', command: 'node', enabled: false, startupTimeoutMs: 4321 },
    } },
  },
  describe() { return [this.descriptor] },
  async mutate(ns, ops, revision) { this.calls.push({ ns, ops, revision }) },
  calls: [],
}
const manager = {
  list() {
    return [
      { name: 'local', configured: true, status: { state: 'connected', toolCount: 2 } },
      { name: 'off', configured: true, status: { state: 'disabled' } },
      { name: 'registered', configured: true, status: { state: 'awaiting' } },
    ]
  },
  async restart() {},
}
const ctx = { get(name) { return name === 'settings' ? settings : name === 'mcpManager' ? manager : undefined } }
const state = readMcpState(ctx, { cwd: root })
ok('the manager descriptor is found by its id', findMcpDescriptor(settings) === settings.descriptor)
eq('editable rows keep document order', state.rows.map((row) => row.name), ['local', 'off', 'registered'])
eq('configured entries are editable and registrations are read-only', state.rows.map((row) => row.editable), [true, true, false])
eq('live status is attached', state.rows.map((row) => row.status.state), ['connected', 'disabled', 'awaiting'])
eq('a disabled entry without a live status reads disabled', describeMcpStatus({ state: 'disabled' }).value, '○ disabled')
eq('the connected label carries the tool count', describeMcpStatus({ state: 'connected', toolCount: 2 }).value, '● 2 tools')
ok('the revision comes from the descriptor', state.revision === 7 && state.configurable)

// ---- writes through SettingsForms -----------------------------------------
await saveMcpServer(ctx, { ...emptyDraft(), name: 'renamed', originalName: 'local', command: 'node', args: 'x' })
eq('a rename unsets the old key and sets the new entry', settings.calls.at(-1).ops.map((op) => op.op + ':' + op.path.join('.')), ['unset:servers.local', 'set:servers.renamed'])
eq('the write uses the descriptor revision', settings.calls.at(-1).revision, 7)
ok('the stored entry is the validated one', settings.calls.at(-1).ops[1].value.command === 'node' && settings.calls.at(-1).ops[1].value.args[0] === 'x')
settings.descriptor.value.servers.local = { transport: 'stdio', command: 'node', toolLoading: 'on-demand' }
await saveMcpServer(ctx, { ...draftFromEntry('local', settings.descriptor.value.servers.local), command: 'npx' })
ok('editing preserves the fields the form does not edit', settings.calls.at(-1).ops[0].value.toolLoading === 'on-demand')
await removeMcpServer(ctx, 'off')
eq('remove unsets the server key', settings.calls.at(-1).ops, [{ op: 'unset', path: ['servers', 'off'] }])
settings.descriptor.value.servers = {}
let refused = false
try { await saveMcpServer(ctx, { ...emptyDraft(), name: 'new', type: 'http', url: 'bad' }) } catch { refused = true }
ok('a refused draft writes nothing', refused && settings.calls.length === 3)

// ---- the retired mcp.json notice ------------------------------------------
const home = join(root, 'home')
mkdirSync(join(home), { recursive: true })
mkdirSync(join(root, '.dsh'), { recursive: true })
writeFileSync(join(home, 'mcp.json'), '{}')
writeFileSync(join(root, '.dsh', 'mcp.json'), '{}')
const legacy = legacyMcpFiles(root, home)
ok('the retired user and project documents are both named', legacy.length === 2 && legacy.some((p) => p.endsWith(join('home', 'mcp.json'))) && legacy.some((p) => p.endsWith(join('.dsh', 'mcp.json'))))
const missing = readMcpState({ get() { return undefined } }, { cwd: join(root, 'nothing') })
ok('a host without the official services reports unavailable', missing.available === false && missing.configurable === false)

if (failed) { console.log(failed + ' failed'); process.exit(1) }
console.log('all official MCP tests passed')
