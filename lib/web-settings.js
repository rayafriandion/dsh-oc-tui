import z from '@deepseek-ai/schemastery'
import { describeMcpStatus, readMcpState, statusError, targetOf, typeLabel } from './mcp-official.js'
import { LOCALES, isLocaleId, localeInfo, resolveLocale, setLocale, t, tn, tv, valueChoices } from './i18n.js'
import { DEFAULT_THEME, THEME_IDS, themeId } from './themes.js'
import { retrySettingRows, saveHostSetting, webSettingRows } from './host-settings.js'
import { runningDshVersion } from './dsh-version.js'
import {
  ACCOUNT_ROUTE,
  URL_FAMILIES,
  adoptDiscovered,
  capabilitySuffix,
  capacitySuffix,
  fetchProviderModels,
  hasPath,
  mergeModelSelection,
  modelEntryId,
  normalizeModels,
  protocolChoices,
  providerDirectory,
  routeKeyRef,
  valueAt,
} from './providers.js'

// The settings this plugin owns. Each is declared twice on purpose: as a
// namespace for a 0.1.x settings provider (which has a registry and stores a
// document of namespaces), and as a volatile field on this plugin's Config for
// dsh 0.2.0 (whose settings page is derived from Config forms and has no
// registry at all). `namespace`/`field` are the legacy coordinates;
// `configField` is the 0.2.0 one. The values are identical, so a build serves
// both hosts and the reader/writer below picks whichever the host exposes.
export const TUI_SETTINGS = [
  // The TUI's own interface language. Deliberately NOT the WebUI's `locale`
  // namespace: the two surfaces have different translation catalogs, and one
  // setting must not drag the other's language with it. `system` follows the
  // POSIX/Windows language variables (see lib/i18n.js detectSystemLocale).
  { namespace: 'tui-locale', field: 'preference', configField: 'locale' },
  { namespace: 'tui-theme', field: 'preference', configField: 'theme' },
  { namespace: 'ui-conversation', field: 'busyEnter', configField: 'busyEnter' },
  { namespace: 'tui-updates', field: 'startupCheck', configField: 'startupCheck' },
  { namespace: 'tui-screenshot', field: 'directory', configField: 'screenshotDirectory' },
  // dsh 0.3.0-rc.1 only: enables the official CUA registry + native provider
  // that TUI mounts itself (rc.2+ uses the host's built-in ui-cua.enabled).
  { namespace: 'tui-cua', field: 'preference', configField: 'computerUse' },
  // TUI-owned graphics pipeline. `graphics: off` disables protocol rendering
  // entirely; `imageFallback` decides what pixels become on terminals with no
  // graphics protocol; `mermaid` gates the provider chain (local mmdc and/or
  // the mermaid.ink network service).
  { namespace: 'tui-graphics', field: 'graphics', configField: 'graphics' },
  { namespace: 'tui-graphics', field: 'imageFallback', configField: 'imageFallback' },
  { namespace: 'tui-graphics', field: 'imageMaxRows', configField: 'imageMaxRows' },
  { namespace: 'tui-graphics', field: 'mermaid', configField: 'mermaid' },
  // Developer options. `contextDetails: hide` drops the harness's own
  // plumbing boxes (runtime-context snapshot, system prompt, system
  // reminders) from the transcript; they are collapsible either way.
  { namespace: 'tui-dev', field: 'contextDetails', configField: 'contextDetails' },
]

const WEB_SETTING_SCHEMAS = [
  ['ui-theme', z.object({ preference: z.union(['light', 'dark', 'system']).default('system') })],
  ['locale', z.object({ preference: z.union(['zh', 'en']).required(false) })],
  ['agent-presets', z.object({ default: z.string().required(false) })],
  // The legacy (0.1.x) namespaces for the rows above. A 0.2.0 host ignores
  // these — its page comes from Config — but a 0.1.x host needs them registered
  // before `add()` can read a descriptor.
  ['ui-conversation', z.object({ busyEnter: z.union(['queue', 'steer']).default('queue') })],
  ['tui-updates', z.object({ startupCheck: z.union(['on', 'off']).default('on') })],
  ['tui-locale', z.object({ preference: z.string().default('system') })],
  ['tui-theme', z.object({ preference: z.union(THEME_IDS).default(DEFAULT_THEME) })],
  ['tui-screenshot', z.object({ directory: z.string().default('') })],
  ['tui-cua', z.object({ preference: z.union(['off', 'on']).default('off') })],
  ['tui-graphics', z.object({
    graphics: z.union(['auto', 'off']).default('auto'),
    imageFallback: z.union(['halfblock', 'chip']).default('halfblock'),
    imageMaxRows: z.union(['10', '15', '20', '28', '40']).default('20'),
    mermaid: z.union(['auto', 'local', 'off']).default('auto'),
  })],
  ['tui-dev', z.object({ contextDetails: z.union(['show', 'hide']).default('show') })],
]

// The settings dialog's left menu: Main keeps the general settings, Model
// carries the merged provider + model settings, Update carries the in-app
// dsh / dsh-oc-tui version manager, MCP carries the external MCP servers the
// TUI connects for the session. Tab switches the entries.
//
// `label` is a getter rather than a stored string: the menu outlives a
// language switch (the dialog repaints without reloading), so it has to
// resolve through the active catalog every time it is read.
export const SETTINGS_MENU = [
  { id: 'main', get label() { return t('menu.main') } },
  { id: 'model', get label() { return t('menu.model') } },
  { id: 'update', get label() { return t('menu.update') } },
  { id: 'mcp', get label() { return t('menu.mcp') } },
]

const MCP_MENU_INDEX = SETTINGS_MENU.findIndex((entry) => entry.id === 'mcp')

function modelPickerAnnotations(models) {
  return models.map((model) => {
    const suffix = capabilitySuffix(model)
    return suffix ? { label: model.id + suffix, value: model.id } : model.id
  })
}

function effortOptions(models, selectedModel) {
  const model = models.find((candidate) => candidate.id === selectedModel)
  // The adapter-reported reasoning listing (LlmModelInfo.reasoning) is the
  // authoritative "can this model's thinking strength be adjusted?" answer.
  if (model?.reasoning && Array.isArray(model.reasoning.efforts)) {
    return model.reasoning.efforts.map((effort) => String(effort.id))
  }
  const efforts = model?.reasoningEfforts
  if (Array.isArray(efforts)) return efforts.map(String)
  if (efforts && typeof efforts === 'object') return Object.keys(efforts)
  return undefined
}

