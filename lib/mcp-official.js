// The official MCP connector: dsh's shared `mcpManager` service plus the
// `mcp-manager` Config entry that Settings edits. The TUI no longer owns an
// MCP document of its own — the Web profile mounts the same row, so both
// surfaces see one server fleet.
//
// Reads degrade (a missing service or a malformed entry is a row on the page),
// writes throw so the form can show the refusal.

import { existsSync } from 'node:fs'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { t } from './i18n.js'
import { formatError } from './util.js'

export const MCP_NAMESPACE = 'mcp-manager'
export const MCP_TYPES = ['stdio', 'http']
export const MCP_TRANSPORTS = { stdio: 'stdio', http: 'streamable-http' }
export const DEFAULT_TIMEOUT_MS = 30000
export const MAX_TIMEOUT_MS = 3600000
export const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function pairObject(value) {
  const pairs = {}
  if (!isObject(value)) return pairs
  for (const [name, raw] of Object.entries(value)) {
    if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') pairs[name] = String(raw)
  }
  return pairs
}

function timeoutOf(value) {
  const timeout = Number(value)
  return Number.isInteger(timeout) && timeout >= 1 && timeout <= MAX_TIMEOUT_MS ? timeout : DEFAULT_TIMEOUT_MS
}

// One entry reads the way the form edits it, with the official schema's
// defaults filled in. Unknown management fields (oauth, reconnect, ...) stay in
// the raw config and are merged back on save.
export function normalizeEntry(raw) {
  const entry = isObject(raw) ? raw : {}
  const transport = entry.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
  return {
    transport,
    command: typeof entry.command === 'string' ? entry.command : '',
    args: Array.isArray(entry.args) ? entry.args.map((arg) => String(arg)) : [],
    env: pairObject(entry.env),
    cwd: typeof entry.cwd === 'string' ? entry.cwd : '',
    url: typeof entry.url === 'string' ? entry.url : '',
    headers: pairObject(entry.headers),
    enabled: entry.enabled !== false,
    startupTimeoutMs: timeoutOf(entry.startupTimeoutMs),
  }
}

function serversOf(descriptor) {
  const raw = descriptor?.value?.servers
  const result = {}
  if (!isObject(raw)) return result
  for (const [name, entry] of Object.entries(raw)) result[name] = normalizeEntry(entry)
  return result
}

// The manager row is `mcp-manager` in every shipped composition; a profile may
// mount it under another id, so a unique descriptor whose live value carries a
// `servers` map is accepted as the fallback.
export function findMcpDescriptor(settings) {
  if (typeof settings?.describe !== 'function') return null
  let descriptors
  try { descriptors = settings.describe({ redactSecrets: true }) } catch { return null }
  const named = descriptors.find((entry) => String(entry.ns) === MCP_NAMESPACE)
  if (named && isObject(named.value)) return named
  const candidates = descriptors.filter((entry) => isObject(entry.value) && isObject(entry.value.servers)
    && entry.value.servers && typeof entry.value.servers === 'object' && !Array.isArray(entry.value.servers))
  return candidates.length === 1 ? candidates[0] : null
}

export function dshHome() {
  const configured = String(process.env.DSH_HOME ?? '').trim()
  return configured ? resolve(configured) : join(homedir(), '.dsh')
}

// The retired TUI-owned files. They are never read as configuration any more;
// the page names them so a user knows their old servers were not imported.
export function legacyMcpFiles(cwd, home = dshHome()) {
  const locations = []
  const user = join(String(home ?? '').trim() || dshHome(), 'mcp.json')
  if (existsSync(user)) locations.push(user)
  const start = String(cwd ?? '').trim()
  if (start !== '') {
    let directory = resolve(start)
    for (;;) {
      const file = join(directory, '.dsh', 'mcp.json')
      if (existsSync(file)) locations.push(file)
      const parent = dirname(directory)
      if (parent === directory) break
      directory = parent
    }
  }
  return locations
}

// The whole page model: configured entries with live status, then servers that
// only the manager knows (rows from bundle layers or connector registrations).
export function readMcpState(ctx, { cwd = process.cwd() } = {}) {
  const settings = ctx?.get?.('settings')
  const manager = ctx?.get?.('mcpManager')
  const descriptor = settings ? findMcpDescriptor(settings) : null
  const servers = descriptor ? serversOf(descriptor) : {}
  let statuses = []
  try { statuses = typeof manager?.list === 'function' ? manager.list() : [] } catch { statuses = [] }
  const live = new Map()
  for (const status of Array.isArray(statuses) ? statuses : []) {
    if (status && typeof status.name === 'string') live.set(status.name, status)
  }
  const rows = []
  for (const [name, entry] of Object.entries(servers)) {
    const status = live.get(name)
    rows.push({
      name, editable: Boolean(descriptor), entry,
      status: status?.status ?? { state: entry.enabled === false ? 'disabled' : 'idle' },
      configured: status?.configured !== false,
    })
  }
  for (const [name, status] of live) {
    if (Object.hasOwn(servers, name)) continue
    rows.push({
      name, editable: false, entry: null,
      status: status?.status ?? { state: 'idle' },
      configured: status?.configured !== false,
    })
  }
  return {
    available: Boolean(manager?.list || descriptor),
    configurable: Boolean(manager?.list && descriptor),
    descriptor, revision: descriptor?.revision, servers, rows,
    legacy: legacyMcpFiles(cwd),
  }
}