function hasConfigForms(settings) {
  try { return Boolean(settings?.ownerContext?.configEditor) } catch { return false }
}

export function installWebSettingSchemas(ctx) {
  const settings = ctx.get('settings')
  if (!settings) return
  // Some Config-form hosts also expose a legacy register() compatibility API,
  // while update() still writes only plugin entries. Do not create namespaces
  // that their settings page cannot update.
  if (typeof settings.register !== 'function' || hasConfigForms(settings)) return
  try {
    const registered = new Set(settings.describe().map((entry) => String(entry.ns)))
    for (const [namespace, schema] of WEB_SETTING_SCHEMAS) {
      if (!registered.has(namespace)) settings.register(namespace, schema)
    }
  } catch { /* a settings failure must not take the TUI down */ }
}

// Main menu tab: the general settings (the models section moved to the Model
// tab together with the provider settings).
export async function loadWebSettings(ctx) {
  installWebSettingSchemas(ctx)
  const settings = ctx.get('settings')
  if (!settings) {
    return { settings: null, items: [{ label: t('settings.dshSettings'), value: t('common.unavailable'), disabled: true }], title: t('settings.title'), menu: SETTINGS_MENU, menuIndex: 0 }
  }
  const descriptors = new Map(settings.describe({ redactSecrets: true }).map((entry) => [String(entry.ns), entry]))
  const items = []
  // A row is emitted only for a setting the host actually exposes. TUI-owned
  // settings go through the two-generation resolver; everything else is a
  // namespace some other plugin registered, which only a 0.1.x-style registry
  // can serve.
  const add = (ns, field, label, options, extra = {}) => {
    const owned = TUI_SETTINGS.some((entry) => entry.namespace === ns && entry.field === field)
    const target = owned ? resolveTuiSetting(ctx, descriptors, ns, field) : undefined
    const descriptor = owned ? target?.descriptor : descriptors.get(ns)
    if (!descriptor || typeof descriptor.value !== 'object' || descriptor.value === null) return
    const raw = target ? target.value : descriptor.value[field]
    const stored = raw === undefined ? 'system' : String(raw)
    const { translateValues, ...rest } = extra
    items.push({
      kind: options?.length ? 'choice' : 'text',
      // A 0.2.0 row writes through this plugin's own Config entry, so the row
      // carries that entry id rather than the legacy namespace name.
      ns: target?.ns ?? ns,
      field: target?.field ?? field,
      // A locale row clears the field differently depending on which host it
      // is writing to (see saveWebSetting); `settingGroup` is the legacy
      // namespace name, which the commit path uses to recognize the row it
      // knows how to apply live (graphics, language).
      ...(owned ? { settingGroup: ns, legacySetting: target?.legacy === true } : {}),
      label,
      value: stored,
      // The row shows the translated label of the stored id; the id itself is
      // what gets committed (see lib/index.js openSettingChoices).
      ...(translateValues ? { valueLabel: tv(stored) } : {}),
      options: options ? (translateValues ? valueChoices(options) : options) : undefined,
      revision: descriptor.revision,
      disabled: !settings.writable,
      ...rest,
    })
  }
  items.push({ kind: 'header', label: t('settings.general'), value: '', disabled: true })
  // The language row reads its own label: the stored value is a locale id, and
  // the label is the language's native name.
  const locale = resolveTuiSetting(ctx, descriptors, 'tui-locale', 'preference')
  if (locale) {
    add('tui-locale', 'preference', t('settings.language'), localeChoices(), {
      kind: 'locale',
      valueLabel: describeLocale(normalizePreference(locale.value)),
    })
  }
  const theme = resolveTuiSetting(ctx, descriptors, 'tui-theme', 'preference')
  if (theme) {
    const selected = themeId(theme.value)
    add('tui-theme', 'preference', t('settings.theme'), THEME_IDS.map((id) => ({
      value: id, label: t('theme.' + id),
    })), { value: selected, valueLabel: t('theme.' + selected) })
  }
  add('ui-conversation', 'busyEnter', t('settings.busyEnter'), ['queue', 'steer'], { translateValues: true })
  const cua = descriptors.get('ui-cua')
  if (cua && cua.value && typeof cua.value === 'object' && typeof cua.value.enabled === 'boolean') {
    items.push({
      kind: 'cua-mode', ns: String(cua.ns), field: 'enabled',
      label: t('settings.computerUse'),
      value: cua.value.enabled ? 'on' : 'off',
      valueLabel: tv(cua.value.enabled ? 'on' : 'off'),
      options: valueChoices(['off', 'on']),
      revision: cua.revision,
      disabled: !settings.writable,
    })
  } else {
    // dsh 0.3.0-rc.1 predates the built-in ui-cua.enabled setting: its CUA
    // switch is TUI-owned (`tui-cua.preference`) and the plugin mounts the
    // official CUA registry + native provider itself while that switch is on.
    let hostVersion = null
    try { hostVersion = runningDshVersion().version } catch { /* unknown host */ }
    if (hostVersion === '0.3.0-rc.1' && (process.platform === 'win32' || process.platform === 'darwin')) {
      const target = resolveTuiSetting(ctx, descriptors, 'tui-cua', 'preference')
      if (target) {
        const enabled = String(target.value ?? 'off') === 'on'
        items.push({
          kind: 'cua-rc1-mode', ns: target.ns, field: target.field,
          settingGroup: 'tui-cua', legacySetting: target.legacy === true,
          label: t('settings.computerUse'),
          value: enabled ? 'on' : 'off',
          valueLabel: tv(enabled ? 'on' : 'off'),
          options: valueChoices(['off', 'on']),
          revision: target.descriptor.revision,
          disabled: !settings.writable,
        })
      }
    }
  }
  const screenshotDirectory = resolveTuiSetting(ctx, descriptors, 'tui-screenshot', 'directory')?.value
  add('tui-screenshot', 'directory', t('screenshot.directory'), undefined, {
    valueLabel: screenshotDirectory || tv('system'),
  })
  const agentPresets = ctx.get('agentPresets')
  let presetOptions
  if (agentPresets) {
    try {
      // The roster is best-effort: an unreadable root must not take down the
      // whole settings panel. Broken presets are excluded because no session
      // can be composed from one.
      presetOptions = (await agentPresets.list())
        .filter((preset) => preset.broken === undefined)
        .map((preset) => preset.id)
    } catch { /* roster unavailable; fall back to the free-text row below */ }
  }
  add('agent-presets', 'default', t('settings.defaultPreset'), presetOptions, presetOptions?.length ? { kind: 'agent-preset', value: agentPresets.defaultId } : undefined)
  const permissionPresets = ctx.get('permissionPresets')
  add('permission', 'defaultPreset', t('settings.permissionPreset'), permissionPresets ? [...permissionPresets.names] : undefined, { confirmValue: 'danger-full-access', confirmText: t('settings.permissionDangerConfirm') })

  items.push(...webSettingRows(ctx, descriptors, settings.writable))
  items.push({ kind: 'header', label: t('settings.graphics'), value: '', disabled: true })
  add('tui-graphics', 'graphics', t('settings.graphicsRendering'), ['auto', 'off'], { translateValues: true })
  add('tui-graphics', 'imageFallback', t('settings.noProtocolFallback'), ['halfblock', 'chip'], { translateValues: true })
  add('tui-graphics', 'imageMaxRows', t('settings.imageHeightCap'), ['10', '15', '20', '28', '40'])
  add('tui-graphics', 'mermaid', t('settings.mermaidRendering'), ['auto', 'local', 'off'], { translateValues: true })

  items.push({ kind: 'header', label: t('settings.sessions'), value: '', disabled: true })
  items.push({ kind: 'new-session', label: t('settings.newSession'), value: 'Enter', disabled: false })
  items.push({ kind: 'manage-sessions', label: t('settings.manageSessions'), value: 'Enter', disabled: false })
  items.push({ kind: 'header', label: t('settings.system'), value: '', disabled: true })
  items.push({ kind: 'provider-config-info', label: t('settings.providerConfig'), value: t('menu.model'), disabled: true })
  items.push({ kind: 'open-update', label: t('settings.updateManager'), value: t('menu.update'), disabled: false })
  // The 0.2.0 form service resolves the document through its
  // configuration editor, which a composition without that row never mounts,
  // so the getter can throw where the 0.1.x provider returned undefined.
  let settingsDocumentPath
  try { settingsDocumentPath = settings.documentPath } catch { /* no configuration editor */ }
  if (settingsDocumentPath) items.push({ label: t('settings.settingsFile'), value: settingsDocumentPath, disabled: true })
  // Last, and deliberately small: the switches here change what the transcript
  // draws, not how the session behaves.
  items.push({ kind: 'header', label: t('settings.developer'), value: '', disabled: true })
  add('tui-dev', 'contextDetails', t('settings.contextDetails'), ['show', 'hide'], { translateValues: true })
  return { settings, items, title: t('settings.title'), menu: SETTINGS_MENU, menuIndex: 0 }
}

// The language picker's rows: the stored value is a locale id (or `system`),
// the label is the language's own name so a user looking for their language
// finds it without already reading the current one.
export function localeChoices() {
  return [{ label: describeLocale('system'), value: 'system' }, ...LOCALES.map((entry) => ({ label: entry.native, value: entry.id }))]
}

// The language row's display label for the stored preference.
export function describeLocale(preference) {
  const systemId = resolveLocale('system')
  if (!preference || preference === 'system' || !isLocaleId(preference)) {
    return t('settings.languageSystem', { language: localeInfo(systemId).native })
  }
  return localeInfo(preference).native
}

// A stored value that is not a usable locale id means "follow the system", not
// "render an empty row".
function normalizePreference(value) {
  return typeof value === 'string' && value !== '' ? value : 'system'
}

function describeAll(settings) {
  try {
    return new Map((settings?.describe?.({ redactSecrets: true }) ?? []).map((entry) => [String(entry.ns), entry]))
  } catch {
    return new Map()
  }
}

// This plugin's own Config entry on a host that derives settings from Config
// forms. `describe()` keys rows by the entry's raw `options.id` (not the
// namespaced `Entry.id`), so that is what identifies the row here. A host that
// composes the plugin without a loader row (a test harness, or the zero-install
// bootstrap naming its own row id) leaves `entry` undefined, and there the entry
// carrying the whole set of TUI-owned fields is this plugin's by construction.
const TUI_CONFIG_FIELDS = TUI_SETTINGS.map((entry) => entry.configField)

function ownEntryDescriptor(ctx, descriptors) {
  const entryId = ctx?.fiber?.entry?.options?.id
  if (typeof entryId === 'string' && entryId !== '') {
    const own = descriptors.get(entryId)
    if (own) return { ns: entryId, descriptor: own }
  }
  const candidates = [...descriptors].filter(([, descriptor]) => descriptor?.value !== null
    && typeof descriptor?.value === 'object'
    && TUI_CONFIG_FIELDS.every((field) => Object.hasOwn(descriptor.value, field)))
  return candidates.length === 1
    ? { ns: candidates[0][0], descriptor: candidates[0][1] }
    : undefined
}

// Where one TUI-owned setting actually lives on this host: the registered
// namespace a 0.1.x provider stores, or the volatile Config field a 0.2.0 host
// projects into its page. Undefined means the host exposes neither, and the
// caller omits the row rather than rendering one that cannot be read or written.
export function resolveTuiSetting(ctx, descriptors, namespace, field) {
  const declared = TUI_SETTINGS.find((entry) => entry.namespace === namespace && entry.field === field)
  if (!declared) return undefined
  const own = ownEntryDescriptor(ctx, descriptors)
  if (own && typeof own.descriptor.value === 'object' && own.descriptor.value !== null
    && Object.hasOwn(own.descriptor.value, declared.configField)) {
    return {
      ns: own.ns,
      field: declared.configField,
      configField: declared.configField,
      legacy: false,
      descriptor: own.descriptor,
      value: own.descriptor.value[declared.configField],
    }
  }
  // The form may not be active during apply(); readTuiSetting then falls back
  // to the running Config instead of a stale compatibility registration.
  if (hasConfigForms(ctx?.get?.('settings'))) return undefined
  const legacy = descriptors.get(namespace)
  if (legacy && typeof legacy.value === 'object' && legacy.value !== null) {
    return { ns: namespace, field, configField: declared.configField, legacy: true, descriptor: legacy, value: legacy.value[field] }
  }
  return undefined
}