export function describeMcpStatus(status) {
  const state = status?.state ?? ''
  const key = {
    connected: 'connected', connecting: 'pending', reconnecting: 'reconnecting',
    'waiting-credentials': 'waitingCredentials', 'waiting-authorization': 'waitingAuthorization',
    failed: 'failed', disabled: 'disabled', closed: 'idle',
  }[state]
  if (state === 'connected') {
    if (typeof status.toolCount === 'number') {
      return {
        value: status.toolCount === 1 ? t('mcp.state.tools.one', { count: 1 }) : t('mcp.state.tools.other', { count: status.toolCount }),
        tone: 'success',
      }
    }
    return { value: t('mcp.state.connected'), tone: 'success' }
  }
  const value = key ? t('mcp.state.' + key) : t('mcp.state.idle')
  const tone = state === 'failed' || state === 'waiting-credentials' || state === 'waiting-authorization' ? 'warning' : undefined
  return { value, tone }
}

export function statusError(status) {
  const error = status?.lastError ?? status?.result?.cleanupError ?? status?.error
  return error ? String(error) : ''
}

export function typeLabel(type) {
  const key = { stdio: 'mcp.type.stdio', http: 'mcp.type.http', 'streamable-http': 'mcp.type.http', sse: 'mcp.type.sse' }[type]
  return key ? t(key) : String(type ?? '')
}

export function targetOf(entry) {
  if (!entry) return ''
  if (entry.transport === 'streamable-http') return entry.url
  return [entry.command, ...(entry.args ?? [])].filter(Boolean).join(' ')
}

// ---- form drafts ----------------------------------------------------------

export function emptyDraft() {
  return {
    name: '', originalName: '', type: 'stdio', timeoutMs: String(DEFAULT_TIMEOUT_MS),
    command: '', args: '', env: '', url: '', headers: '', enabled: true,
  }
}

export function draftFromEntry(name, raw) {
  const entry = normalizeEntry(raw)
  return {
    name,
    originalName: name,
    type: entry.transport === 'streamable-http' ? 'http' : 'stdio',
    timeoutMs: String(entry.startupTimeoutMs),
    command: entry.command,
    args: JSON.stringify(entry.args),
    env: Object.keys(entry.env).length ? JSON.stringify(entry.env, null, 2) : '',
    url: entry.url,
    headers: Object.keys(entry.headers).length ? JSON.stringify(entry.headers, null, 2) : '',
    enabled: entry.enabled !== false,
  }
}

// Tokenize a command line the way a shell would: whitespace splits, double
// quotes group. An unclosed quote is an error rather than a silent truncation.
// A JSON array is accepted as well, so an argument carrying whitespace or a
// quote survives the single-line text field that has no way to express it.
export function parseArgs(text) {
  const source = String(text ?? '').trim()
  if (source === '') return []
  if (source.startsWith('[')) {
    let parsed
    try { parsed = JSON.parse(source) } catch (error) { throw new Error('arguments are not a valid JSON array: ' + formatError(error)) }
    if (!Array.isArray(parsed)) throw new Error(t('mcp.error.argsArray'))
    return parsed.map((value) => {
      if (value === null || typeof value === 'object') throw new Error(t('mcp.error.argsTypes'))
      return String(value)
    })
  }
  const args = []
  let current = ''
  let quoted = false
  let inToken = false
  for (const char of source) {
    if (char === '"') {
      quoted = !quoted
      inToken = true
      continue
    }
    if (!quoted && /\s/.test(char)) {
      if (inToken) args.push(current)
      current = ''
      inToken = false
      continue
    }
    current += char
    inToken = true
  }
  if (quoted) throw new Error(t('mcp.error.argsUnclosed'))
  if (inToken) args.push(current)
  return args
}

function hasControlChar(text) {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

// The form's env/header field: a JSON object whose values are scalars. Empty
// text is a legal empty map, so clearing the field clears the environment.
export function parseKeyValueJson(text, { header = false, label = 'environment' } = {}) {
  const source = String(text ?? '').trim()
  if (source === '') return { ok: true, value: {} }
  let parsed
  try { parsed = JSON.parse(source) } catch (error) {
    return { ok: false, error: t('mcp.error.envObject', { label }) + ': ' + formatError(error) }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: t('mcp.error.envObject', { label }) }
  }
  const value = {}
  for (const [name, raw] of Object.entries(parsed)) {
    if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') {
      return { ok: false, error: t('mcp.error.envValue', { label, name }) }
    }
    if (header) {
      try {
        validateHeaderName(name)
        validateHeaderValue(name, String(raw))
      } catch {
        return { ok: false, error: t('mcp.error.header', { name }) }
      }
    } else if (name === '' || name.includes('=') || hasControlChar(name)) {
      return { ok: false, error: t('mcp.error.envName', { name }) }
    }
    value[name] = String(raw)
  }
  return { ok: true, value }
}