// Read one TUI-owned setting without requiring a settings service. The stored
// descriptor wins; failing that (a host whose forms have not settled yet, or a
// host with no form service at all) the running Config reference is the honest
// source, because a volatile field is kept current by the loader.
export function readTuiSetting(ctx, config, namespace, field, descriptors = describeAll(ctx?.get?.('settings'))) {
  const target = resolveTuiSetting(ctx, descriptors, namespace, field)
  if (target) return target.value
  const declared = TUI_SETTINGS.find((entry) => entry.namespace === namespace && entry.field === field)
  const raw = declared ? config?.[declared.configField] : undefined
  return typeof raw?.get === 'function' ? raw.get() : raw
}

// SettingsForms rebuilds every active plugin's forms on each describe().
// Share one read within a paint/update, never across a host change or await.
export function readTuiSettings(ctx, config) {
  const descriptors = describeAll(ctx?.get?.('settings'))
  const values = {}
  for (const { namespace, field, configField } of TUI_SETTINGS) {
    values[configField] = readTuiSetting(ctx, config, namespace, field, descriptors)
  }
  return values
}

// The stored language preference (a locale id or `system`), read live from the
// settings service so the Language row and the boot path agree.
export function readLocalePreference(ctx, config) {
  return normalizePreference(readTuiSetting(ctx, config, 'tui-locale', 'preference'))
}

// Apply the stored language preference to the active catalog. Called at boot
// and again whenever the Language row is committed.
export function applyLocalePreference(ctx, config, values) {
  const preference = values ? normalizePreference(values.locale) : readLocalePreference(ctx, config)
  return setLocale(resolveLocale(preference))
}
// Model menu tab: the merged provider + model settings. Per provider:
// Provider URL, Provider API key, Models (the saved selection, listed below
// the row; Enter auto-fetches the catalog and opens the selection window), a
// manual "add model by id" row for an endpoint whose listing lies, and the
// removal. The last row is the add flow itself.
export async function loadModelSettings(ctx) {
  installWebSettingSchemas(ctx)
  const directory = providerDirectory(ctx)
  if (!directory) {
    return { settings: null, items: [{ label: t('model.title'), value: t('common.unavailable'), disabled: true }], title: t('model.title'), menu: SETTINGS_MENU, menuIndex: 1 }
  }
  const { settings, descriptors, llm, configured, addable } = directory
  const items = []
  const add = (ns, field, label, options, extra = {}) => {
    const descriptor = descriptors.get(ns)
    if (!descriptor || typeof descriptor.value !== 'object' || descriptor.value === null) return
    const value = descriptor.value[field]
    items.push({ kind: options?.length ? 'choice' : 'text', ns, field, label, value: value === undefined ? 'system' : String(value), options, revision: descriptor.revision, disabled: !settings.writable, ...extra })
  }
  const credentials = ctx.get('credentials')

  // ---- default route ----------------------------------------------------
  items.push({ kind: 'header', label: t('model.defaultSection'), value: '', disabled: true })
  const providers = descriptors.get('llm-pi-ai')?.value?.providers
  const providerEntries = providers && typeof providers === 'object' ? Object.entries(providers) : []
  const defaultModel = descriptors.get('agent-default-model')?.value
  const selectedProvider = defaultModel && typeof defaultModel === 'object' ? defaultModel.provider : undefined
  const selectedModel = defaultModel && typeof defaultModel === 'object' ? defaultModel.model : undefined
  const liveProviders = llm?.listProviders?.() ?? []
  const providerOptions = liveProviders.length > 0 ? liveProviders.map((provider) => provider.id) : providerEntries.map(([id]) => id)
  // The default-model options are exactly the models the user has saved under
  // the selected provider (its `models` list). Do not auto-fetch the provider
  // catalog here: that catalog can include models the user never added, and it
  // would diverge from the saved selection shown in the provider block below.
  // The auto-fetched catalog stays available behind the Models row (Enter →
  // loadProviderModels).
  const selectedEntry = configured.find((row) => row.entry.provider === selectedProvider)
  let models = []
  if (selectedEntry) {
    const selectedRecord = typeof selectedEntry.profile === 'object' && selectedEntry.profile !== null ? selectedEntry.profile : {}
    models = normalizeModels(selectedRecord.models)
  } else {
    models = normalizeModels(providerEntries.find(([id]) => id === selectedProvider)?.[1]?.models)
  }
  add('agent-default-model', 'provider', t('model.defaultProvider'), providerOptions, { kind: 'default-provider' })
  // The picker annotates each candidate with its capabilities, so a user can
  // tell at a glance which models take image input and which can adjust their
  // thinking strength instead of discovering the refusal after sending.
  const modelOptions = modelPickerAnnotations(models)
  add('agent-default-model', 'model', t('model.defaultModel'), modelOptions, { kind: 'default-model' })
  let reasoningOptions = effortOptions(models, selectedModel)
  let reasoningDefault
  if (llm?.resolveModelInfo && selectedProvider && selectedModel) {
    try {
      const info = await llm.resolveModelInfo(selectedProvider, selectedModel)
      reasoningOptions = info.reasoning?.efforts.map((effort) => String(effort.id))
      reasoningDefault = info.reasoning?.defaultEffort === undefined ? undefined : String(info.reasoning.defaultEffort)
    } catch { /* keep catalog fallback */ }
  }
  const configuredEffort = defaultModel?.reasoningEffort === undefined ? undefined : String(defaultModel.reasoningEffort)
  const reasoningValue = reasoningOptions?.includes(configuredEffort)
    ? configuredEffort
    : reasoningOptions?.includes(reasoningDefault) ? reasoningDefault : undefined
  const reasoningExtra = reasoningOptions?.length
    ? { kind: 'effort', ...reasoningValue === undefined ? {} : { value: reasoningValue } }
    : undefined
  add('agent-default-model', 'reasoningEffort', t('model.reasoning'), reasoningOptions, reasoningExtra)

  // ---- merged provider blocks --------------------------------------------
  for (const row of configured) {
    const { entry, descriptor, path: settingsPath } = row
    // A whole-section profile (`settingsPath: []`) is the plugin entry's own
    // Config: there is no per-route record, and its `models` is the adapter's
    // catalog rather than a selection, so it gets no model editing here.
    const wholeSection = settingsPath.length === 0
    const profile = row.profile
    const record = typeof profile === 'object' && profile !== null ? profile : {}
    const isAccount = entry.provider === ACCOUNT_ROUTE
    items.push({ kind: 'header', label: entry.displayName, value: '', disabled: true })
    // A catalog diagnostic the adapter reported (a stored profile its installed
    // catalog can no longer serve) is the whole reason a request from this route
    // would fail, so it belongs on the row instead of in a log the TUI cannot
    // show.
    if (typeof entry.error === 'string' && entry.error !== '') {
      items.push({ kind: 'provider-error', label: entry.error, wide: true, indent: 1, tone: 'warning', disabled: true, selectable: false })
    }
    // The account route authenticates through a sign-in, not a stored key, so it
    // has no reference to describe and nothing to remove.
    const ref = isAccount
      ? undefined
      : (typeof record.apiKeyEnv === 'string' && record.apiKeyEnv ? record.apiKeyEnv : routeKeyRef(entry.provider))
    let credential
    if (ref !== undefined) {
      try { credential = credentials ? await credentials.describe(ref) : undefined } catch { credential = undefined }
    }
    if (URL_FAMILIES.has(entry.settingsNs)) items.push({ kind: 'path', label: t('model.providerUrl'), value: typeof record.baseURL === 'string' ? record.baseURL : 'default', ns: entry.settingsNs, path: [...settingsPath, 'baseURL'], revision: descriptor.revision, disabled: !settings.writable })
    if (isAccount) {
      items.push({ kind: 'provider-note', label: t('provider.accountManaged'), wide: true, indent: 1, disabled: true, selectable: false })
    } else {
      items.push({ kind: 'secret', label: t('model.providerApiKey'), value: credential?.configured ? t('model.credentialConfigured', { source: credential.source ?? 'stored' }) : t('model.credentialMissing'), credentialRef: ref, disabled: !credentials || credential?.writable === false })
    }
    if (entry.settingsNs === 'llm-pi-ai' && entry.declared === true) {
      items.push({ kind: 'path', label: t('model.displayName'), value: typeof record.displayName === 'string' ? record.displayName : entry.displayName, ns: entry.settingsNs, path: [...settingsPath, 'displayName'], revision: descriptor.revision, disabled: !settings.writable })
      // Read the adapter's schema: rc.5 adds google-generative-ai while older
      // hosts still refuse that protocol.
      const choices = protocolChoices(descriptor)
      if (choices.length > 0) items.push({ kind: 'path-choice', label: t('model.wireProtocol'), value: typeof record.api === 'string' ? record.api : choices[0], options: choices, ns: entry.settingsNs, path: [...settingsPath, 'api'], revision: descriptor.revision, disabled: !settings.writable })
    }
    // Route-level request modalities. This is what makes a hand-declared vision
    // model usable: pi-ai under-claims text by default (refusing the image before
    // it is attached is the safe answer when nothing is declared), so a gateway
    // serving vision models declares `[text, image]` once here instead of on
    // every entry. Catalog models keep the modalities the catalog records for
    // them; this value never narrows one.
    if (entry.settingsNs === 'llm-pi-ai' && !wholeSection) {
      const declaredInput = Array.isArray(record.defaultInput) ? record.defaultInput : undefined
      items.push({
        kind: 'input-modalities',
        label: t('model.defaultImageInput'),
        value: declaredInput?.includes('image') ? 'text + image' : 'text only',
        options: ['text only', 'text + image'].map((id) => ({ label: tv(id), value: id })),
        ns: entry.settingsNs,
        path: [...settingsPath, 'defaultInput'],
        revision: descriptor.revision,
        disabled: !settings.writable,
      })
    }
    // Models: Enter auto-fetches the provider catalog and opens the selection
    // window; the saved selection is listed right below, one row per model.
    const stored = normalizeModels(record.models)
    if (!wholeSection) {
      items.push({ kind: 'provider-models', label: t('model.models'), value: stored.length > 0 ? t('model.selectedCount', { count: stored.length }) : t('model.fetch'), providerId: entry.provider, disabled: false })
    }
    for (const model of stored) {
      const isDefault = entry.provider === selectedProvider && model.id === selectedModel
      const suffix = capabilitySuffix(model)
      items.push({
        kind: 'provider-model',
        label: model.id,
        value: isDefault ? t('model.defaultTag') + suffix : suffix,
        indent: 1,
        modelId: model.id,
        providerId: entry.provider,
        ns: 'agent-default-model',
        revision: descriptors.get('agent-default-model')?.revision,
        disabled: false,
      })
    }
    // A hand-declared route's endpoint may advertise nothing usable, so a model
    // id has to be typeable without a discovery round trip.
    if (!wholeSection && entry.settingsNs === 'llm-pi-ai') {
      items.push({
        kind: 'provider-model-add',
        label: t('provider.field.addModel'),
        value: '',
        indent: 1,
        ns: entry.settingsNs,
        path: settingsPath,
        storedModels: stored,
        revision: descriptor.revision,
        disabled: !settings.writable,
      })
    }
    items.push(...retrySettingRows(entry.settingsNs, descriptor, settingsPath, settings.writable))
    const removable = !wholeSection && hasPath(descriptor.user, settingsPath) && !hasPath(descriptor.base, settingsPath)
    if (removable) items.push({ kind: 'remove-provider', label: t('model.removeProvider'), value: 'Enter', ns: entry.settingsNs, path: settingsPath, revision: descriptor.revision, credentialRef: credential?.configured && credential?.writable ? ref : undefined, confirmText: t('model.removeProviderConfirm', { name: entry.displayName }), disabled: !settings.writable })
  }
  // ---- add a provider ---------------------------------------------------
  // The WebUI's add card, as a row: with nothing configured it is also the only
  // way out of an otherwise empty Model tab, which is exactly the state a fresh
  // install starts in.
  if (configured.length === 0) {
    items.push({ kind: 'provider-none', label: t('provider.empty'), wide: true, disabled: true, selectable: false })
  }
  items.push({
    kind: 'provider-add',
    label: t('provider.add'),
    value: tn('model.addCount', addable.length, { count: addable.length }),
    disabled: !settings.writable || addable.length === 0,
  })
  return { settings, items, title: t('model.title'), subtitle: t('model.subtitle'), menu: SETTINGS_MENU, menuIndex: 1 }
}