// Validate one form draft against the official entry schema and produce the
// entry to store. `preserved` carries the fields the form does not edit from
// the entry being updated (cwd, oauth, budgets, reconnects, tool loading).
export function validateDraft(draft, { existingNames = [], originalName = '', preserved = {} } = {}) {
  const name = String(draft?.name ?? '').trim()
  if (!SERVER_NAME_PATTERN.test(name)) return { ok: false, error: t('mcp.error.name') }
  if (name !== originalName && existingNames.includes(name)) {
    return { ok: false, error: t('mcp.error.duplicate', { name }) }
  }
  const timeout = Number(String(draft?.timeoutMs ?? '').trim())
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
    return { ok: false, error: t('mcp.error.timeout', { max: MAX_TIMEOUT_MS }) }
  }
  const type = draft?.type === 'http' ? 'http' : 'stdio'
  const base = { ...(isObject(preserved) ? preserved : {}), transport: MCP_TRANSPORTS[type], enabled: draft?.enabled !== false, startupTimeoutMs: timeout }
  if (type === 'stdio') {
    const command = String(draft?.command ?? '').trim()
    if (command === '') return { ok: false, error: t('mcp.error.commandNeeded') }
    let args
    try { args = parseArgs(draft?.args) } catch (error) { return { ok: false, error: formatError(error) } }
    const env = parseKeyValueJson(draft?.env, { label: 'environment' })
    if (!env.ok) return { ok: false, error: env.error }
    delete base.url
    delete base.headers
    if (base.oauth !== undefined) delete base.oauth
    return { ok: true, name, entry: { ...base, command, args, env: env.value } }
  }
  const url = String(draft?.url ?? '').trim()
  let parsed
  try { parsed = new URL(url) } catch { return { ok: false, error: t('mcp.error.urlParse') } }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, error: t('mcp.error.urlScheme') }
  const headers = parseKeyValueJson(draft?.headers, { header: true, label: 'headers' })
  if (!headers.ok) return { ok: false, error: headers.error }
  delete base.command
  delete base.args
  delete base.env
  delete base.cwd
  return { ok: true, name, entry: { ...base, url, headers: headers.value } }
}

// ---- writes ---------------------------------------------------------------

function descriptorForWrite(ctx) {
  const settings = ctx?.get?.('settings')
  const descriptor = settings ? findMcpDescriptor(settings) : null
  if (!settings?.mutate || !descriptor) throw new Error(t('mcp.unavailable'))
  return { settings, descriptor }
}

// The fields a save preserves from the stored entry when the form does not
// edit them. Connection fields are rebuilt from the draft so a transport
// switch cannot leave the previous transport's fields behind.
const KEEP_FIELDS = ['cwd', 'oauth', 'toolCallTimeoutMs', 'closeTimeoutMs', 'reconnect', 'toolLoading']

function preservedFields(raw) {
  const kept = {}
  if (!isObject(raw)) return kept
  for (const field of KEEP_FIELDS) {
    if (raw[field] !== undefined && raw[field] !== null) kept[field] = raw[field]
  }
  return kept
}

export async function saveMcpServer(ctx, draft) {
  const { settings, descriptor } = descriptorForWrite(ctx)
  const stored = isObject(descriptor.value?.servers) ? descriptor.value.servers : {}
  const originalName = String(draft?.originalName ?? '')
  const existingNames = Object.keys(stored).filter((name) => name !== originalName)
  const original = originalName && Object.hasOwn(stored, originalName) ? stored[originalName] : null
  const result = validateDraft(draft, { existingNames, originalName, preserved: preservedFields(original) })
  if (!result.ok) throw new Error(result.error)
  const ops = []
  if (originalName && originalName !== result.name) {
    ops.push({ op: 'unset', path: ['servers', originalName] })
  }
  ops.push({ op: 'set', path: ['servers', result.name], value: result.entry })
  await settings.mutate(String(descriptor.ns), ops, descriptor.revision)
  return result.name
}

export async function removeMcpServer(ctx, name) {
  const { settings, descriptor } = descriptorForWrite(ctx)
  await settings.mutate(String(descriptor.ns), [{ op: 'unset', path: ['servers', String(name)] }], descriptor.revision)
}

export async function restartMcpServer(ctx, name) {
  const manager = ctx?.get?.('mcpManager')
  if (typeof manager?.restart !== 'function') throw new Error(t('mcp.unavailable'))
  await manager.restart(name)
}