// The Model tab's top level: default-route settings plus one navigation row
// per configured provider. The provider's own fields (URL, key, protocol,
// models …) moved to its page, so this view stays a short menu instead of a
// flat list no terminal can scan.
export async function loadModelOverview(ctx) {
  const full = await loadModelSettings(ctx)
  if (!Array.isArray(full?.items) || !Array.isArray(full.menu)) return full
  const directory = providerDirectory(ctx)
  if (!directory) return full
  const items = []
  const defaultStart = full.items.findIndex((item) => item.kind === 'header')
  if (defaultStart < 0) return full
  const defaultEnd = full.items.findIndex((item, index) => index > defaultStart && item.kind === 'header')
  items.push(...full.items.slice(0, defaultEnd < 0 ? full.items.length : defaultEnd))
  items.push({ kind: 'header', label: t('model.providersSection'), value: '', disabled: true })
  for (const row of directory.configured) {
    const modelsItem = full.items.find((item) => item.kind === 'provider-models' && item.providerId === row.entry.provider)
    const summary = modelsItem ? modelsItem.value : ''
    items.push({
      kind: 'model-provider',
      label: row.entry.displayName,
      value: summary ? row.entry.provider + ' · ' + summary : row.entry.provider,
      providerId: row.entry.provider,
      disabled: false,
    })
  }
  if (directory.configured.length === 0) {
    const none = full.items.find((item) => item.kind === 'provider-none')
    if (none) items.push(none)
  }
  const add = full.items.find((item) => item.kind === 'provider-add')
  if (add) items.push(add)
  return { settings: full.settings, items, title: full.title, subtitle: t('model.overviewSubtitle'), menu: full.menu, menuIndex: full.menuIndex }
}

// One provider's own settings page: the provider block of the old flat Model
// tab, minus its section header (the page title) plus a Back row. Esc goes
// back to the overview.
export async function loadModelProviderPage(ctx, providerId) {
  const full = await loadModelSettings(ctx)
  const directory = providerDirectory(ctx)
  const index = directory ? directory.configured.findIndex((row) => row.entry.provider === providerId) : -1
  if (index < 0 || !Array.isArray(full?.items)) return loadModelOverview(ctx)
  const row = directory.configured[index]
  let start = -1
  const anchor = full.items.findIndex((item) => item.kind === 'provider-models' && item.providerId === providerId)
  if (anchor >= 0) {
    for (let i = anchor; i >= 0; i--) if (full.items[i].kind === 'header') { start = i; break }
  }
  if (start < 0) {
    let count = 0
    for (let i = 0; i < full.items.length; i++) {
      if (full.items[i].kind !== 'header' || full.items[i].label === t('model.defaultSection')) continue
      if (count === index) { start = i; break }
      count++
    }
  }
  if (start < 0) return loadModelOverview(ctx)
  let end = full.items.findIndex((item, i) => i > start && (item.kind === 'header' || item.kind === 'provider-add' || item.kind === 'provider-none'))
  if (end < 0) end = full.items.length
  const items = [
    { kind: 'model-page-back', label: t('model.backToOverview'), value: 'Esc', disabled: false },
    ...full.items.slice(start + 1, end),
  ]
  return { ...full, items, title: row.entry.displayName, subtitle: t('model.providerPageSubtitle') }
}

// The auto-fetched model selection window for one provider: the provider's
// discovered catalog (`ctx.llm.discoverModels`, with a registered-adapter
// `listModels` fallback) as checkbox rows marking the saved selection. Enter
// toggles a model in or out of the provider's saved models list. A failed
// fetch falls back to the saved selection so stored models stay manageable.
export async function loadProviderModels(ctx, providerId) {
  const settings = ctx.get('settings')
  const entry = ctx.get('llm')?.listConfigurableProviders?.().find((candidate) => candidate.provider === providerId)
  if (!settings || !entry) throw new Error(t('model.providerUnavailable'))
  const descriptor = settings.describe({ redactSecrets: true }).find((candidate) => String(candidate.ns) === entry.settingsNs)
  if (!descriptor) throw new Error(t('model.namespaceUnavailable'))
  const profile = valueAt(descriptor.value, entry.settingsPath)
  const record = typeof profile === 'object' && profile !== null ? profile : {}
  const stored = normalizeModels(record.models)
  const storedIds = new Set(stored.map((model) => model.id))
  const discovered = await fetchProviderModels(ctx, entry, record)
  const fetched = discovered.models
  const fetchFailed = discovered.failed
  const items = []
  // The refusal, verbatim: "answered 401; check the API key" and "no model
  // listing for this protocol" are the difference between a fetch that looks
  // broken and one a user can fix with the next keystroke.
  if (discovered.error) {
    items.push({ kind: 'model-error', label: discovered.error, wide: true, indent: 1, tone: 'warning', disabled: true, selectable: false })
  }
  const seen = new Set()
  const rows = []
  const pushRow = (model) => {
    if (!model?.id || seen.has(model.id)) return
    seen.add(model.id)
    const checked = storedIds.has(model.id)
    const saved = stored.find((candidate) => candidate.id === model.id)
    rows.push({
      kind: 'model-toggle',
      label: model.id + capabilitySuffix(model),
      // The saved entry owns the capacities: a model the user corrected must
      // read back as corrected, not as what the endpoint advertises.
      value: (checked ? '[x]' : '[ ]') + capacitySuffix(saved ?? model),
      modelId: model.id,
      checked,
      // What the entry would be if adopted: the endpoint's metadata, or the
      // stored entry itself when the row came from the saved list.
      candidate: model,
      // Position in the saved list, or -1 for a model this provider lists
      // nowhere yet. The editor addresses the array by position.
      storedIndex: saved === undefined ? -1 : stored.indexOf(saved),
      storedModels: stored,
      providerId,
      settingsNs: entry.settingsNs,
      providerPath: entry.settingsPath,
      revision: descriptor.revision,
      disabled: !settings.writable,
    })
  }
  for (const model of fetched) pushRow(model)
  // Saved models that the catalog no longer returns stay toggleable.
  for (const model of stored) pushRow(model)
  if (fetched.length > 0) {
    const picked = fetched.filter((model) => storedIds.has(model.id)).length
    items.push({
      kind: 'model-select-all',
      label: t('model.selectAll'),
      value: (picked === fetched.length ? '[x] ' : '[ ] ') + picked + '/' + fetched.length,
      allPicked: picked === fetched.length,
      candidates: fetched,
      storedModels: stored,
      providerId,
      settingsNs: entry.settingsNs,
      providerPath: entry.settingsPath,
      revision: descriptor.revision,
      disabled: !settings.writable,
    })
  }
  items.push(...rows)
  if (rows.length === 0) {
    items.push({ label: fetchFailed ? t('model.noModels') : t('model.noModelsReturned'), value: '', disabled: true })
  }
  // The two actions a discovery round trip cannot cover: a model the endpoint
  // does not advertise (or one whose metadata needs correcting), and asking
  // again now that the endpoint came up.
  items.push({ kind: 'model-add', label: t('provider.field.addModel'), value: 'Enter', storedModels: stored, providerId, settingsNs: entry.settingsNs, providerPath: entry.settingsPath, revision: descriptor.revision, disabled: !settings.writable })
  items.push({ kind: 'model-refresh', label: t('model.refresh'), value: 'Enter', providerId, disabled: !settings.writable })
  return {
    settings,
    items,
    storedModels: stored,
    fetched,
    fetchFailed,
    fetchError: discovered.error,
    title: entry.displayName + ' · ' + t('model.models').toLowerCase(),
    subtitle: fetchFailed
      ? t('model.fetchUnavailable') + ' · ' + t('model.editHint')
      : t('model.fetchOk') + ' · ' + t('model.editHint'),
  }
}

export async function saveWebSetting(ctx, settings, item, value) {
  if (!item || item.disabled) return
  if (item.kind === 'host-setting') return saveHostSetting(settings, item, value)
  if (item.kind === 'secret') {
    if (!value.trim()) throw new Error(t('model.apiKeyEmpty'))
    const credentials = ctx.get('credentials')
    if (!credentials) throw new Error(t('model.credentialsUnavailable'))
    await credentials.set(item.credentialRef, value.trim())
    return
  }
  if (item.kind === 'path' || item.kind === 'path-choice') {
    const trimmed = value.trim()
    const op = trimmed === '' || trimmed === 'default' ? { op: 'unset', path: item.path } : { op: 'set', path: item.path, value: trimmed }
    await settings.mutate(item.ns, [op], item.revision)
    return
  }
  if (item.kind === 'input-modalities') {
    const modalities = value.trim() === tv('text + image') || value.trim() === 'text + image' ? ['text', 'image'] : ['text']
    await settings.mutate(item.ns, [{ op: 'set', path: item.path, value: modalities }], item.revision)
    return
  }
  if (item.kind === 'enable-provider') return settings.mutate(item.ns, [{ op: 'set', path: item.path, value: {} }], item.revision)
  if (item.kind === 'remove-provider') {
    const credentials = ctx.get('credentials')
    if (item.credentialRef && credentials) await credentials.unset(item.credentialRef)
    return settings.mutate(item.ns, [{ op: 'unset', path: item.path }], item.revision)
  }
  if (item.kind === 'default-provider') {
    // Resolve the new provider's first advertised model through the same
    // discovery seam as the model pickers, so a user-added (dormant) provider
    // answers its full catalog instead of failing on `listModels`.
    const llm = ctx.get('llm')
    let model
    const entry = llm?.listConfigurableProviders?.().find((candidate) => candidate.provider === value)
    if (entry) {
      const descriptor = settings.describe({ redactSecrets: true }).find((candidate) => String(candidate.ns) === entry.settingsNs)
      const profile = descriptor ? valueAt(descriptor.value, entry.settingsPath) : undefined
      const record = typeof profile === 'object' && profile !== null ? profile : {}
      const discovered = await fetchProviderModels(ctx, entry, record)
      model = discovered.models[0]?.id
    } else {
      const models = await llm?.listModels?.(value)
      model = models?.[0]?.id
    }
    if (!model) throw new Error(t('model.noProviderModels'))
    return settings.mutate(item.ns, [
      { op: 'set', path: ['provider'], value },
      { op: 'set', path: ['model'], value: model },
      { op: 'unset', path: ['reasoningEffort'] },
    ], item.revision)
  }
  if (item.kind === 'default-model') {
    return settings.mutate(item.ns, [
      { op: 'set', path: ['model'], value },
      { op: 'unset', path: ['reasoningEffort'] },
    ], item.revision)
  }
  // A model listed under its provider becomes the default route.
  if (item.kind === 'provider-model') {
    return settings.mutate(item.ns, [
      { op: 'set', path: ['provider'], value: item.providerId },
      { op: 'set', path: ['model'], value: item.modelId },
      { op: 'unset', path: ['reasoningEffort'] },
    ], item.revision)
  }
  // The auto-fetched selection window: toggle one model in or out of the
  // provider's saved models list. Existing stored entries keep their shape
  // (and their position, so nothing the user corrected is rewritten);
  // an adopted one keeps what the endpoint advertised.
  if (item.kind === 'model-toggle') {
    const next = [...(item.storedModels ?? [])]
    if (item.checked) {
      const index = next.findIndex((entry) => modelEntryId(entry) === item.modelId)
      if (index >= 0) next.splice(index, 1)
    } else if (!next.some((entry) => modelEntryId(entry) === item.modelId)) {
      next.push(adoptDiscovered(item.candidate) ?? { id: item.modelId })
    }
    return settings.mutate(item.settingsNs, [{ op: 'set', path: [...item.providerPath, 'models'], value: next }], item.revision)
  }
  // A model id typed by hand joins the saved list. Existing entries keep their
  // shape and their order; the new row is a plain `{ id }` record, which is all
  // a catalog model needs (the adapter fills the capacities it knows).
  if (item.kind === 'provider-model-add') {
    const id = value.trim()
    if (id === '') return
    const next = [...(item.storedModels ?? [])]
    if (next.some((entry) => modelEntryId(entry) === id)) throw new Error(t('provider.error.modelDuplicate', { id }))
    next.push({ id })
    return settings.mutate(item.ns, [{ op: 'set', path: [...item.path, 'models'], value: next }], item.revision)
  }
  // The whole-selection toggle: every model the endpoint advertised, or none.
  //
  // Deselecting means the empty list — the stored rows go too, which is the only
  // reading of "deselect all" that leaves nothing ticked. For a catalog route the
  // unset is also "serve your own catalog again"; a hand-declared route has no
  // catalog to fall back to, so the adapter refuses that write and says why.
  if (item.kind === 'model-select-all') {
    const next = item.allPicked ? [] : mergeModelSelection(item.storedModels ?? [], item.candidates ?? [])
    const path = [...item.providerPath, 'models']
    return settings.mutate(item.settingsNs, [next.length === 0 ? { op: 'unset', path } : { op: 'set', path, value: next }], item.revision)
  }
  if (!item.ns || !item.field) return
  if (item.ns === 'locale' && item.field === 'preference' && value === 'system') return settings.replace(item.ns, {}, item.revision)
  // A TUI-owned field set back to the value it defaults to is cleared rather
  // than written: the profile patch then carries no literal that a later
  // default change would have to fight, and `system` keeps following the OS.
  // The legacy namespace clears as a whole; a Config field unsets alone.
  if (item.legacySetting === true && value === 'system') return settings.replace(item.ns, {}, item.revision)
  if (item.kind === 'locale' && value === 'system') {
    return settings.mutate(item.ns, [{ op: 'unset', path: [item.field] }], item.revision)
  }
  return settings.update(item.ns, { [item.field]: value }, item.revision)
}

// MCP menu tab: the official `mcp-manager` fleet — the same `mcp-manager`
// Config entry the Web profile edits. Configured entries are editable (Enter
// opens the form, Del removes); entries the manager learned from bundle rows
// or connector registrations are read-only here and Enter restarts them.
export async function loadMcpSettings(ctx, { cwd } = {}) {
  const state = readMcpState(ctx, { cwd: cwd ?? process.cwd() })
  const items = [{ kind: 'header', label: t('mcp.servers'), value: '', disabled: true }]
  if (!state.available) {
    items.push({ kind: 'mcp-unavailable', label: t('mcp.unavailable'), wide: true, disabled: true, selectable: false })
  } else {
    if (state.rows.length === 0) {
      items.push({ kind: 'mcp-empty', label: t('mcp.empty'), value: '', disabled: true, selectable: false })
    }
    const manager = ctx?.get?.('mcpManager')
    for (const row of state.rows) {
      const view = describeMcpStatus(row.status)
      if (row.editable) {
        items.push({
          kind: 'mcp-server', label: row.name, value: view.value, tone: view.tone,
          serverName: row.name, record: row.entry, editable: true, disabled: false,
        })
      } else {
        items.push({
          kind: 'host-mcp-restart', label: row.name, value: view.value, tone: view.tone, serverName: row.name,
          disabled: typeof manager?.restart !== 'function' || row.status?.state === 'disabled' || row.configured === false,
        })
      }
      // The transport and target are information rows: navigation steps over
      // them so the selection never rests on a row with no action.
      if (row.entry) {
        items.push({
          kind: 'mcp-target', label: typeLabel(row.entry.transport), value: targetOf(row.entry),
          indent: 1, disabled: true, selectable: false,
        })
      }
      const error = statusError(row.status)
      if (error) items.push({ label: error, wide: true, indent: 1, disabled: true, selectable: false, tone: 'warning' })
    }
    if (state.rows.some((row) => !row.editable && row.configured)) {
      items.push({ label: t('mcp.managedElsewhere'), value: '', disabled: true, selectable: false })
    }
  }
  if (state.legacy.length) {
    items.push({ kind: 'header', label: t('mcp.legacyTitle'), value: '', disabled: true })
    items.push({
      kind: 'mcp-legacy', label: t('mcp.legacyHint'), value: shorten(state.legacy.join(', '), 64),
      wide: true, disabled: true, selectable: false, tone: 'warning',
    })
  }
  items.push({ kind: 'mcp-add', label: t('mcp.add'), value: 'Enter', disabled: !state.configurable })
  return {
    settings: null,
    items,
    title: t('mcp.title'),
    subtitle: t('mcp.subtitle'),
    menu: SETTINGS_MENU,
    menuIndex: MCP_MENU_INDEX,
    servers: state.servers,
    revision: state.revision,
  }
}

function shorten(text, max) {
  const value = String(text ?? '')
  return value.length <= max ? value : value.slice(0, max - 1) + '…'
}

// The add/edit form. `type` decides which connection fields exist, so switching
// it rebuilds the list instead of showing fields that would be ignored.
export function buildMcpFormItems(draft, { isEdit = false } = {}) {
  const items = [{ kind: 'header', label: isEdit ? t('mcp.form.edit', { name: draft.originalName || draft.name }) : t('mcp.form.add'), value: '', disabled: true }]
  // A stored server's name is its identity: it is the config key and the tool
  // namespace, so it stays fixed while editing and is only typed when adding.
  items.push({ kind: 'mcp-field', field: 'name', label: t('mcp.field.name'), value: draft.name, mcpText: true, disabled: isEdit })
  items.push({ kind: 'mcp-field', field: 'type', label: t('mcp.field.type'), value: draft.type, options: mcpTypeChoices() })
  items.push({ kind: 'mcp-field', field: 'timeoutMs', label: t('mcp.field.timeout'), value: draft.timeoutMs, mcpText: true })
  if (draft.type === 'stdio') {
    mcpField(items, draft, 'command', t('mcp.field.command'))
    mcpField(items, draft, 'args', t('mcp.field.args'))
    mcpField(items, draft, 'env', t('mcp.field.env'))
  } else {
    mcpField(items, draft, 'url', t('mcp.field.url'))
    mcpField(items, draft, 'headers', t('mcp.field.headers'))
  }
  items.push({ kind: 'mcp-field', field: 'enabled', label: t('mcp.field.enabled'), value: draft.enabled === false ? 'off' : 'on', options: valueChoices(['on', 'off']) })
  items.push({ kind: 'mcp-save', label: t('mcp.field.save'), value: 'Enter' })
  if (isEdit) {
    items.push({
      kind: 'mcp-restart', label: t('mcp.field.restart'), value: 'Enter',
      serverName: draft.originalName || draft.name,
    })
    items.push({
      kind: 'mcp-remove',
      label: t('mcp.field.remove'),
      value: 'Enter',
      serverName: draft.originalName || draft.name,
      confirmText: t('mcp.removeConfirm'),
    })
  }
  return items
}

// The choice rows carry their label separately from the committed value so the
// value in the config stays the short id (`stdio`, `http`).
export function mcpTypeChoices() {
  return [
    { label: t('mcp.choice.stdio'), value: 'stdio' },
    { label: t('mcp.choice.http'), value: 'http' },
  ]
}

function mcpField(items, draft, field, label) {
  items.push({
    kind: 'mcp-field',
    field,
    label,
    value: String(draft[field] ?? ''),
    mcpText: true,
    disabled: false,
  })
}
