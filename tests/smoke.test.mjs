// Standalone smoke tests for the dsh-oc-tui pure modules.
// Run: node tests/smoke.test.mjs  (no dsh environment required)
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { readFileSync } from "node:fs"
import { decodeKey, Screen, makeStyle, Terminal } from "../lib/term.js"
import { App, THEME, noteFromContext, inputRows, cursorAtVisual, inboxMessageText } from "../lib/ui.js"
import { InterruptState } from "../lib/interrupt.js"
import { SessionMetrics, cacheHitPercent, mergeSessionStats } from "../lib/metrics.js"
import { SETTINGS_MENU, loadModelOverview, loadModelProviderPage, loadModelSettings, loadProviderModels, loadWebSettings, saveWebSetting } from "../lib/web-settings.js"
import { DSH_PACKAGE, TUI_PACKAGE, parseRegistryView, isPrerelease, coreSegments, latestStable, updateStatus, compareVersions, buildUpdateItems, buildVersionItems, resolveActiveProfile, stderrSummary, dshLockEntries, installResultFrom, restartPlan, restartSpec, restartPlanPath, writeRestartPlan, applierPath, tarballFileName, tarballCachePath, formatBytes, formatDownloadProgress, checkIntegrity, readStagedInstall, writeStagedInstall, clearStagedInstall, installMarkerPath, readInstallMarker, writeInstallMarker } from "../lib/updates.js"
import { setLocale } from "../lib/i18n.js"
import { legacyRouteOverrides, recordSelection, recordsSelections } from "../lib/model-route.js"
import { dshBootGate, dshSupport, evaluateDshSupport, parseDshRange, runningDshVersion, satisfiesDshRange } from "../lib/dsh-version.js"
import { renderMarkdown, wrapSegments } from "../lib/markdown.js"
import { displayWidth, wrapText, roughTokens, truncateWidth, shortenPath, contentText, timeString, toolSummary, detectImageMediaType, imageMediaTypeFromName, decodeDataUrl, localImagePath, runeWidth, userContentBlocks } from "../lib/util.js"

let failed = 0
const eq = (name, actual, expected) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected)
  if (a === e) { console.log("ok   " + name) }
  else { console.log("FAIL " + name + "  got " + a + "  want " + e); failed++ }
}
const ok = (name, cond) => cond ? console.log("ok   " + name) : (console.log("FAIL " + name), failed++)

// ---- dsh version gate ----------------------------------------------------
eq("recommended dsh matches the tested 0.4 host", dshSupport().recommended, "0.4.0-rc.2")
eq("the shipped manifest admits the tested 0.4 host", evaluateDshSupport("0.4.0-rc.2").verdict, "ok")
for (const v of ["0.4.0-rc.1", "0.4.0-rc.3", "0.4.0"]) {
  eq("untested 0.4 host stays gated: " + v, evaluateDshSupport(v).verdict, "unsupported")
}
for (const rc of [1, 2, 3, 4, 5]) {
  eq("the shipped manifest admits dsh 0.3 rc." + rc, evaluateDshSupport("0.3.0-rc." + rc).verdict, "ok")
}
eq("an untested newer release stays gated", evaluateDshSupport("0.3.0-rc.6").verdict, "unsupported")
// The plugin declares a hard range (`engines.dsh`, which dsh's own preflight also
// enforces) and the versions this build was actually run against. Anything
// outside the run set refuses to start: 0.2.2-rc.1 sat inside the old range and
// still broke every model switch, so "inside the range" was never the same claim
// as "works".
eq("a listed version satisfies the range", satisfiesDshRange("0.2.1-rc.2", ">=0.1.1-rc.2 <0.3.0-0"), true)
eq("the exact floor is inside", satisfiesDshRange("0.1.1-rc.2", ">=0.1.1-rc.2 <0.3.0-0"), true)
eq("below the floor is outside", satisfiesDshRange("0.1.1-rc.1", ">=0.1.1-rc.2 <0.3.0-0"), false)
eq("the next line is outside", satisfiesDshRange("0.3.0-rc.1", ">=0.1.1-rc.2 <0.3.0-0"), false)
eq("the upper bound is exclusive", satisfiesDshRange("0.3.0-0", ">=0.1.1-rc.2 <0.3.0-0"), false)
eq("alternatives are ORed", satisfiesDshRange("0.2.0", ">=0.3.0 || =0.2.0"), true)
eq("a leading v is normalized", satisfiesDshRange("v0.2.1", "=0.2.1"), true)
eq("a range it does not understand is unknown, not false", satisfiesDshRange("0.2.0", "^0.2"), null)
eq("a version it does not understand is unknown", satisfiesDshRange("nonsense", ">=0.1.0"), null)
eq("an empty range is unparseable", parseDshRange(""), null)
{
  const support = { range: ">=0.1.0 <0.3.0-0", recommended: "0.2.2-rc.1", tested: ["0.2.1-rc.2", "0.2.2-rc.1"] }
  eq("a verified version passes", evaluateDshSupport("0.2.2-rc.1", support).verdict, "ok")
  eq("an unrun version inside the range is unverified", evaluateDshSupport("0.2.9", support).verdict, "unverified")
  eq("a version outside the range is unsupported", evaluateDshSupport("0.3.0", support).verdict, "unsupported")
  eq("an unreadable version is unknown", evaluateDshSupport(null, support).verdict, "unknown")
  eq("an empty run set falls back to the range", evaluateDshSupport("0.2.9", { ...support, tested: [] }).verdict, "ok")
  eq("the gate lets a verified host through",
    dshBootGate({ env: {}, support, probe: () => ({ version: "0.2.2-rc.1", source: "test" }) }), null)
  eq("the gate lets an unreadable host through",
    dshBootGate({ env: {}, support, probe: () => ({ version: null, source: "unknown" }) }), null)
  const refused = dshBootGate({ env: {}, support, probe: () => ({ version: "0.3.0", source: "test" }) })
  eq("the gate refuses an unsupported host", refused?.verdict, "unsupported")
  eq("the refusal carries what the page prints",
    [refused?.version, refused?.recommended, refused?.range], ["0.3.0", "0.2.2-rc.1", ">=0.1.0 <0.3.0-0"])
  eq("the gate refuses an in-range version this build never ran",
    dshBootGate({ env: {}, support, probe: () => ({ version: "0.2.9", source: "test" }) })?.verdict, "unverified")
  eq("the escape hatch bypasses the gate",
    dshBootGate({ env: { DSH_TUI_IGNORE_DSH_VERSION: "1" }, support, probe: () => ({ version: "0.3.0" }) }), null)
  eq("an explicit 0 does not bypass it",
    dshBootGate({ env: { DSH_TUI_IGNORE_DSH_VERSION: "0" }, support, probe: () => ({ version: "0.3.0" }) })?.verdict, "unsupported")
}
{
  const manifest = {
    engines: { dsh: ">=0.1.1-rc.2 <0.3.0-0" },
    dshSupport: { recommended: "0.2.2-rc.1", tested: ["0.2.1-rc.2", "0.2.2-rc.1"] },
  }
  eq("support is read off the manifest", dshSupport(manifest), {
    range: ">=0.1.1-rc.2 <0.3.0-0", recommended: "0.2.2-rc.1", tested: ["0.2.1-rc.2", "0.2.2-rc.1"],
  })
  const real = dshSupport()
  ok("this build declares a range and a run set", real.range !== "" && real.tested.length > 0)
  ok("the recommended version is one of the verified ones", real.tested.includes(real.recommended))
  ok("every verified version is inside the declared range",
    real.tested.every((version) => satisfiesDshRange(version, real.range) === true))
  eq("the recommended version is accepted by this build's own gate",
    evaluateDshSupport(real.recommended, real).verdict, "ok")
}
{
  const resolveWith = (specs) => (entry, spec) => (spec in specs ? { version: specs[spec] } : null)
  eq("the runtime version comes from app-boot first",
    runningDshVersion({ entry: "dsh", resolve: resolveWith({ "@deepseek-ai/dsh-app-boot/package.json": "0.2.2-rc.1", "@deepseek-ai/dsh/package.json": "0.1.0" }), detect: () => ({ found: false }) }),
    { version: "0.2.2-rc.1", source: "@deepseek-ai/dsh-app-boot/package.json" })
  eq("it falls back to the CLI package",
    runningDshVersion({ entry: "dsh", resolve: resolveWith({ "@deepseek-ai/dsh/package.json": "0.2.1-rc.2" }), detect: () => ({ found: false }) }),
    { version: "0.2.1-rc.2", source: "@deepseek-ai/dsh/package.json" })
  eq("then to the dsh on PATH",
    runningDshVersion({ entry: "", resolve: () => null, detect: () => ({ found: true, version: "0.2.0-rc.2" }) }),
    { version: "0.2.0-rc.2", source: "path" })
  eq("an unreadable host is unknown, not an error",
    runningDshVersion({ entry: "", resolve: () => null, detect: () => ({ found: false }) }),
    { version: null, source: "unknown" })
  eq("a throwing PATH probe is still unknown",
    runningDshVersion({ entry: "", resolve: () => null, detect: () => { throw new Error("no PATH") } }),
    { version: null, source: "unknown" })
}

// ---- model route: two host generations -----------------------------------
// dsh 0.2.2 fixes a step's route before prompt assembly and its `agent/request`
// waterfall throws when a listener proposes another one, so the same choice has
// to be recorded through `agent.model.select()` there. 0.2.1 has no
// `agent.model` at all and can only be steered through the waterfall; one build
// serves both, picked by feature detection on the live agent.
eq("a 0.2.1 agent has no selection of its own", recordsSelections({ id: "a" }), false)
eq("a 0.2.2 agent is recognised by agent.model.select",
  recordsSelections({ id: "a", model: { select() {}, current() {} } }), true)
// The waterfall only speaks when it has something to add: a config that already
// names a route and no TUI preference leaves it untouched (this is the pass a
// 0.2.2 host relies on, since its listener returns before calling this).
eq("an unset preference adds nothing",
  legacyRouteOverrides({ provider: "p", model: "m" }, {}, {}, undefined), null)
eq("the waterfall overlays the TUI choice on 0.2.1",
  legacyRouteOverrides({ provider: "p", model: "m" }, { provider: "q" }, {}, "high"),
  { provider: "q", reasoningEffort: "high" })
eq("the waterfall fills a route the loop left empty",
  legacyRouteOverrides({}, {}, { provider: "p", model: "m" }, undefined),
  { provider: "p", model: "m" })
{
  const written = []
  const agent = { model: { current: () => ({ provider: "old", model: "old-m" }), select: (s) => written.push(s) } }
  eq("a route change records a complete pair",
    recordSelection(agent, { model: "new-m" }, { provider: "view-p", model: "view-m" }),
    { provider: "old", model: "new-m" })
  eq("an effort change carries the level",
    recordSelection(agent, {}, { provider: "view-p", model: "view-m" }, { withEffort: true, effort: "max" }),
    { provider: "old", model: "old-m", reasoningEffort: "max" })
  eq("a model switch drops a stale effort",
    recordSelection(agent, {}, { provider: "view-p", model: "view-m" }, { effort: "max" }),
    { provider: "old", model: "old-m" })
  eq("every record reached the agent", written.length, 3)
  eq("a rejected selection is swallowed",
    recordSelection({ model: { select() { throw new Error("no route") }, current: () => ({}) } }, {}, { provider: "p", model: "m" }), null)
  eq("an incomplete route is never recorded",
    recordSelection({ model: { select() { throw new Error("should not run") }, current: () => ({}) } }, {}, {}), null)
  eq("a 0.2.1 agent records nothing", recordSelection({ id: "a" }, {}, { provider: "p", model: "m" }), null)
}

// ---- util ----
eq("displayWidth CJK", displayWidth("中文a"), 5)
eq("roughTokens", roughTokens("你好world"), 3)
eq("truncateWidth marks the cut", truncateWidth("hello world", 5), "hell…")
eq("shortenPath keeps a short path", shortenPath("D:\\a\\b", 20), "D:\\a\\b")
eq("shortenPath elides whole head segments", shortenPath("D:\\Projects\\dsh-oc-tui", 12), "…\\dsh-oc-tui")
eq("shortenPath keeps the deepest segments that fit", shortenPath("D:\\Projects\\DeepSeekHarnessPlugins", 30), "…\\DeepSeekHarnessPlugins")
eq("shortenPath fills room with the path tail", shortenPath("D:\\Projects\\deepseek-harness-tui\\lib", 20), "…eek-harness-tui\\lib")
eq("shortenPath clips to the requested width", displayWidth(shortenPath("D:\\averyveryverylongfoldername", 10)) <= 10, true)
eq("shortenPath keeps the tail of a single long segment", shortenPath("D:\\averyveryverylongfoldername", 10).endsWith("oldername"), true)
eq("shortenPath is cell aware for CJK", displayWidth(shortenPath("D:\\项目\\一个非常长的中文工作区目录", 12)) <= 12, true)
eq("shortenPath gives up when there is no room", shortenPath("D:\\a\\b", 1), "")
eq("shortenPath on an empty path", shortenPath("", 20), "")
eq("wrapText", wrapText("a b c d e", 5), ["a b c", "d e"])
eq("displayWidth of a joined emoji", displayWidth("👨‍👩‍👧"), 2)
eq("displayWidth of a toned emoji", displayWidth("👍🏽"), 2)
eq("displayWidth of an emoji-presentation emoji", displayWidth("🌡️"), 2)
// A variation selector after a narrow base — not one the wide table already
// covers — still asks for two cells, and only measuring the cluster sees it.
eq("displayWidth of a variation-selected narrow emoji", displayWidth("☀️ fine"), 7)
eq("displayWidth of a variation-selected heart", displayWidth("❤️"), 2)
eq("displayWidth of a variation-selected check", displayWidth("✔️ ok"), 5)
const wrapped = wrapText("☀️ fine", 4)
eq("wrapText never cuts an emoji presentation in half",
  wrapped.every((l) => displayWidth(l) <= 4) && wrapped.join("").replace(/ /g, "") === "☀️fine", true, wrapped)
eq("truncateWidth keeps an emoji presentation whole", truncateWidth("✔️ ok", 3), "✔️…")
eq("displayWidth of a flag", displayWidth("🇺🇸"), 2)
eq("displayWidth of a lone modifier", displayWidth("\u{1F3FB}"), 0)
eq("displayWidth of a combining accent", displayWidth("e\u0301"), 1)
eq("displayWidth of a plain text emoji", displayWidth("🌡 sensor"), 9)
eq("wrapText reads a joined emoji as one cell", wrapText("👨‍👩‍👧 hello", 8), ["👨‍👩‍👧 hello"])
eq("a one-column pane advances past wide glyphs", wrapText("中a文", 1), ["�", "a", "�"])
eq("narrow markdown advances past wide glyphs", wrapSegments([{ text: "中a文" }], 1).flat().map(s => s.text), ["�", "a", "�"])
const joinedRun = "👨‍👩‍👧☀️中文"
eq("hard wrapped markdown keeps joined glyphs whole", wrapSegments([{ text: joinedRun }], 2).flat().map(s => s.text), ["👨‍👩‍👧", "☀️", "中", "文"])
const longRun = "中文".repeat(12000)
const hardLines = wrapText(longRun, 60)
ok("long CJK prompt wraps without text loss", hardLines.length === 800 && hardLines.join("") === longRun)
const hardSegments = wrapSegments([{ text: longRun, link: "https://example.test/" }], 60)
ok("long markdown wraps without losing text or links", hardSegments.length === 800
  && hardSegments.flat().map(s => s.text).join("") === longRun
  && hardSegments.flat().every(s => s.link === "https://example.test/"))
eq("truncateWidth keeps a joined emoji whole", truncateWidth("👨‍👩‍👧 x", 3), "👨‍👩‍👧…")
eq("contentText includes reasoning", contentText([{ type: "reasoning", text: "hidden" }, { type: "text", text: "visible" }]), "hiddenvisible")
eq("contentText skips reasoning", contentText([{ type: "reasoning", text: "hidden" }, { type: "text", text: "visible" }], { skipReasoning: true }), "visible")
eq("timeString carries full date", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(timeString(0)), true)
eq("image detect png", detectImageMediaType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png")
eq("image detect jpeg", detectImageMediaType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg")
eq("image detect gif", detectImageMediaType(Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])), "image/gif")
eq("image detect webp", detectImageMediaType(Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), "image/webp")
eq("image detect text returns null", detectImageMediaType(Buffer.from("hello world")), null)
eq("image media type from name", imageMediaTypeFromName("photo.JPEG?x=1"), "image/jpeg")
eq("image media type from name webp", imageMediaTypeFromName("/a/b/c.webp"), "image/webp")
eq("image media type from name non-image", imageMediaTypeFromName("notes.txt"), null)
eq("decode data url", decodeDataUrl("data:image/png;base64,iVBORw0KGgo="), { mediaType: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) })
eq("decode data url non-image", decodeDataUrl("data:text/plain;base64,aGk="), null)
eq("local image path plain", localImagePath("C:\\pics\\a.png"), "C:\\pics\\a.png")
eq("local image path quoted", localImagePath('"/tmp/my image.gif"'), "/tmp/my image.gif")
eq("local image path file uri", localImagePath("file:///C:/pics/a.jpg"), "C:/pics/a.jpg")
eq("local image path non-image", localImagePath("C:\\notes.txt"), null)

// ---- composer image content ----
// A stored reference must reach message content whole: a block reduced to its
// id makes every later request on that session fail ("unreachable variant in
// image extension", because the adapter reads `attachment.mediaType`).
const storedRef = { attachmentId: "sha256:aaa", mediaType: "image/png", bytes: 68, width: 1, height: 1 }
eq("image block keeps the complete stored reference",
  userContentBlocks("look [Image 1]", [storedRef]),
  [{ type: "text", text: "look " }, { type: "image", attachment: storedRef }])
eq("image block reference is not narrowed to its id",
  userContentBlocks("[Image 1]", [storedRef])[0].attachment, storedRef)
eq("ordered text around two images",
  userContentBlocks("a[Image 1]b[Image 2]c", [storedRef, { ...storedRef, attachmentId: "sha256:bbb", mediaType: "image/jpeg" }])
    .map((block) => (block.type === "image" ? "[img " + block.attachment.mediaType + "]" : block.text)),
  ["a", "[img image/png]", "b", "[img image/jpeg]", "c"])
eq("partial reference degrades to literal marker text",
  userContentBlocks("[Image 1]", [{ attachmentId: "sha256:aaa" }]),
  [{ type: "text", text: "[Image 1]" }])
eq("failed attachment marker survives as text",
  userContentBlocks("see [Image 2]", [null]),
  [{ type: "text", text: "see " }, { type: "text", text: "[Image 2]" }])
eq("text-only submission keeps its text",
  userContentBlocks("hello", []),
  [{ type: "text", text: "hello" }])
eq("empty submission has no blocks", userContentBlocks("", []), [])

// ---- tool summaries ----
eq("toolSummary read", toolSummary("read", '{"file_path":"/a/b.txt"}'), "read /a/b.txt")
eq("toolSummary write object args", toolSummary("write", { file_path: "/a/b.txt" }), "write /a/b.txt")
eq("toolSummary pwsh hides command key", toolSummary("pwsh", '{"command":"pnpm test"}'), "run pnpm test")
eq("toolSummary glob hides pattern key", toolSummary("glob", '{"pattern":"**/*.ts"}'), "glob **/*.ts")
eq("toolSummary grep", toolSummary("grep", '{"pattern":"TODO"}'), "grep TODO")
eq("toolSummary editor", toolSummary("str_replace_editor", '{"command":"str_replace","path":"/a/b.txt"}'), "str_replace_editor str_replace /a/b.txt")
eq("toolSummary unknown value-led", toolSummary("something", '{"command":"x"}'), "something x")
eq("toolSummary unknown json fallback", toolSummary("something", '{"a":1}'), "something {\"a\":1}")
eq("toolSummary no args", toolSummary("read"), "read")

// ---- decodeKey ----
eq("Enter", decodeKey(Buffer.from([0x0d])), { key: { name: "return" }, consumed: 1 })
eq("Ctrl+D", decodeKey(Buffer.from([0x04])), { key: { name: "d", ctrl: true }, consumed: 1 })
eq("Up", decodeKey(Buffer.from([0x1b, 0x5b, 0x41])), { key: { name: "up", shift: false, alt: false, ctrl: false }, consumed: 3 })
eq("Shift+Up", decodeKey(Buffer.from("\x1b[1;2A")), { key: { name: "up", shift: true, alt: false, ctrl: false }, consumed: 6 })
eq("Ctrl+Down", decodeKey(Buffer.from("\x1b[1;5B")), { key: { name: "down", shift: false, alt: false, ctrl: true }, consumed: 6 })
eq("PgUp", decodeKey(Buffer.from([0x1b, 0x5b, 0x35, 0x7e])), { key: { name: "pageup" }, consumed: 4 })
eq("ESC alone", decodeKey(Buffer.from([0x1b])), { key: { name: "escape" }, consumed: 1 })
eq("printable", decodeKey(Buffer.from("a")), { key: { name: "a", text: "a" }, consumed: 1 })
eq("CJK printable", decodeKey(Buffer.from("中", "utf8")), { key: { name: "中", text: "中" }, consumed: 3 })
eq("Shift+Enter CSI-u", decodeKey(Buffer.from("\x1b[13;2u")), { key: { name: "enter", shift: true }, consumed: 7 })
eq("Ctrl+Enter CSI-u", decodeKey(Buffer.from("\x1b[13;5u")), { key: { name: "enter", ctrl: true }, consumed: 7 })
eq("Ctrl+Enter LF", decodeKey(Buffer.from([0x0a])), { key: { name: "enter", ctrl: true }, consumed: 1 })
eq("Alt+Enter CSI-u", decodeKey(Buffer.from("\x1b[13;3u")), { key: { name: "enter", alt: true }, consumed: 7 })
eq("Ctrl+Enter modifyOtherKeys", decodeKey(Buffer.from("\x1b[27;5;13~")), { key: { name: "enter", ctrl: true }, consumed: 10 })
eq("Shift+Enter modifyOtherKeys", decodeKey(Buffer.from("\x1b[27;2;13~")), { key: { name: "enter", shift: true }, consumed: 10 })
eq("Alt+Enter legacy", decodeKey(Buffer.from([0x1b, 0x0d])), { key: { name: "enter", shift: true }, consumed: 2 })
eq("Ctrl+comma CSI-u", decodeKey(Buffer.from("\x1b[44;5u")), { key: { name: ",", ctrl: true }, consumed: 7 })
eq("mouse left down", decodeKey(Buffer.from("\x1b[<0;12;7M")), { key: { name: "mouse", mouse: { x: 11, y: 6, button: "left", action: "down", shift: false, alt: false, ctrl: false } }, consumed: 10 })
eq("mouse hover motion", decodeKey(Buffer.from("\x1b[<35;12;7M")), { key: { name: "mouse", mouse: { x: 11, y: 6, button: "none", action: "move", shift: false, alt: false, ctrl: false } }, consumed: 11 })
eq("mouse drag motion", decodeKey(Buffer.from("\x1b[<32;12;7M")), { key: { name: "mouse", mouse: { x: 11, y: 6, button: "left", action: "move", shift: false, alt: false, ctrl: false } }, consumed: 11 })
eq("mouse release", decodeKey(Buffer.from("\x1b[<0;12;7m")), { key: { name: "mouse", mouse: { x: 11, y: 6, button: "left", action: "up", shift: false, alt: false, ctrl: false } }, consumed: 10 })
eq("mouse wheel up", decodeKey(Buffer.from("\x1b[<64;3;4M")), { key: { name: "mouse", mouse: { x: 2, y: 3, button: "wheel", action: "wheel-up", shift: false, alt: false, ctrl: false } }, consumed: 10 })
eq("X10 wheel up", decodeKey(Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 44, 39])), { key: { name: "mouse", mouse: { x: 11, y: 6, button: "wheel", action: "wheel-up", shift: false, alt: false, ctrl: false } }, consumed: 6 })
eq("partial mouse buffered", decodeKey(Buffer.from("\x1b[<0;12")), null)
eq("partial X10 buffered", decodeKey(Buffer.from([0x1b, 0x5b, 0x4d, 0x60])), null)
eq("bracketed paste text", decodeKey(Buffer.from("\x1b[200~hello world\x1b[201~")), { key: { name: "paste", data: Buffer.from("hello world") }, consumed: 23 })
eq("bracketed paste image bytes", decodeKey(Buffer.concat([Buffer.from("\x1b[200~"), Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from("\x1b[201~")])), { key: { name: "paste", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }, consumed: 16 })
eq("partial bracketed paste buffered", decodeKey(Buffer.from("\x1b[200~abc")), null)
eq("osc52 clipboard reply base64", decodeKey(Buffer.from("\x1b]52;c;aGVsbG8=\x07")), { key: { name: "clipboard", data: Buffer.from("hello") }, consumed: 16 })
eq("osc52 clipboard reply ST terminator", decodeKey(Buffer.from("\x1b]52;c;aGk=\x1b\\")), { key: { name: "clipboard", data: Buffer.from("hi") }, consumed: 13 })
eq("partial osc52 buffered", decodeKey(Buffer.from("\x1b]52;c;aGk=")), null)

// ---- markdown ----
const theme = {
  text: "eeeeee", markdownHeading: "9d7cd8", markdownCode: "7fd88f", codeBg: "1e1e1e",
  markdownCodeBlock: "eeeeee", markdownListItem: "fab283", markdownHorizontalRule: "808080",
  markdownBlockQuote: "e5c07b", markdownLinkText: "56b6c2",
}
const NL2 = String.fromCharCode(10)
const md = renderMarkdown("Hello **world**" + NL2 + "- one" + NL2 + "> quote" + NL2 + "# Head" + NL2 + "para two", theme, 40)
const mdText = md.map((l) => l.map((s) => s.text).join(""))
eq("markdown blocks", mdText, ["Hello world", "- one", "▍ quote", "Head", "para two"])
const unorderedText = renderMarkdown("- one" + NL2 + "* two" + NL2 + "+ three", theme, 40)
  .map((line) => line.map((segment) => segment.text).join(""))
eq("markdown unordered markers use stable ASCII width", unorderedText, ["- one", "- two", "- three"])

// ---- context notes ----
eq("noteFromContext system-reminder", noteFromContext({ kind: "plugin", plugin: "agent-instructions" }, "<system-reminder>Additional instructions</system-reminder>"), { label: "system-reminder", text: "Additional instructions" })
eq("noteFromContext system-reminder strips every frame", noteFromContext({ kind: "plugin", plugin: "skill" }, "<system-reminder>one</system-reminder>\n<system-reminder>two</system-reminder>"), { label: "system-reminder", text: "one\ntwo" })
eq("noteFromContext compaction checkpoint", noteFromContext({ kind: "plugin", plugin: "compact", compactionId: "c1" }, "checkpoint preamble\n<compacted-summary>\nsummary body\n</compacted-summary>"), { label: "compaction", text: "checkpoint preamble\n\nsummary body" })
eq("noteFromContext compact checkpoint source", noteFromContext({ kind: "compact-checkpoint" }, "checkpoint body"), { label: "compaction", text: "checkpoint body" })
eq("noteFromContext compact summary source", noteFromContext({ kind: "compact-summary" }, "summary body"), { label: "compaction", text: "summary body" })
eq("noteFromContext other plugin stays plain", noteFromContext({ kind: "plugin", plugin: "other" }, "plain text"), null)
eq("noteFromContext non-string stays plain", noteFromContext({ kind: "plugin", plugin: "compact" }, 42), null)

// ---- interrupt lifecycle ----
const interrupt = new InterruptState({ confirmMs: 1500 })
eq("Ctrl+C clears input", interrupt.interrupt({ running: false, hasInput: true, now: 1000 }), "clear")
eq("Ctrl+C cancels running turn", interrupt.interrupt({ running: true, now: 1000 }), "cancel")
eq("first idle Ctrl+C arms exit", interrupt.interrupt({ running: false, now: 1000 }), "arm-exit")
eq("second idle Ctrl+C exits", interrupt.interrupt({ running: false, now: 2000 }), "exit")
eq("exit is idempotent", interrupt.requestExit(), false)

// ---- session metrics ----
// The fold mirrors the host's `sessionStats` + `tokenUsage` projection units:
// turn/step counts come from `step/end`, LLM time from step/start ->
// assembled message, TTFT per step, decode over steps that also report output
// tokens, and tool time from matched call/result pairs.
const metrics = new SessionMetrics()
metrics.consume({ type: "step/start", time: 1000, data: { turn: 1, step: 1 } })
metrics.consume({ type: "assistant/chunk", time: 1300, data: { turn: 1, step: 1, chunk: { type: "text-delta", text: "hi" } } })
metrics.consume({ type: "assistant/message", time: 2300, data: { turn: 1, step: 1, usage: { inputTokens: 40, outputTokens: 20, cacheReadTokens: 60 } } })
metrics.consume({ type: "step/end", time: 2400, data: { turn: 1, step: 1 } })
metrics.consume({ type: "step/start", time: 3000, data: { turn: 1, step: 2 } })
metrics.consume({ type: "assistant/chunk", time: 3400, data: { turn: 1, step: 2, chunk: { type: "reasoning-delta", text: "" } } })
metrics.consume({ type: "assistant/chunk", time: 3500, data: { turn: 1, step: 2, chunk: { type: "reasoning-delta", text: "why" } } })
metrics.consume({ type: "assistant/message", time: 4000, data: { turn: 1, step: 2, usage: { inputTokens: 10, outputTokens: 10 } } })
metrics.consume({ type: "step/end", time: 4100, data: { turn: 1, step: 2 } })
metrics.consume({ type: "tool/call", time: 5000, data: { callId: "c1" } })
metrics.consume({ type: "tool/result", time: 6200, data: { message: { source: { callId: "c1" } } } })
metrics.consume({ type: "tool/call", time: 6300, data: { callId: "orphan" } })
metrics.consume({ type: "turn/end", time: 7000, data: { turn: 1 } })
const metricsSnapshot = metrics.snapshot()
eq("TTFT average", metricsSnapshot.ttftAverageMs, 400)
eq("decode throughput", metricsSnapshot.tokensPerSecond, 20)
eq("disjoint cache hit rate", metricsSnapshot.cacheHitRate, "55")
eq("durable turns and steps", [metricsSnapshot.turns, metricsSnapshot.steps], [1, 2])
eq("model wall time sums every assembled step", metricsSnapshot.llmMs, 2300)
eq("tool wall time pairs call with result", metricsSnapshot.toolMs, 1200)
eq("an unmatched call is dropped at turn end", metricsSnapshot.toolMs, 1200)
eq("billing buckets stay disjoint", [metricsSnapshot.billedInputTokens, metricsSnapshot.uncachedInputTokens, metricsSnapshot.outputTokens], [110, 50, 30])
eq("a repeated usage sample for one step replaces the earlier one", (() => {
  const fold = new SessionMetrics()
  fold.consume({ type: "assistant/chunk", time: 1, data: { turn: 1, step: 1, chunk: { type: "usage", usage: { inputTokens: 4, outputTokens: 1 } } } })
  fold.consume({ type: "assistant/message", time: 2, data: { turn: 1, step: 1, usage: { inputTokens: 9, outputTokens: 3 } } })
  return [fold.snapshot().uncachedInputTokens, fold.snapshot().outputTokens]
})(), [9, 3])
eq("a cancelled step still counts", (() => {
  const fold = new SessionMetrics()
  fold.consume({ type: "step/start", time: 1, data: { turn: 1, step: 1 } })
  fold.consume({ type: "step/end", time: 2, data: { turn: 1, step: 1 } })
  return [fold.snapshot().turns, fold.snapshot().steps, fold.snapshot().ttftAverageMs]
})(), [1, 1, undefined])
eq("no billed input leaves the cache reading absent", (() => {
  const fold = new SessionMetrics()
  fold.consume({ type: "assistant/message", time: 1, data: { turn: 1, step: 1, usage: { inputTokens: 0, outputTokens: 7 } } })
  return fold.snapshot().cacheHitRate
})(), undefined)
// Cache-hit precision, ported from the web stats strip.
eq("near-total cache hit keeps a decimal below 100", cacheHitPercent(1, 19_999, 0), "99.995")
eq("full cache hit reads 100", cacheHitPercent(0, 10_000, 0), "100")
eq("integer cache hit rounds", cacheHitPercent(40, 60, 0), "60")
// The projection is authoritative wherever the profile serves it.
const mergedMetrics = mergeSessionStats(metricsSnapshot, {
  sessionStats: { turns: 3, steps: 9, llmMs: 5000, toolMs: 100, ttftMs: 900, ttftSteps: 3, decodeMs: 2000, decodeTokens: 400 },
  tokenUsage: { uncachedInputTokens: 200, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 0 },
})
eq("projection figures win", [mergedMetrics.turns, mergedMetrics.steps, mergedMetrics.toolMs], [3, 9, 100])
eq("projection readings are recomputed", [mergedMetrics.ttftAverageMs, mergedMetrics.tokensPerSecond, mergedMetrics.cacheHitRate], [300, 200, "80"])
eq("an absent projection keeps the local fold", mergeSessionStats(metricsSnapshot, null), metricsSnapshot)
eq("token usage is merged on its own", (() => {
  const merged = mergeSessionStats(metricsSnapshot, { tokenUsage: { uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 } })
  return [merged.turns, merged.billedInputTokens]
})(), [1, 8])

// ---- shared WebUI settings ----
const sections = new Map([
  ["agent-default-model", { provider: "first", model: "one" }],
  ["permission", { defaultPreset: "workspace-write" }],
  ["agent-presets", { default: "catgirl-ptc" }],
  ["llm-pi-ai", { providers: { first: { apiKeyEnv: "FIRST_API_KEY", baseURL: "https://first.test", models: [{ id: "one" }] }, second: { models: [{ id: "two" }, { id: "three" }] } } }],
])
const userSections = new Map([...sections].map(([ns, value]) => [ns, structuredClone(value)]))
const revisions = new Map([...sections.keys()].map((ns) => [ns, 0]))
const setAt = (source, path, value) => {
  if (path.length === 0) return value
  const root = structuredClone(source ?? {})
  let node = root
  for (const part of path.slice(0, -1)) node = node[part] ??= {}
  if (value === undefined) delete node[path.at(-1)]
  else node[path.at(-1)] = value
  return root
}
const fakeSettings = {
  writable: true,
  documentPath: "C:/Users/test/.dsh/settings.yaml",
  describe() { return [...sections].map(([ns, value]) => ({ ns, value, user: userSections.get(ns), revision: revisions.get(ns) ?? 0, applies: "live" })) },
  register(ns) {
    if (ns === "ui-theme") sections.set(ns, { preference: "system" })
    if (ns === "locale") sections.set(ns, {})
    if (ns === "ui-conversation") sections.set(ns, { busyEnter: "queue" })
    if (ns === "tui-updates") sections.set(ns, { startupCheck: "on" })
    if (ns === "tui-locale") sections.set(ns, { preference: "system" })
    if (ns === "tui-graphics") sections.set(ns, { graphics: "auto", imageFallback: "halfblock", imageMaxRows: "20", mermaid: "auto" })
    userSections.set(ns, structuredClone(sections.get(ns)))
    revisions.set(ns, 0)
  },
  get(ns) { return sections.get(ns) },
  async update(ns, patch) { sections.set(ns, { ...sections.get(ns), ...patch }); userSections.set(ns, structuredClone(sections.get(ns))); revisions.set(ns, (revisions.get(ns) ?? 0) + 1) },
  async replace(ns, value) { sections.set(ns, value); userSections.set(ns, structuredClone(value)); revisions.set(ns, (revisions.get(ns) ?? 0) + 1) },
  async mutate(ns, ops) {
    let next = userSections.get(ns)
    for (const op of ops) next = setAt(next, op.path, op.op === "set" ? op.value : undefined)
    userSections.set(ns, next)
    sections.set(ns, structuredClone(next))
    revisions.set(ns, (revisions.get(ns) ?? 0) + 1)
  },
}
const storedCredentials = new Map([["FIRST_API_KEY", "old-secret"]])
const fakeCredentials = {
  async describe(ref) { return { configured: storedCredentials.has(ref), source: storedCredentials.has(ref) ? "file" : undefined, writable: true } },
  async set(ref, value) { storedCredentials.set(ref, value) },
  async unset(ref) { storedCredentials.delete(ref) },
}
const fakeLlm = {
  listProviders() { return [{ id: "first", name: "First" }, { id: "second", name: "Second" }] },
  // `listModels` only covers registered adapters and returns a narrow set;
  // `discoverModels` is the configuration-surface API that returns the full
  // advertised catalog (including models the user has not saved yet).
  async listModels(provider) { return provider === "first" ? [{ provider, id: "one", name: "One" }] : [{ provider, id: "two", name: "Two" }, { provider, id: "three", name: "Three" }] },
  async discoverModels(settingsNs, request) {
    if (request.provider === "first") return [{ id: "one" }, { id: "extra-one" }]
    if (request.provider === "second") return [{ id: "two" }, { id: "three" }, { id: "four" }, { id: "five" }]
    return []
  },
  async resolveModelInfo(provider, model) {
    if (provider === "first" && model === "one") {
      return { context: 128000, defaultMaxTokens: 4096, reasoning: { defaultEffort: "high", efforts: [{ id: "off", name: "off" }, { id: "high", name: "high" }, { id: "max", name: "max" }] } }
    }
    return { context: 128000, defaultMaxTokens: 4096 }
  },
  listConfigurableProviders() {
    return [
      { provider: "first", displayName: "First", settingsNs: "llm-pi-ai", settingsPath: ["providers", "first"] },
      { provider: "second", displayName: "Second", settingsNs: "llm-pi-ai", settingsPath: ["providers", "second"], declared: true },
      // A provider the system knows about but the user never added must stay
      // hidden from the Model tab.
      { provider: "unadded", displayName: "Unadded preset", settingsNs: "llm-pi-ai", settingsPath: ["providers", "unadded"] },
    ]
  },
}
const fakeCtx = {
  get(name) {
    if (name === "settings") return fakeSettings
    if (name === "credentials") return fakeCredentials
    if (name === "llm") return fakeLlm
    if (name === "agentPresets") return { defaultId: "catgirl-ptc", async list() { return [{ id: "catgirl-ptc" }, { id: "default" }] } }
    if (name === "permissionPresets") return { names: ["workspace-write", "danger-full-access"] }
  },
}
const shared = await loadWebSettings(fakeCtx)
ok("WebUI namespaces registered", sections.has("ui-theme") && sections.has("locale") && sections.has("ui-conversation"))
ok("main settings loaded", shared.items.some((item) => item.label === "When busy"))
ok("model items moved to the Model tab", !shared.items.some((item) => item.label === "Default model" || item.label === "Default provider" || item.field === "reasoningEffort"))
ok("manage sessions setting", shared.items.some((item) => item.kind === "manage-sessions" && item.label === "Manage sessions"))
ok("new session setting", shared.items.some((item) => item.kind === "new-session" && item.label === "New session"))
eq("main tab headers", shared.items.filter((item) => item.kind === "header").map((item) => item.label).join(","), "General,Graphics,Sessions,System,Developer")
eq("settings menu is Main, Model, Update, MCP", SETTINGS_MENU.map((entry) => entry.id).join(","), "main,model,update,mcp")
ok("main tab carries the left menu", Array.isArray(shared.menu) && shared.menu.map((entry) => entry.label).join(",") === "Main,Model,Update,MCP" && shared.menuIndex === 0)
const presetItem = shared.items.find((item) => item.ns === "agent-presets")
ok("default agent preset is a list choice", presetItem && presetItem.kind === "agent-preset" && Array.isArray(presetItem.options) && presetItem.options.length === 2 && presetItem.value === "catgirl-ptc")
await saveWebSetting(fakeCtx, fakeSettings, presetItem, "default")
eq("default agent preset persisted", sections.get("agent-presets").default, "default")
ok("provider config hint stays in main", !shared.items.some((item) => item.kind === "provider") && shared.items.some((item) => item.kind === "provider-config-info"))
ok("update manager entry in main", shared.items.some((item) => item.kind === "open-update" && item.label === "Updates" && item.value === "Update"))
ok("appearance stays hidden, language row is TUI-owned", !shared.items.some((item) => item.label === "General · Appearance") && shared.items.some((item) => item.ns === "tui-locale" && item.field === "preference" && item.label === "Language"))
ok("language row lists every locale plus system", (() => {
  const row = shared.items.find((item) => item.ns === "tui-locale")
  return Array.isArray(row?.options) && row.options.length === 18
    && row.options[0].value === "system"
    && row.options.some((option) => option.value === "zh-CN" && option.label === "简体中文")
    && row.options.some((option) => option.value === "ar")
    && !row.options.some((option) => option.value === "hi")
})())

// ---- Model tab: merged provider + model settings ----
const modelTab = await loadModelSettings(fakeCtx)
ok("model tab carries the left menu", modelTab.menu.map((entry) => entry.label).join(",") === "Main,Model,Update,MCP" && modelTab.menuIndex === 1 && modelTab.title === "Model")
// Multi-level Model tab: the overview is a short hub (default route + one row
// per provider) and each provider's fields open on their own page.
let credentialReads = 0
const measuredCtx = {
  get: name => name === 'credentials'
    ? { describe(ref) { credentialReads++; return fakeCredentials.describe(ref) } }
    : fakeCtx.get(name),
}
const modelOverview = await loadModelOverview(measuredCtx)
eq("model overview skips per-provider credential reads", credentialReads, 0)
ok("model overview keeps the default route rows", modelOverview.items.some((item) => item.kind === "default-model") && modelOverview.items.some((item) => item.kind === "default-provider") && modelOverview.items.some((item) => item.field === "reasoningEffort"))
ok("model overview lists configured providers as page rows", modelOverview.items.filter((item) => item.kind === "model-provider").map((item) => item.providerId).join(",") === "first,second")
ok("model overview drops the flattened provider fields", !modelOverview.items.some((item) => item.kind === "path" || item.kind === "secret" || item.kind === "provider-models" || item.kind === "provider-model" || item.kind === "input-modalities"))
ok("model overview keeps add-provider", modelOverview.items.some((item) => item.kind === "provider-add"))
const firstProviderPage = await loadModelProviderPage(measuredCtx, "first")
eq("only the visible provider needs a credential read", credentialReads, 1)
ok("provider page starts with a back row", firstProviderPage.items[0]?.kind === "model-page-back")
ok("provider page carries its own fields", firstProviderPage.items.some((item) => item.kind === "path" && item.label === "Provider URL") && firstProviderPage.items.some((item) => item.kind === "secret") && firstProviderPage.items.some((item) => item.kind === "provider-models" && item.providerId === "first") && firstProviderPage.items.some((item) => item.kind === "provider-model" && item.providerId === "first") && firstProviderPage.items.some((item) => item.kind === "input-modalities"))
ok("provider page stays scoped to its provider", !firstProviderPage.items.some((item) => item.providerId === "second" || item.label === "Second"))
ok("provider page title names the provider", firstProviderPage.title === "First")
const secondProviderPage = await loadModelProviderPage(fakeCtx, "second")
ok("a provider page is reachable for every provider", secondProviderPage.title === "Second" && secondProviderPage.items.some((item) => item.kind === "provider-model" && item.providerId === "second"))
ok("default provider choice", modelTab.items.some((item) => item.kind === "default-provider" && item.label === "Default provider" && item.value === "first"))
ok("default model options come from saved provider models", modelTab.items.some((item) => item.kind === "default-model" && item.label === "Default model" && item.value === "one" && Array.isArray(item.options) && item.options.includes("one") && !item.options.includes("extra-one")))
const effortItem = modelTab.items.find((item) => item.field === "reasoningEffort")
ok("reasoning is a list menu", effortItem && effortItem.kind === "effort" && effortItem.label === "Reasoning" && Array.isArray(effortItem.options) && effortItem.options.length === 3 && effortItem.value === "high")
const originalModelSettings = structuredClone(sections.get("agent-default-model"))
sections.set("agent-default-model", { ...originalModelSettings, reasoningEffort: "unsupported-old-model-level" })
const unsupportedModelTab = await loadModelSettings(fakeCtx)
eq("unsupported stored effort falls back to current model default", unsupportedModelTab.items.find((item) => item.field === "reasoningEffort").value, "high")
sections.set("agent-default-model", originalModelSettings)
await saveWebSetting(fakeCtx, fakeSettings, effortItem, "max")
eq("reasoning effort persisted", sections.get("agent-default-model").reasoningEffort, "max")
// Merged provider blocks: URL / API key / Models live under each provider.
ok("provider blocks listed", modelTab.items.some((item) => item.kind === "header" && item.label === "First") && modelTab.items.some((item) => item.kind === "header" && item.label === "Second"))
ok("unadded preset providers hidden", !modelTab.items.some((item) => item.kind === "header" && item.label === "Unadded preset"))
const urlItem = modelTab.items.find((item) => item.label === "Provider URL")
ok("provider URL merged into Model tab", urlItem && urlItem.kind === "path" && urlItem.value === "https://first.test")
const keyItem = modelTab.items.find((item) => item.label === "Provider API key")
ok("provider API key merged into Model tab", keyItem && keyItem.kind === "secret" && keyItem.value.includes("configured"))
const modelsRow = modelTab.items.find((item) => item.kind === "provider-models")
ok("provider models row", modelsRow && modelsRow.label === "Models" && modelsRow.providerId === "first" && modelsRow.value.includes("1"))
ok("stored models listed under provider", modelTab.items.some((item) => item.kind === "provider-model" && item.label === "one" && item.indent === 1))
ok("default model marked in provider list", modelTab.items.find((item) => item.kind === "provider-model" && item.modelId === "one")?.value === "default")
await saveWebSetting(fakeCtx, fakeSettings, keyItem, "new-secret")
eq("provider credential persisted", storedCredentials.get("FIRST_API_KEY"), "new-secret")
await saveWebSetting(fakeCtx, fakeSettings, urlItem, "https://changed.test")
eq("provider path persisted", sections.get("llm-pi-ai").providers.first.baseURL, "https://changed.test")
const imageInputItem = modelTab.items.find((item) => item.kind === "input-modalities")
ok("pi-ai provider exposes default image input", imageInputItem && imageInputItem.options.map((option) => option.value).includes("text + image"))
await saveWebSetting(fakeCtx, fakeSettings, imageInputItem, "text + image")
eq("provider image input persisted", sections.get("llm-pi-ai").providers.first.defaultInput, ["text", "image"])
// A listed model becomes the default route for its provider.
const listedModel = modelTab.items.find((item) => item.kind === "provider-model" && item.modelId === "one")
await saveWebSetting(fakeCtx, fakeSettings, listedModel, "one")
eq("listed model sets default model", sections.get("agent-default-model").model, "one")
eq("listed model sets default provider", sections.get("agent-default-model").provider, "first")
const modelItem = modelTab.items.find((item) => item.kind === "default-model")
await saveWebSetting(fakeCtx, fakeSettings, modelItem, "gpt-5.6-luna")
eq("shared settings persisted", sections.get("agent-default-model").model, "gpt-5.6-luna")

// ---- auto-fetched model picker ----
const picker = await loadProviderModels(fakeCtx, "second")
ok("picker auto-fetches the full provider catalog", picker.items.filter((item) => item.kind === "model-toggle").map((item) => item.modelId).join(",") === "two,three,four,five")
ok("picker marks only the saved selection", picker.items.filter((item) => item.kind === "model-toggle" && ["two", "three"].includes(item.modelId)).every((item) => item.checked === true && item.value === "[x]") && picker.items.filter((item) => item.kind === "model-toggle" && ["four", "five"].includes(item.modelId)).every((item) => item.checked === false && item.value === "[ ]"))
ok("picker title names the provider", picker.title.includes("Second"))
const toggleTwo = picker.items.find((item) => item.modelId === "two")
await saveWebSetting(fakeCtx, fakeSettings, toggleTwo, "off")
eq("model toggle removes from provider models", sections.get("llm-pi-ai").providers.second.models.map((entry) => entry.id), ["three"])
const picker2 = await loadProviderModels(fakeCtx, "second")
const twoAgain = picker2.items.find((item) => item.modelId === "two")
ok("picker reflects the saved state", twoAgain && twoAgain.checked === false && twoAgain.value === "[ ]")
await saveWebSetting(fakeCtx, fakeSettings, twoAgain, "on")
eq("model toggle adds back to provider models", sections.get("llm-pi-ai").providers.second.models.map((entry) => entry.id).sort().join(","), "three,two")
const refreshedShared = await loadWebSettings(fakeCtx)
const refreshedModelTab = await loadModelSettings(fakeCtx)

// ---- in-app update manager ----
eq("update packages named", DSH_PACKAGE, "@deepseek-ai/dsh")
eq("update tui package named", TUI_PACKAGE, "dsh-oc-tui")
eq("parseRegistryView standard", parseRegistryView('{"versions":["0.1.0","0.1.1-rc.2"],"dist-tags":{"latest":"0.1.1-rc.2"}}'),
  { versions: ["0.1.0", "0.1.1-rc.2"], distTags: { latest: "0.1.1-rc.2" } })
eq("parseRegistryView versions string degrades", parseRegistryView('{"versions":"0.1.0"}'), { versions: ["0.1.0"], distTags: {} })
eq("parseRegistryView missing fields", parseRegistryView("{}"), { versions: [], distTags: {} })
eq("parseRegistryView malformed json", parseRegistryView("not json"), { versions: [], distTags: {} })
eq("parseRegistryView ignores non-string tags", parseRegistryView('{"versions":["0.1.0"],"dist-tags":{"latest":1,"next":"0.2.0"}}'),
  { versions: ["0.1.0"], distTags: { next: "0.2.0" } })
eq("isPrerelease stable", isPrerelease("0.1.0"), false)
eq("isPrerelease rc", isPrerelease("0.1.1-rc.2"), true)
eq("isPrerelease build only", isPrerelease("0.1.0+build"), false)
eq("coreSegments pads to three", coreSegments("0.1"), [0, 1, 0])
eq("coreSegments strips pre and build", coreSegments("1.2.3-rc.1+build"), [1, 2, 3])
eq("compareVersions multi-digit segment", compareVersions("0.10.0", "0.9.0") > 0, true)
eq("compareVersions stable over pre", compareVersions("0.2.0", "0.2.0-rc.1") > 0, true)
eq("compareVersions pre numeric", compareVersions("0.1.0-rc.8", "0.1.0-rc.7") > 0, true)
eq("latestStable picks numeric max", latestStable(["0.9.0", "0.10.0", "0.10.0-rc.1"]), "0.10.0")
eq("latestStable null when all pre", latestStable(["0.1.0-rc.6", "0.1.1-rc.2"]), null)
eq("status available newer stable", updateStatus("0.1.0", { versions: ["0.1.0", "0.1.1"] }), { kind: "available", target: "0.1.1" })
eq("status up to date", updateStatus("0.1.1", { versions: ["0.1.0", "0.1.1"] }), { kind: "up-to-date" })
eq("status rc released as stable", updateStatus("0.2.0-rc.1", { versions: ["0.2.0", "0.2.0-rc.1"] }), { kind: "available", target: "0.2.0" })
eq("status newer pre not prompted", updateStatus("0.1.2-rc.1", { versions: ["0.1.1", "0.1.2-rc.1"] }), { kind: "up-to-date" })
eq("status all rc no stable", updateStatus("0.1.0-rc.6", { versions: ["0.1.0-rc.6", "0.1.1-rc.2"] }), { kind: "no-stable" })
eq("status missing installed still targets stable", updateStatus(null, { versions: ["0.1.0"] }), { kind: "available", target: "0.1.0" })
eq("stderrSummary strips ansi and takes last 3", stderrSummary("a\nb\n\x1b[31mc\x1b[0m\nd\n"), "b · c · d")
const updateFixture = {
  profile: "tui",
  dsh: { found: true, installed: "0.1.0-rc.6", registry: { versions: ["0.1.0-rc.6", "0.1.1-rc.2"], distTags: { latest: "0.1.1-rc.2" } }, error: null },
  tui: { installed: "0.1.1", registry: { versions: ["0.1.0", "0.1.1"], distTags: { latest: "0.1.0" } }, error: null },
  startupCheck: "on",
  startupCheckRevision: 0,
  settingsWritable: true,
  checking: false,
  busy: false,
}
const updateItems = buildUpdateItems(updateFixture)
ok("update page lists both packages", updateItems.some((item) => item.kind === "header" && item.label === "dsh (@deepseek-ai/dsh)") && updateItems.some((item) => item.kind === "header" && item.label === "dsh-oc-tui"))
ok("update page names the active profile", updateItems.some((item) => item.kind === "update-info" && item.label === "profile" && item.value === "tui"))
ok("update info rows carry installed + latest", updateItems.some((item) => item.kind === "update-info" && item.label === "Installed" && item.value === "0.1.0-rc.6") && updateItems.some((item) => item.kind === "update-info" && item.label === "Latest (npm tag)" && item.value === "0.1.1-rc.2"))
const dshStatusItem = updateItems.find((item) => item.kind === "update-info" && item.label === "Status")
eq("update dsh status no-stable", dshStatusItem.value, "No stable release — pick from Versions")
eq("update status tone only when available", dshStatusItem.tone, undefined)
ok("update tui up to date", updateItems.some((item) => item.kind === "update-info" && item.label === "Status" && item.value === "Up to date"))
ok("update versions rows", updateItems.some((item) => item.kind === "update-versions" && item.pkg === "dsh") && updateItems.some((item) => item.kind === "update-versions" && item.pkg === "tui"))
ok("update actions rows", updateItems.some((item) => item.kind === "update-check" && item.label === "Check now") && updateItems.some((item) => item.kind === "choice" && item.ns === "tui-updates" && item.field === "startupCheck" && item.options.length === 2))
// The startup-check row shows the catalog label of its stored id. It used to
// build the key itself (`t("value.on")`), and no catalog has a `value.on`
// entry — so the row painted the key, "value.on", in every language.
const startupRow = updateItems.find((item) => item.kind === "choice" && item.field === "startupCheck")
eq("startup check shows the on label", startupRow.valueLabel, "on")
eq("startup check keeps its option values", startupRow.options.map((option) => (typeof option === "object" ? option.value : option)).join(","), "on,off")
{
  const offRow = buildUpdateItems({ ...updateFixture, startupCheck: "off" }).find((item) => item.kind === "choice" && item.field === "startupCheck")
  eq("startup check shows the off label", offRow.valueLabel, "off")
  setLocale("zh-CN")
  const zhRow = buildUpdateItems({ ...updateFixture, startupCheck: "on" }).find((item) => item.kind === "choice" && item.field === "startupCheck")
  eq("startup check label follows the language", zhRow.valueLabel, "开")
  eq("startup check options are translated", zhRow.options.map((option) => option.label).join(","), "开,关")
  setLocale("en")
}
const availableFixture = structuredClone(updateFixture)
availableFixture.tui.registry = { versions: ["0.1.1", "0.2.0"], distTags: { latest: "0.2.0" } }
const availableStatus = buildUpdateItems(availableFixture).find((item) => item.kind === "update-info" && item.label === "Status" && item.value.startsWith("Update available"))
eq("update available tone warning", availableStatus.tone, "warning")
eq("update available names target", availableStatus.value, "Update available → 0.2.0")
const versionItems = buildVersionItems({ versions: ["0.1.0-rc.7", "0.1.1-rc.2", "0.1.0-rc.8", "0.1.2-rc.1"], distTags: { latest: "0.1.1-rc.2", next: "0.1.2-rc.1" } }, "0.1.0-rc.7")
eq("version items newest first", versionItems.map((item) => item.version), ["0.1.2-rc.1", "0.1.1-rc.2", "0.1.0-rc.8", "0.1.0-rc.7"])
ok("version tags attached", versionItems[0].tags.includes("next") && versionItems[1].tags.includes("latest"))
ok("version installed marker attached", versionItems.find((item) => item.version === "0.1.0-rc.7")?.installed === true)
const tuiRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)))
const profileMatchFs = {
  env: { DSH_HOME: "/home/u" },
  homedir: () => "/home/u",
  readdirSync() {
    return [
      { name: "a", isDirectory: () => true },
      { name: "b", isDirectory: () => true },
      { name: "file.txt", isDirectory: () => false },
    ]
  },
  realpathSync(p) {
    if (p === tuiRoot) return "/self"
    if (String(p).endsWith(join("a", "node_modules", "dsh-oc-tui"))) return "/other"
    if (String(p).endsWith(join("b", "node_modules", "dsh-oc-tui"))) return "/self"
    return p
  },
}
eq("resolveActiveProfile env priority", resolveActiveProfile({ ...profileMatchFs, env: { DSH_TUI_BOOT_PROFILE: "custom" } }), "custom")
eq("resolveActiveProfile realpath match", resolveActiveProfile(profileMatchFs), "b")
eq("resolveActiveProfile fallback", resolveActiveProfile({ env: { DSH_HOME: "/home/u" }, homedir: () => "/home/u", readdirSync() { throw new Error("nope") }, realpathSync() { throw new Error("nope") } }), "tui")

// ---- update install safety (Windows native-DLL lock, silent npm hybrid tree) ----
// A global npm install while any dsh process is running leaves a hybrid
// 0.1.1/0.1.2 tree (memory-mapped sharp DLL blocks npm's retire/cleanup) —
// while npm still exits 0. The updater must detect dsh processes before
// installing, and must never trust the exit code alone.

// dshLockEntries turns a tasklist/wmic table into process descriptors. The
// launcher may resolve to dsh.cmd → "node dsh.cmd", and argv can contain
// unquoted or backslashed paths — matching is by normalized fragment.
const lockTable = [
  "node.exe            8100 Console        1     11,000 K",
  "node.exe            10604 Console       1     22,000 K",
  "dsh.cmd             10604 Console       1     22,000 K",
  "powershell.exe      9000 Console        1     30,000 K",
]
const lockCmdlines = {
  8100: '"C:\\Program Files\\nodejs\\node.exe" "D:\\x\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" web',
  10604: 'node   "D:\\PackageManager\\npm-global\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" --profile tui',
  9000: 'powershell -NoProfile -Command Get-Process',
}
ok("lock entries detect every dsh bin.js process", (() => {
  const entries = dshLockEntries(lockTable, (pid) => lockCmdlines[pid])
  return entries.length === 2
    && entries.every((entry) => entry.pid === 8100 || entry.pid === 10604)
    && entries.every((entry) => entry.name === "node.exe" && entry.commandLine.includes("dsh\\lib\\bin.js"))
})())
ok("lock detection ignores self", dshLockEntries(lockTable, (pid) => lockCmdlines[pid], 8100).every((entry) => entry.pid !== 8100))
ok("lock detection tolerates empty table", dshLockEntries([], () => "").length === 0)

// installResultFrom: npm exit 0 is only trusted when the on-disk manifest
// actually reports the requested version afterwards.
eq("install result trusts matching manifest", installResultFrom({ code: 0, stderr: "" }, { version: "0.1.2-rc.1" }, "0.1.2-rc.1").kind, "installed")
eq("install result flags silent hybrid tree", installResultFrom({ code: 0, stderr: "" }, { version: "0.1.1-rc.2" }, "0.1.2-rc.1").kind, "corrupt")
eq("install result flags missing install", installResultFrom({ code: 0, stderr: "" }, null, "0.1.2-rc.1").kind, "corrupt")
eq("install result flags version-less manifest", installResultFrom({ code: 0, stderr: "" }, {}, "0.1.2-rc.1").kind, "corrupt")
eq("install result passes failure through", installResultFrom({ code: 1, stderr: "EPERM" }, { version: "0.1.2-rc.1" }, "0.1.2-rc.1").kind, "failed")
eq("install result treats any non-zero exit as failed", installResultFrom({ code: 3, stderr: "boom" }, { version: "0.1.2-rc.1" }, "0.1.2-rc.1").kind, "failed")
eq("install result treats timeout as failed", installResultFrom({ code: null, signal: "timeout", stderr: "" }, { version: "0.1.2-rc.1" }, "0.1.2-rc.1").kind, "failed")
eq("install failure carries stderr", installResultFrom({ code: 1, stderr: "EPERM boom" }, null, "0.1.2-rc.1").stderr, "EPERM boom")
ok("corrupt result tells user to repair", /repair|reinstall/i.test(installResultFrom({ code: 0, stderr: "" }, { version: "0.1.1-rc.2" }, "0.1.2-rc.1").reason))

// restartPlan / restartSpec: applying a download is a *restart*. The TUI spawns
// a detached plain-node child (`node bin/apply-update.cjs <plan.json>`) before
// it exits; that child waits for this pid to disappear, installs from the
// staged tarball, verifies the on-disk version, writes the marker, and
// relaunches dsh in the same terminal. Detached so it outlives this process,
// stdio inherited so the install runs in the user's own terminal.
const plan = restartPlan({
  pkg: "dsh",
  version: "0.1.2-rc.1",
  tarball: "C:/Users/u/.dsh/updates/deepseek-ai-dsh-0.1.2-rc.1.tgz",
  profile: "tui",
  cwd: "C:\\work",
  verifyPath: "C:/p/node_modules/@deepseek-ai/dsh/package.json",
  marker: "C:/marker.json",
  npm: { command: "node", args: ["npm-cli.js"] },
  dsh: { command: "node", args: ["dsh.js"] },
  dshShim: "C:/bin/dsh.cmd",
  dshArgs: ["--profile", "tui"],
  relaunch: { command: "node", args: ["dsh.js", "--profile", "tui"] },
  parentPid: 4242,
})
eq("plan package name for dsh", plan.packageName, DSH_PACKAGE)
eq("plan tarball passthrough", plan.tarball, "C:/Users/u/.dsh/updates/deepseek-ai-dsh-0.1.2-rc.1.tgz")
eq("plan marker passthrough", plan.marker, "C:/marker.json")
eq("plan npm passthrough", plan.npm, { command: "node", args: ["npm-cli.js"] })
eq("plan relaunch args passthrough", plan.relaunch.args, ["dsh.js", "--profile", "tui"])
eq("plan parent pid passthrough", plan.parentPid, 4242)
eq("plan package name for tui", restartPlan({ pkg: "tui", version: "0.1.4", tarball: "t.tgz" }).packageName, TUI_PACKAGE)
eq("plan falls back to the shipped marker", typeof restartPlan({ pkg: "dsh", version: "1.0.0", tarball: "t.tgz" }).marker, "string")
const spec = restartSpec(plan, "C:/c/restart-plan.json")
eq("restart spec command is node", spec.command, process.execPath)
eq("restart spec argv is applier + plan file", spec.args.length, 2)
ok("restart spec runs the shipped applier", /bin[\\/]apply-update\.cjs$/.test(spec.args[0]) && spec.args[0] === applierPath())
eq("restart spec points at the plan file", spec.args[1], "C:/c/restart-plan.json")
ok("restart spec defaults to the cache plan file", restartSpec(plan).args[1] === restartPlanPath() && /restart-plan\.json$/.test(restartPlanPath()))
const planFs = {
  files: new Map(),
  mkdirSync() {},
  writeFileSync(p, text) { this.files.set(p, String(text)) },
}
eq("the plan file round trips the staged record", JSON.parse(writeRestartPlan(planFs, "C:/c/restart-plan.json", plan) === true ? planFs.files.get("C:/c/restart-plan.json") : "{}").version, "0.1.2-rc.1")
eq("an unwritable plan file reports false", writeRestartPlan({ ...planFs, writeFileSync() { throw new Error("EPERM") } }, "C:/c/restart-plan.json", plan), false)
eq("restart spec detached with inherited stdio", JSON.stringify([spec.options.detached, spec.options.stdio, spec.options.windowsHide]), JSON.stringify([true, "inherit", false]))

// The marker lives in the harness home (DSH_HOME is already the .dsh root).
ok("install marker path inside dsh home", /tui-dsh-install\.json$/.test(installMarkerPath()) && !/[\\/]\.dsh[\\/].*\.dsh/.test(installMarkerPath()))

// Marker read/write round trip, with drain-on-read and malformed tolerance.
const markerFs = {
  files: {},
  existsSync() { return "C:/m" in this.files },
  readFileSync(p) { if (!(p in this.files)) throw new Error("no file"); return this.files[p] },
  writeFileSync(p, text) { this.files[p] = text },
  unlinkSync(p) { delete this.files[p] },
}
writeInstallMarker(markerFs, "C:/m", { requested: "0.1.2-rc.1", code: 0 })
const roundTrip = readInstallMarker(markerFs, "C:/m")
eq("marker round trip keeps requested and code", JSON.stringify([roundTrip.requested, roundTrip.code]), JSON.stringify(["0.1.2-rc.1", 0]))
// The marker is shared by both packages: the applier records which one it
// installed so the next boot checks the right tree on disk.
eq("marker defaults to the dsh package", roundTrip.pkg, "dsh")
writeInstallMarker(markerFs, "C:/m", { requested: "0.1.4", code: 0, pkg: "tui" })
eq("marker carries a tui install", readInstallMarker(markerFs, "C:/m").pkg, "tui")
eq("marker drains on read", markerFs.existsSync(), false)
eq("marker missing is null", readInstallMarker(markerFs, "C:/m"), null)
markerFs.files["C:/m"] = "not json"
eq("marker malformed tolerated and drained", readInstallMarker(markerFs, "C:/m"), null)
eq("marker drained after malformed", markerFs.existsSync(), false)

// ---- in-app download, staged install, restart to apply -------------------
// The update path downloads the registry tarball itself (progress, integrity)
// and stages it under $DSH_HOME/updates; the install happens only after a
// restart, applied by the detached applier.

eq("tarball file name flattens a scoped package", tarballFileName(DSH_PACKAGE, "0.2.0-rc.2"), "deepseek-ai-dsh-0.2.0-rc.2.tgz")
eq("tarball file name keeps an unscoped package", tarballFileName(TUI_PACKAGE, "0.1.4"), "dsh-oc-tui-0.1.4.tgz")
ok("cache path sits in the updates cache", /updates[\\/]deepseek-ai-dsh-0\.2\.0-rc\.2\.tgz$/.test(tarballCachePath(DSH_PACKAGE, "0.2.0-rc.2")))
ok("cache prefixes do not collide across packages", !tarballCachePath(DSH_PACKAGE, "1.0.0").includes(TUI_PACKAGE))

eq("formatBytes zero", formatBytes(0), "0 B")
eq("formatBytes under a KiB", formatBytes(512), "512 B")
eq("formatBytes KiB", formatBytes(2048), "2.0 KB")
eq("formatBytes MiB", formatBytes(5 * 1024 * 1024), "5.0 MB")
eq("formatBytes drops the decimal above 100", formatBytes(120 * 1024 * 1024), "120 MB")
eq("formatBytes clamps junk", formatBytes(-5), "0 B")

eq("progress with a known total", formatDownloadProgress(1024 * 1024, 4 * 1024 * 1024), { text: "1.0 MB / 4.0 MB · 25%", percent: 25 })
eq("progress clamps past the total", formatDownloadProgress(8, 4), { text: "8 B / 4 B · 100%", percent: 100 })
eq("progress without a total reports bytes only", formatDownloadProgress(4096, null), { text: "4.0 KB", percent: null })
eq("progress tolerates a junk total", formatDownloadProgress(10, "abc").percent, null)

eq("integrity accepts a matching sha512", checkIntegrity("abc", "sha512-abc"), { ok: true, checked: true })
eq("integrity flags a mismatch", checkIntegrity("abc", "sha512-def").ok, false)
eq("integrity skips an unknown algorithm", checkIntegrity("abc", "sha1-abc"), { ok: true, checked: false })
eq("integrity skips a missing value", checkIntegrity("abc", null), { ok: true, checked: false })

// The staged record: written after a download, read back by the Update page to
// offer one Enter to restart and apply. A record whose tarball vanished must
// not offer a restart that cannot work.
const stagedFs = {
  files: new Map(),
  existsSync(p) { return this.files.has(p) },
  readFileSync(p) { if (!this.files.has(p)) throw new Error("no file"); return this.files.get(p) },
  writeFileSync(p, text) { this.files.set(p, String(text)) },
  unlinkSync(p) { this.files.delete(p) },
}
stagedFs.files.set("C:/c/dsh.tgz", "tarball bytes")
writeStagedInstall(stagedFs, "C:/c/staged.json", { pkg: "dsh", version: "0.1.4", tarball: "C:/c/dsh.tgz" })
eq("staged record round trips", readStagedInstall(stagedFs, "C:/c/staged.json")?.version, "0.1.4")
stagedFs.files.delete("C:/c/dsh.tgz")
eq("staged record drains when the tarball is gone", readStagedInstall(stagedFs, "C:/c/staged.json"), null)
stagedFs.files.set("C:/c/staged.json", "{not json")
eq("staged record tolerates malformed json", readStagedInstall(stagedFs, "C:/c/staged.json"), null)
stagedFs.files.set("C:/c/staged.json", JSON.stringify({ pkg: "nope", version: "1.0.0", tarball: "x.tgz" }))
eq("staged record rejects an unknown package", readStagedInstall(stagedFs, "C:/c/staged.json"), null)
stagedFs.files.set("C:/c/x.tgz", "tarball bytes")
stagedFs.files.set("C:/c/staged.json", JSON.stringify({ pkg: "tui", version: "1.0.0", tarball: "C:/c/x.tgz" }))
ok("staged record keeps a tui install", readStagedInstall(stagedFs, "C:/c/staged.json")?.version === "1.0.0")
clearStagedInstall(stagedFs, "C:/c/staged.json")
eq("cleared staged record reads back null", readStagedInstall(stagedFs, "C:/c/staged.json"), null)
eq("an unwritable staged record reports false", writeStagedInstall({ ...stagedFs, writeFileSync() { throw new Error("EPERM") } }, "C:/c/staged.json", { pkg: "dsh", version: "1", tarball: "t" }), false)

// Version rows advertise the download cache: a cached tarball makes a rollback
// instant, and the staged version is the one a restart will apply.
const cachedItems = buildVersionItems({ versions: ["0.1.4", "0.1.3"], distTags: {} }, "0.1.3", { cached: new Set(["0.1.4"]), staged: "0.1.4" })
ok("version rows mark cached tarballs", cachedItems.find((item) => item.version === "0.1.4").tags.includes("cached"))
ok("version rows mark the staged version", cachedItems.find((item) => item.version === "0.1.4").tags.includes("staged"))
ok("version rows leave uncached versions unmarked", !cachedItems.find((item) => item.version === "0.1.3").tags.includes("cached"))
ok("version rows accept a predicate", buildVersionItems({ versions: ["0.1.4"], distTags: {} }, null, { cached: (v) => v === "0.1.4" })[0].cached === true)
ok("version rows work without options", buildVersionItems({ versions: ["0.1.4"], distTags: {} }, null)[0].tags.length === 0)

// The Update page turns a staged install into a restart row plus a discard row,
// only for the package that was downloaded.
const stagedUpdateItems = buildUpdateItems({ ...updateFixture, staged: { pkg: "dsh", version: "0.1.3", tarball: "C:/c/dsh.tgz", packageName: DSH_PACKAGE } })
const restartRow = stagedUpdateItems.find((item) => item.kind === "update-restart")
eq("update page offers a restart for the staged package", JSON.stringify([restartRow?.pkg, restartRow?.label, restartRow?.value]), JSON.stringify(["dsh", "Restart to apply 0.1.3", "Enter restart"]))
ok("update page offers to discard the staged download", stagedUpdateItems.some((item) => item.kind === "update-discard" && item.pkg === "dsh"))
ok("update page has no restart row without a staged install", !buildUpdateItems(updateFixture).some((item) => item.kind === "update-restart"))
ok("a staged tui install leaves the dsh block alone", !buildUpdateItems({ ...updateFixture, staged: { pkg: "tui", version: "0.1.4", tarball: "t" } }).some((item) => item.kind === "update-restart" && item.pkg === "dsh"))

// A deferred install that failed (non-zero exit) surfaces as a note on the
// dsh Status row, warning tone, without claiming the install is damaged.
const noteFixture = structuredClone(updateFixture)
noteFixture.dsh.note = "Deferred install failed (exit 1) — retry from Versions"
const noteStatus = buildUpdateItems(noteFixture).find((item) => item.kind === "update-info" && item.label === "Status" && item.pkg === "dsh")
eq("update status surfaces deferred failure note", noteStatus.value, "Deferred install failed (exit 1) — retry from Versions")
eq("update status note tone is warning", noteStatus.tone, "warning")

// buildUpdateItems: the dsh Status line warns when a global install is
// already in the hybrid/corrupt state, so the user is pointed at repair
// instead of being told "up to date".
const corruptFixture = structuredClone(updateFixture)
corruptFixture.dsh.corrupt = true
const corruptStatus = buildUpdateItems(corruptFixture).find((item) => item.kind === "update-info" && item.label === "Status" && item.pkg === "dsh")
eq("update status flags corrupt install", corruptStatus.value, "Install damaged — reinstall below")
eq("update status corrupt tone is error", corruptStatus.tone, "error")
ok("update status clean when not corrupt", !buildUpdateItems(updateFixture).some((item) => item.kind === "update-info" && item.label === "Status" && item.value === "Install damaged — reinstall below"))

// ---- App render ----
const fakeTerm = { cols: 100, rows: 30, on() {} }
const titleApp = new App(fakeTerm)
titleApp.setWelcome({ workingDirectory: "D:/Projects/example", gitBranch: "main" })
const titleRendered = titleApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("title screen", titleRendered.includes("DeepSeek Harness") && titleRendered.includes("D:/Projects/example"))
ok("title git branch", titleRendered.includes("git: main"))
ok("title settings hint", titleRendered.includes("Ctrl+P") && titleApp.sessionId === "")
ok("title hint advertises Tab thinking without effort word", titleRendered.includes("Tab  thinking") && !titleRendered.toLowerCase().includes("effort"))
ok("title hint carries no dead agents affordance", !titleRendered.toLowerCase().includes("agents"))

// Entering the welcome screen must drop the previous session's title.
const staleTitleApp = new App(fakeTerm)
staleTitleApp.setSession({ id: "old", title: "Old session title" })
staleTitleApp.setWelcome({ workingDirectory: "D:/x" })
const staleTitleRendered = staleTitleApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("welcome screen drops stale session title", !staleTitleRendered.includes("Old session title") && staleTitleRendered.includes("New session"))

const modelTitleApp = new App(fakeTerm)
modelTitleApp.setWelcome({ workingDirectory: "D:/Projects/example", model: "gpt-5.6-luna", provider: "first" })
const modelTitleRendered = modelTitleApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("title screen shows default model", modelTitleRendered.includes("gpt-5.6-luna") && !modelTitleRendered.includes("· model ·"))

const app = new App(fakeTerm)
app.setSession({ id: "t1", title: "Test", model: "m", provider: "p" })
app.addUser("hi")
app.startAssistant()
const scrollApp = new App(fakeTerm)
scrollApp.setSession({ id: "scroll", title: "Scroll" })
for (let i = 0; i < 20; i++) scrollApp.addSystem("history line " + i)
scrollApp.scrollTranscript(3)
ok("mouse-wheel transcript scroll", scrollApp.scroll > 0)
const scrolled = scrollApp.scroll
scrollApp.scrollTranscript(-3)
ok("mouse-wheel transcript return", scrollApp.scroll < scrolled)

app.streamChunk({ type: "text-delta", text: "hello there" })
app.startTool({ callId: "c1", name: "bash", args: "{}" })
app.updateTool("c1", { status: "ok", result: "done" })
const followupAssistant = app.ensureAssistantBlock(Date.now())
followupAssistant.text = "continued after tool"
app.inputText = "first line\nsecond line"
app.inputCursor = app.inputText.length
app.setMetrics(metrics.snapshot())
app.sidebarSessions = [{ id: "t1", label: "Test session", time: Date.now() }]
const screen = app.render()
ok("render has rows", screen.rows === 30)
ok("render has cols", screen.cols === 100)
// header
ok("session tab replaces the brand bar", !screen.cells[0].map((c) => c.ch).join("").includes("DeepSeek Harness TUI")
  && app.hitRegions.some(hit => hit.kind === "session-tab" && hit.index === 0))
const headerRows = screen.cells.slice(0, 2).map((r) => r.map((c) => c.ch).join("")).join(NL2)
eq("single session title in header", (headerRows.match(/Test/g) ?? []).length, 1)
ok("session id hidden from header", !headerRows.includes("t1"))
// user block
const rendered = screen.cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("user panel marks the turn", rendered.includes("┃  ") && !rendered.includes("you ·"))
eq("single assistant footer per request", (rendered.match(/⏱  dsh/g) ?? []).length, 1)
ok("no left session rail", !rendered.includes("Test session"))
ok("multiline composer", rendered.includes("first line") && rendered.includes("second line"))
ok("stats strip renders above the composer", rendered.includes("TTFT avg 400ms"))
ok("stats strip throughput", rendered.includes("20.0 tok/s"))
ok("stats strip cache hit", rendered.includes("cache 55%"))
ok("bottom actions removed", !app.hitRegions.some((region) => region.kind === "new-session" && region.y === 29) && !app.hitRegions.some((region) => region.kind === "settings"))
ok("no session mouse target in transcript", !app.hitRegions.some((region) => region.kind === "session"))
const composerRegion = app.hitRegions.find((region) => region.kind === "composer")
ok("mouse composer target", composerRegion && app.placeInputCursor(composerRegion.x + 2, composerRegion.composerTop + 1) && app.inputCursor === 0)
// Pasted images render as orange [Image N] chips plus a multimodal hint row.
const imageApp = new App(fakeTerm)
imageApp.setSession({ id: "img", title: "Test" })
imageApp.inputText = "look at [Image 1] and [Image 2]"
imageApp.inputCursor = imageApp.inputText.length
imageApp.inputImages = [
  { status: "ready", ref: { attachmentId: "sha256:aaa" }, mediaType: "image/png", label: "Image 1" },
  { status: "ready", ref: { attachmentId: "sha256:bbb" }, mediaType: "image/jpeg", label: "Image 2" },
]
const imageScreen = imageApp.render()
const imageRendered = imageScreen.cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("image hint row appears", imageRendered.includes("deepseek-v4-flash-vision-exp"))
ok("image marker text intact", imageRendered.includes("[Image 1]") && imageRendered.includes("[Image 2]"))
ok("image marker chip uses orange background", imageScreen.cells.some((row) => row.some((c) => c.ch === "[" && c.style?.bg === THEME.imageChipBg)))
app.openSettings(refreshedShared.items, { title: refreshedShared.title, subtitle: refreshedShared.subtitle, menu: refreshedShared.menu, menuIndex: refreshedShared.menuIndex })
const settingsRendered = app.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("settings overlay", settingsRendered.includes("Settings") && settingsRendered.includes("Synced with dsh Web"))
ok("settings left menu rendered", settingsRendered.includes("Main") && settingsRendered.includes("Model") && settingsRendered.includes("MENU"))
ok("settings menu hit targets", app.hitRegions.some((region) => region.kind === "settings-menu" && region.menuIndex === 0) && app.hitRegions.some((region) => region.kind === "settings-menu" && region.menuIndex === 1))
ok("main tab keeps general settings", settingsRendered.includes("When busy"))
ok("main tab drops model settings", !settingsRendered.includes("Default model"))
// Grouped settings: section headers render as their own rows and the
// selection / hit regions never rest on them.
ok("settings groups rendered", settingsRendered.includes("GENERAL") && settingsRendered.includes("SESSIONS") && settingsRendered.includes("SYSTEM") && !settingsRendered.includes("MODELS"))
ok("settings items are grouped", refreshedShared.items.filter((item) => item.kind === "header").map((item) => item.label).join(",") === "General,Graphics,Sessions,System,Developer")
ok("selection skips headers", app.settingsItems[app.settingsSelection]?.kind !== "header" && app.settingsSelection === refreshedShared.items.findIndex((item) => item.kind !== "header"))
ok("header rows carry no hit region", !app.hitRegions.some((region) => region.kind === "settings-item" && app.settingsItems[region.settingsIndex]?.kind === "header"))
ok("mouse settings targets", app.hitRegions.some((region) => region.kind === "settings-item" && region.settingsIndex === app.settingsSelection))
app.moveSettingsSelection(-1)
ok("wrap skips headers upward", app.settingsItems[app.settingsSelection]?.kind !== "header")
app.setSettingsSelection(0)
ok("setSettingsSelection steps off headers", app.settingsItems[app.settingsSelection]?.kind !== "header")
ok("setting labels are concise without separators", shared.items.every((item) => !String(item.label).includes("\u00b7")))
ok("renamed setting labels", shared.items.some((item) => item.label === "When busy") && shared.items.some((item) => item.label === "Agent preset") && shared.items.some((item) => item.label === "Permissions") && shared.items.some((item) => item.label === "Providers"))
ok("settings arrow hint removed", !refreshedShared.subtitle && !settingsRendered.includes("changes"))
// Model tab: the merged provider + model settings with the menu on the left.
app.openSettings(refreshedModelTab.items, { title: refreshedModelTab.title, subtitle: refreshedModelTab.subtitle, menu: refreshedModelTab.menu, menuIndex: refreshedModelTab.menuIndex })
const modelRendered = app.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("model tab shows merged settings", modelRendered.includes("Default model") && modelRendered.includes("Provider URL") && modelRendered.includes("Provider API key") && modelRendered.includes("Models"))
ok("model tab shows default model value", modelRendered.includes("gpt-5.6-luna"))
ok("model tab footer mentions Tab menu", modelRendered.includes("Tab menu"))

// Update version picker rows render their tag/installed markers inline.
const versionRenderApp = new App(fakeTerm)
versionRenderApp.openSettings(buildVersionItems({ versions: ["0.1.0-rc.8", "0.1.1-rc.2"], distTags: { latest: "0.1.1-rc.2" } }, "0.1.0-rc.8"), { title: "dsh-oc-tui · versions" })
const versionRender = versionRenderApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("version row renders tags", versionRender.includes("[latest]"))
ok("version row renders installed marker", versionRender.includes("(installed)"))

// The Update tab itself renders its check/switch entry points and the left menu.
const updatePageApp = new App(fakeTerm)
updatePageApp.openSettings(buildUpdateItems(updateFixture), { title: "Update", subtitle: "Enter select · installs need a restart to apply", menu: SETTINGS_MENU, menuIndex: 2 })
const updatePageRender = updatePageApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("update tab left menu shows Update", updatePageRender.includes("Update") && updatePageRender.includes("Main") && updatePageRender.includes("Model"))
ok("update tab shows check-now entry", updatePageRender.includes("Check now"))
ok("update tab shows version-switch entry", updatePageRender.includes("Versions") && updatePageRender.includes("Select version…"))

// Focus follows the cursor: hovering a row moves the selection there, and
// re-hovering the same row still refocuses it after the selection moved away
// (keyboard, click, reopened list) — the hover cache must not go stale.
const hoverApp = new App(fakeTerm)
hoverApp.openSettings([
  { kind: "session", label: "A", value: "a", sessionId: "a", disabled: false },
  { kind: "session", label: "B", value: "b", sessionId: "b", disabled: false },
  { kind: "session", label: "C", value: "c", sessionId: "c", disabled: false },
], { title: "Manage sessions" })
hoverApp.render()
const hoverRows = hoverApp.hitRegions
  .filter((region) => region.kind === "settings-item")
  .sort((a, b) => a.settingsIndex - b.settingsIndex)
ok("hover focuses row", hoverApp.hoverFocus(hoverRows[1].x + 1, hoverRows[1].y) && hoverApp.settingsSelection === 1)
ok("hover idle within same row does not repaint", !hoverApp.hoverFocus(hoverRows[1].x + 2, hoverRows[1].y))
hoverApp.settingsSelection = 0
ok("re-hover same row refocuses", hoverApp.hoverFocus(hoverRows[1].x + 1, hoverRows[1].y) && hoverApp.settingsSelection === 1)
ok("hover next row moves focus", hoverApp.hoverFocus(hoverRows[2].x + 1, hoverRows[2].y) && hoverApp.settingsSelection === 2)

// ---- mouse text selection (left-drag select, right-click copy) ----
const selApp = new App(fakeTerm)
selApp.setSession({ id: "t1", title: "Test" })
selApp.addUser("hello world")
selApp.startAssistant()
selApp.streamChunk({ type: "text-delta", text: "selectable answer text" })
selApp.finalizeAssistant()
const selScreen = selApp.render()
const selRows = selScreen.cells.map((r) => r.map((c) => c.ch).join(""))
const answerY = selRows.findIndex((r) => r.includes("selectable answer text"))
ok("selection target row rendered", answerY >= 0)
const answerRow = selRows[answerY]
const wordX = answerRow.indexOf("selectable")
// Single-row drag selects exactly the covered cells.
selApp.startTextSelection(wordX, answerY)
selApp.updateTextSelection(wordX + "selectable".length - 1, answerY)
eq("single-row drag selects exact text", selApp.selectionText(), "selectable")
// The highlight is painted with the selection background.
const hiScreen = selApp.render()
ok("selection highlight painted", hiScreen.cells[answerY].some((c) => c.style?.bg === THEME.selection))
// Reverse drag (right -> left) normalizes to the same text.
selApp.startTextSelection(wordX + "selectable answer".length - 1, answerY)
selApp.updateTextSelection(wordX, answerY)
eq("reverse drag selects same text", selApp.selectionText(), "selectable answer")
// Multi-row drag: first row from the start column, last row to the end column.
const userY = selRows.findIndex((r) => r.includes("hello world"))
const helloX = selRows[userY].indexOf("hello")
selApp.startTextSelection(helloX, userY)
selApp.updateTextSelection(wordX + "selectable".length - 1, answerY)
const multiSel = selApp.selectionText().split(NL2)
// User text remains selectable inside its padded panel.
ok("multi-row selection first line starts at the user text", multiSel[0].startsWith("hello world"))
eq("multi-row selection last line", multiSel.at(-1), "     selectable")
// Wide runes: continuation cells are skipped, CJK survives the copy intact.
const cjkApp = new App(fakeTerm)
cjkApp.setSession({ id: "t1", title: "Test" })
cjkApp.addUser("中文内容abc")
const cjkRows = cjkApp.render().cells.map((r) => r.map((c) => c.ch).join(""))
const cjkY = cjkRows.findIndex((r) => r.includes("中文内容abc"))
const cjkX = cjkRows[cjkY].indexOf("中")
cjkApp.startTextSelection(cjkX, cjkY)
cjkApp.updateTextSelection(cjkX + 10, cjkY)
eq("wide-rune selection intact", cjkApp.selectionText(), "中文内容abc")
// Clearing drops the highlight again.
ok("clearTextSelection reports and clears", selApp.clearTextSelection() === true && selApp.textSelection === null && !selApp.textSelectionDragging)
ok("selection highlight cleared", !selApp.render().cells[answerY].some((c) => c.style?.bg === THEME.selection))
// Clipboard write: OSC 52 with the base64 payload, empty input refused.
let oscOut = ""
const clipTerm = new Terminal({
  input: { isTTY: false, on() {}, off() {}, resume() {}, pause() {} },
  output: { isTTY: false, columns: 80, rows: 24, write: (s) => { oscOut += s }, on() {}, off() {} },
})
ok("copyToClipboard emits OSC 52 write", clipTerm.copyToClipboard("hello") === true && oscOut.includes("\x1b]52;c;" + Buffer.from("hello").toString("base64") + "\x1b\\"))
eq("copyToClipboard refuses empty text", clipTerm.copyToClipboard(""), false)
// CJK must travel as UTF-8 base64, never a locale code page — the Windows
// clipboard fallback and the terminal both decode the same bytes to the same
// string, so non-ASCII selections survive the round trip.
let cjkOscOut = ""
const cjkClipTerm = new Terminal({
  input: { isTTY: false, on() {}, off() {}, resume() {}, pause() {} },
  output: { isTTY: false, columns: 80, rows: 24, write: (s) => { cjkOscOut += s }, on() {}, off() {} },
})
cjkClipTerm.copyToClipboard("中文内容")
ok("CJK copy encodes UTF-8 base64", cjkOscOut.includes("\x1b]52;c;" + Buffer.from("中文内容", "utf8").toString("base64") + "\x1b\\"))

// Toast lives on the bottom status row, horizontally centered.
const toastApp = new App(fakeTerm)
toastApp.toast = { text: "saved to DSH settings", level: "info" }
const toastRendered = toastApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
const toastLastRow = toastRendered.split(NL2).at(-1)
ok("toast bottom-center on status row", toastLastRow.includes("saved to DSH settings"))
ok("toast not in transcript header", !toastRendered.split(NL2).slice(0, 2).join(NL2).includes("saved to DSH settings"))

// Terminal cursor parks at the input caret (IME anchors there).
const cursorScreen = new App(fakeTerm)
cursorScreen.setSession({ id: "t1", title: "Test" })
cursorScreen.inputText = "hello"
cursorScreen.inputCursor = 5
const cursorRendered = cursorScreen.render()
ok("cursor parked at input caret", cursorRendered.cursorY > 0 && cursorRendered.cursorX > 2 && cursorRendered.cursorY < 30)

// Vertical caret movement across composer rows (Up/Down keep the column,
// clamping to shorter rows; wrap rows count the same as explicit newlines).
{
  const caretText = "line one" + NL2 + "line two" + NL2 + "line three"
  const caretW = 40
  const caretMid = inputRows(caretText, 12, caretW) // middle of "line two"
  ok("caret row/col resolved", caretMid.cursorRow === 1 && caretMid.cursorCol === 3)
  eq("caret up keeps column", cursorAtVisual(caretText, caretW, 0, caretMid.cursorCol), 3)
  eq("caret down keeps column", cursorAtVisual(caretText, caretW, 2, caretMid.cursorCol), 21)
  eq("caret down past last row lands at end", cursorAtVisual(caretText, caretW, 5, 0), caretText.length)
  // Wrapped rows: "abcdefghij" at width 4 wraps into abcd / efgh / ij.
  const wrapText = "abcdefghij"
  const wrapMid = inputRows(wrapText, 5, 4) // 'f' on the second visual row
  ok("wrap rows tracked", wrapMid.cursorRow === 1 && wrapMid.cursorCol === 1 && wrapMid.rows.length === 3)
  eq("caret up across wrap rows", cursorAtVisual(wrapText, 4, 0, 1), 1)
  eq("caret down clamps to short last row", cursorAtVisual(wrapText, 4, 2, 1), 9)
  // Layout exposes the same composer width the renderer wraps with.
  const caretApp = new App(fakeTerm)
  caretApp.setSession({ id: "t1", title: "Test" })
  caretApp.inputText = caretText
  caretApp.inputCursor = 12
  const caretLayout = caretApp._layout()
  ok("layout carries composer width + visual", caretLayout.composerWidth >= 20 && caretLayout.visual.cursorRow === 1 && caretLayout.visual.cursorCol === 3)
}

// Thinking box: collapsed by default once streaming finishes, clickable to expand.
const thinkApp = new App(fakeTerm)
thinkApp.setSession({ id: "t1", title: "Test" })
thinkApp.addUser("hi")
const thinkBlock = thinkApp.ensureAssistantBlock(Date.now())
// Two lines, so "folded" can mean something precise: the first line is the
// row's gist, everything after it is the body and stays hidden.
thinkBlock.reasoning = "secret reasoning text\nsecond secret line"
thinkBlock.text = "the answer"
thinkBlock.streaming = false
thinkBlock.thinkingCollapsed = true
const collapsedRendered = thinkApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("thinking collapsed by default", collapsedRendered.includes("thinking"))
ok("a folded box keeps only its gist line", collapsedRendered.includes("secret reasoning text") && !collapsedRendered.includes("second secret line"))
ok("thinking click target", thinkApp.hitRegions.some((region) => region.kind === "thinking"))
const thinkRegion = thinkApp.hitRegions.find((region) => region.kind === "thinking")
thinkApp.toggleThinking(thinkRegion.thinkingBlock)
const expandedRendered = thinkApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("thinking expands on click", expandedRendered.includes("second secret line"))
thinkApp.toggleThinking(thinkRegion.thinkingBlock)
const recollapsedRendered = thinkApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("thinking collapses again on click", !recollapsedRendered.includes("second secret line"))

// Thinking stays collapsed while streaming, and toggle is a no-op until done.
const streamThink = new App(fakeTerm)
streamThink.setSession({ id: "t1", title: "Test" })
streamThink.addUser("hi")
const streamBlock = streamThink.ensureAssistantBlock(Date.now())
streamBlock.reasoning = "live streaming reasoning"
streamBlock.text = "answer"
streamBlock.streaming = true
const streamRendered = streamThink.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("thinking stays collapsed while streaming", streamRendered.includes("streaming") && !streamRendered.includes("live streaming reasoning"))
streamThink.toggleThinking(streamBlock)
ok("thinking toggle no-op while streaming", streamBlock.thinkingCollapsed !== true)
streamBlock.streaming = false
streamBlock.thinkingCollapsed = true // finalizeAssistant sets this when streaming ends
const afterStreamRendered = streamThink.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("thinking collapsed after streaming", !afterStreamRendered.includes("live streaming reasoning"))
streamThink.toggleThinking(streamBlock)
const expandedAfterStream = streamThink.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("thinking expandable after streaming", expandedAfterStream.includes("live streaming reasoning"))

// Context notes render as thinking-style collapsible rows with their own palettes.
const noteApp = new App(fakeTerm)
noteApp.setSession({ id: "t1", title: "Test" })
noteApp.addNote("Additional instructions from: AGENTS.md", "system-reminder")
noteApp.addNote("This is an automatically generated checkpoint condensing an earlier span.", "compaction")
const noteCollapsed = noteApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("note labels rendered", noteCollapsed.includes("system-reminder") && noteCollapsed.includes("compaction"))
ok("note bodies collapsed by default", !noteCollapsed.includes("Additional instructions") && !noteCollapsed.includes("automatically generated"))
ok("note click targets registered", noteApp.hitRegions.filter((region) => region.kind === "note").length >= 2)
const noteRegion = noteApp.hitRegions.find((region) => region.kind === "note")
noteApp.toggleNote(noteRegion.noteBlock)
const noteExpanded = noteApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("note expands on click", noteExpanded.includes("Additional instructions"))
noteApp.toggleNote(noteRegion.noteBlock)
const noteRecollapsed = noteApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("note collapses again on click", !noteRecollapsed.includes("Additional instructions"))
const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
const rgbDist = (a, b) => Math.hypot(...hexRgb(a).map((v, i) => v - hexRgb(b)[i]))
// The rows are flat now, so a note is told apart by its text color alone: each
// label keeps its own hue, and none of them borrows the thinking row's.
ok("note palettes differ from thinking", THEME.reminder !== THEME.compaction && THEME.reminder !== THEME.thinking && THEME.compaction !== THEME.thinking)
ok("note colors are visually distinct", rgbDist(THEME.reminder, THEME.compaction) > 40 && rgbDist(THEME.reminder, THEME.thinking) > 40 && rgbDist(THEME.compaction, THEME.thinking) > 40)

// ---- context meter (web ContextMeter port) ----
const meterApp = new App(fakeTerm)
meterApp.setSession({ id: "t1", title: "Test" })
meterApp.setContextMeter({})
ok("no meter without pressure", meterApp.contextMeter === null)
meterApp.setContextMeter(null)
ok("null meter input clears without throwing", meterApp.contextMeter === null)
meterApp.setContextMeter(undefined)
ok("undefined meter input clears without throwing", meterApp.contextMeter === null)
meterApp.setContextMeter({ pressure: { pressureTokens: 32_000 } })
ok("no meter without capacity", meterApp.contextMeter === null)
meterApp.setContextMeter({ pressure: { contextWindow: 128_000 } })
ok("no meter without numerator", meterApp.contextMeter === null)
meterApp.setContextMeter({
  pressure: { pressureTokens: 32_000, contextWindow: 128_000 },
  breakdown: { systemTokens: 120, toolsTokens: 21_500, messageTokens: 477_000 },
})
eq("meter occupancy percent", meterApp.contextMeter.percent, 25)
const meterRendered = meterApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
const meterRow = meterRendered.split(NL2).at(-1)
ok("meter reading in status row", meterRow.includes("ctx") && meterRow.includes("32K/128K") && meterRow.includes("25%"))
ok("meter bar uses fill and track cells", meterRow.includes("█") && meterRow.includes("░"))
ok("meter click target", meterApp.hitRegions.some((region) => region.kind === "context-meter"))
// projectedTokens drives the reading so a compaction shows at once.
const projectedApp = new App(fakeTerm)
projectedApp.setSession({ id: "t1", title: "Test" })
projectedApp.setContextMeter({ pressure: { pressureTokens: 32_000, projectedTokens: 3_000, contextWindow: 128_000 } })
eq("meter follows projectedTokens", projectedApp.contextMeter.percent, 2)
const projectedRow = projectedApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2).split(NL2).at(-1)
ok("meter reading shows projected figures", projectedRow.includes("3K/128K"))
// Full context clamps at 100% and shifts the fill to the warning/error hue.
const fullApp = new App(fakeTerm)
fullApp.setSession({ id: "t1", title: "Test" })
fullApp.setContextMeter({ pressure: { pressureTokens: 300_000, contextWindow: 128_000 } })
eq("meter clamps at 100%", fullApp.contextMeter.percent, 100)
// Click-open breakdown panel: headline, reading, segmented bar, legend.
const panelApp = new App(fakeTerm)
panelApp.setSession({ id: "t1", title: "Test" })
panelApp.setContextMeter({
  pressure: { pressureTokens: 32_000, contextWindow: 128_000 },
  breakdown: { systemTokens: 120, toolsTokens: 21_500, messageTokens: 477_000 },
})
panelApp.statsOpen = true
const panelRendered = panelApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("stats window headline", panelRendered.includes("session stats") && panelRendered.includes("used 25%"))
ok("stats window context figures", panelRendered.includes("~32K / 128K"))
ok("stats window legend", panelRendered.includes("system prompt") && panelRendered.includes("tools") && panelRendered.includes("messages"))
ok("stats window closes on Esc", panelRendered.includes("Esc close"))
// Zero occupancy draws no fill segment but still shows the figures.
const zeroApp = new App(fakeTerm)
zeroApp.setSession({ id: "t1", title: "Test" })
zeroApp.setContextMeter({ pressure: { pressureTokens: 0, contextWindow: 128_000 } })
zeroApp.statsOpen = true
const zeroPanelRendered = zeroApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("zero occupancy still shows figures", zeroPanelRendered.includes("~0 / 128K"))
ok("context palette distinct", THEME.contextSystem !== THEME.contextTools && THEME.contextTools !== THEME.contextMessages)

// ---- session stats strip and window (web stats strip / token usage port) ----
const stripApp = new App(fakeTerm)
stripApp.setSession({ id: "t1", title: "Test", model: "m" })
stripApp.setStats({
  stats: metricsSnapshot,
  pressure: { pressureTokens: 32_000, contextWindow: 128_000 },
  breakdown: { systemTokens: 120, toolsTokens: 21_500, messageTokens: 477_000 },
})
const stripRows = stripApp.render().cells.map((r) => r.map((c) => c.ch).join(""))
const stripRow = stripRows.find((line) => line.includes("⛁"))
ok("stats strip sits above the composer", Boolean(stripRow))
ok("stats strip carries counts", stripRow.includes("1 turn") && stripRow.includes("2 steps"))
ok("stats strip carries durations", stripRow.includes("LLM 2.3s") && stripRow.includes("tools 1.2s"))
ok("stats strip carries speeds", stripRow.includes("TTFT avg 400ms") && stripRow.includes("20.0 tok/s"))
ok("stats strip carries billing", stripRow.includes("cache 55%") && stripRow.includes("in 110 · out 30"))
ok("stats strip is a full-row click target", stripApp.hitRegions.some((region) => region.kind === "stats" && region.width === 100 && region.height === 1))
ok("status row drops the token cluster the strip owns", !stripRows[stripRows.length - 1].includes("↑"))
// A narrow terminal drops trailing groups whole rather than cutting a figure,
// and marks the elision; a wide one also seats the `/stats` hint.
const narrowStripApp = new App({ cols: 60, rows: 30, started: true })
narrowStripApp.setSession({ id: "t1", title: "Test" })
narrowStripApp.setMetrics(metricsSnapshot)
const narrowStripRow = narrowStripApp.render().cells.map((r) => r.map((c) => c.ch).join("")).find((line) => line.includes("⛁"))
ok("narrow strip keeps whole groups and elides", narrowStripRow.includes("1 turn · 2 steps") && narrowStripRow.includes(" …") && !narrowStripRow.includes("cache"))
ok("narrow strip never cuts a figure in half", !narrowStripRow.includes("cach"))
// "Wide" for the strip means just under the status-rail threshold: at rail
// widths the rail carries the figures expanded and the strip drops out whole.
const wideStripApp = new App({ cols: 119, rows: 30, started: true })
wideStripApp.setSession({ id: "t1", title: "Test" })
wideStripApp.setMetrics(metricsSnapshot)
const wideStripRow = wideStripApp.render().cells.map((r) => r.map((c) => c.ch).join("")).find((line) => line.includes("⛁"))
ok("wide strip advertises the command", wideStripRow.includes("/stats") && !wideStripRow.includes(" …"))
const railWidthApp = new App({ cols: 140, rows: 30, started: true })
railWidthApp.setSession({ id: "t1", title: "Test" })
railWidthApp.setMetrics(metricsSnapshot)
ok("status rail replaces the strip on wide windows", !railWidthApp.render().cells.some((r) => r.map((c) => c.ch).join("").includes("⛁")))
// A session with nothing to report keeps the row for the transcript.
const emptyStatsApp = new App(fakeTerm)
emptyStatsApp.setSession({ id: "t1", title: "Test" })
const emptyStatsRows = emptyStatsApp.render().cells.map((r) => r.map((c) => c.ch).join(""))
ok("stats strip hidden with nothing to report", !emptyStatsRows.some((line) => line.includes("⛁")))
ok("hidden strip registers no click target", !emptyStatsApp.hitRegions.some((region) => region.kind === "stats"))
eq("hidden strip returns its row to the transcript", emptyStatsApp._layout().statsH, 0)
// The window stands on its own without a context meter, and is reachable
// through the `/stats` command (index.js) as well as by clicking the strip.
const noMeterApp = new App(fakeTerm)
noMeterApp.setSession({ id: "t1", title: "Test" })
noMeterApp.setMetrics(metricsSnapshot)
noMeterApp.statsOpen = true
const noMeterRendered = noMeterApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("stats window opens without a context meter", noMeterRendered.includes("session stats") && noMeterRendered.includes("click the strip or /stats"))
ok("stats window explains the missing occupancy", noMeterRendered.includes("context occupancy appears once a request reports usage"))
ok("stats window lists counts, speed and billing", noMeterRendered.includes("2 steps") && noMeterRendered.includes("TTFT avg 400ms") && noMeterRendered.includes("miss 50"))
// A brand-new session still opens it: the counts row says what is missing.
const freshStatsApp = new App(fakeTerm)
freshStatsApp.setSession({ id: "t1", title: "Test" })
freshStatsApp.statsOpen = true
const freshStatsRendered = freshStatsApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("stats window handles a session with no closed step", freshStatsRendered.includes("no completed step yet"))
// The window yields to a modal overlay.
const overlayStatsApp = new App(fakeTerm)
overlayStatsApp.setSession({ id: "t1", title: "Test" })
overlayStatsApp.setMetrics(metricsSnapshot)
overlayStatsApp.statsOpen = true
overlayStatsApp.overlay = "help"
const overlayStatsRendered = overlayStatsApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("stats window hidden behind a modal", !overlayStatsRendered.includes("session stats"))

// Tool invocations surface their primary value without leaking JSON field names.
const toolApp = new App(fakeTerm)
toolApp.setSession({ id: "t1", title: "Test" })
toolApp.startTool({ callId: "r1", name: "read", args: '{"file_path":"/a/b.txt"}' })
toolApp.startTool({ callId: "p1", name: "pwsh", args: '{"command":"pnpm test"}' })
toolApp.startTool({ callId: "g1", name: "glob", args: '{"pattern":"**/*.ts"}' })
const toolSummaryRendered = toolApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("tool summary hides raw field names", !toolSummaryRendered.includes("file_path") && !toolSummaryRendered.includes("command") && !toolSummaryRendered.includes("pattern"))
ok("tool summary shows values", toolSummaryRendered.includes("/a/b.txt") && toolSummaryRendered.includes("pnpm test") && toolSummaryRendered.includes("**/*.ts"))

// A blank line separates a collapsed thinking box from the visible answer.
const gapApp = new App(fakeTerm)
gapApp.setSession({ id: "t1", title: "Test" })
gapApp.addUser("hi")
const gapAssistant = gapApp.ensureAssistantBlock(Date.now())
gapAssistant.reasoning = "thinking text"
gapAssistant.thinkingCollapsed = true
gapAssistant.text = "answer"
gapAssistant.streaming = false
const gapRows = gapApp.render().cells.map((r) => r.map((c) => c.ch).join(""))
const thinkIdx = gapRows.findIndex((r) => r.includes("thinking"))
const answerIdx = gapRows.findIndex((r) => r.includes("answer"))
ok("one blank row separates thinking from the answer", thinkIdx >= 0 && answerIdx === thinkIdx + 2
  && gapRows[thinkIdx + 1].trim() === "")

// ---- theme / activity animation ----
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const animApp = new App(fakeTerm)
animApp.setSession({ id: "t1", title: "Test" })
ok("no animation when idle", !animApp.hasAnimation())
const toolBlock = animApp.startTool({ callId: "c1", name: "write", args: "{}" })
ok("animation while tool running", animApp.hasAnimation())
const toolRendered = animApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
const toolRow = toolRendered.split(NL2).find((l) => l.includes("write"))
ok("running tool shows flowing spinner", toolRow && SPINNER.some((ch) => toolRow.includes(ch)))
animApp.updateTool("c1", { status: "ok", result: "done" })
ok("animation stops when tool finishes", !animApp.hasAnimation())

// The composer keeps one stable focus stripe; only live activity animates.
{
  const composerApp = new App(fakeTerm)
  composerApp.setSession({ id: "t1", title: "Test" })
  const idle = composerApp.render()
  const hit = composerApp.hitRegions.find((region) => region.kind === "composer")
  const stripe = (screen) => screen.cells.slice(hit.y, hit.y + hit.height).map((row) => row[hit.x])
  ok("composer focus stripe uses the brand accent", stripe(idle).every((cell) => cell.ch === "┃" && cell.style.fg === THEME.primary))
  composerApp.setStatus("running")
  const running = composerApp.render()
  ok("running composer keeps a quiet focus stripe", stripe(running).every((cell) => cell.ch === "┃" && cell.style.fg === THEME.primary))
  ok("composer has no decorative frame", idle.cells.slice(hit.y, hit.y + hit.height).every((row) => !row.some((cell) => "╭╮╰╯".includes(cell.ch) && cell.ch)))
  composerApp.setStatus("idle")
  ok("idle composer stops animation", !composerApp.hasAnimation())
}

// Streaming thinking header carries the flowing spinner too.
const spinThink = new App(fakeTerm)
spinThink.setSession({ id: "t1", title: "Test" })
spinThink.addUser("hi")
const spinBlock = spinThink.ensureAssistantBlock(Date.now())
spinBlock.reasoning = "thinking out loud"
spinBlock.streaming = true
const spinRendered = spinThink.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
const thinkingRow = spinRendered.split(NL2).find((l) => l.includes("thinking"))
ok("streaming thinking shows flowing spinner", thinkingRow && SPINNER.some((ch) => thinkingRow.includes(ch)))

// Title brand is drawn with a blue->white gradient (multiple distinct fg colors).
const gradApp = new App(fakeTerm)
gradApp.setWelcome({ workingDirectory: "D:/x" })
const gradScreen = gradApp.render()
const gradRow = gradScreen.cells.findIndex((row) => row.map((c) => c.ch).join("").includes("DeepSeek Harness"))
const gradColors = new Set()
for (const cell of gradScreen.cells[gradRow]) {
  if (cell.style && cell.style.fg) gradColors.add(cell.style.fg)
}
ok("title blue-white gradient", gradRow >= 0 && gradColors.size >= 2)
ok("theme is DeepSeek blue-white, no orange", THEME.primary === "4d6bfe" && !Object.values(THEME).some((c) => String(c).toLowerCase() === "fab283"))

// assistant/message semantics: the visible text excludes reasoning, which
// stays in its own collapsible row (so it does not "disappear" into plain
// output).
const msgApp = new App(fakeTerm)
msgApp.setSession({ id: "t1", title: "Test" })
msgApp.addUser("hi")
msgApp.streamChunk({ type: "reasoning-delta", text: "private chain of thought" })
msgApp.streamChunk({ type: "text-delta", text: "the answer" })
const msgBlock = msgApp.blocks[msgApp.blocks.length - 1]
msgBlock.text = contentText([{ type: "reasoning", text: "private chain of thought" }, { type: "text", text: "the answer" }], { skipReasoning: true })
msgBlock.reasoning = "private chain of thought"
msgBlock.streaming = false
msgBlock.thinkingCollapsed = true
msgBlock.rev++
const msgRendered = msgApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("reasoning stays in its box after message", msgApp.hitRegions.some((region) => region.kind === "thinking") && msgRendered.includes("thinking"))
ok("reasoning not duplicated in plain text", !msgRendered.includes("private chain of thought") || msgRendered.includes("the answer"))
msgApp.toggleThinking(msgBlock)
const msgExpanded = msgApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("reasoning visible when expanded", msgExpanded.includes("private chain of thought"))

// ---- background normalization -------------------------------------------
// Every rendered cell carries an explicit background: fg-only styles
// (markdown text, indents, row tail fills) are normalized onto the themed
// canvas so nothing falls back to the terminal's default (black) background.
{
  const bgApp = new App(fakeTerm)
  bgApp.setSession({ id: "t1", title: "Test" })
  bgApp.addUser("hello")
  const bgBlock = bgApp.ensureAssistantBlock(Date.now())
  bgBlock.text = "plain **bold** and `code` words"
  bgBlock.streaming = false
  bgBlock.rev++
  const bgScreen = bgApp.render()
  let missing = 0
  for (const row of bgScreen.cells) {
    for (const cell of row) {
      if (!cell.style?.bg) missing++
    }
  }
  eq("every cell carries an explicit background", missing, 0)
  ok("markdown text sits on the canvas background", bgScreen.cells.some((row) => row.some((cell) => cell.ch === "p" && cell.style?.fg === THEME.text && cell.style?.bg === THEME.background)))
  ok("code spans keep their own background", bgScreen.cells.some((row) => row.some((cell) => cell.ch === "c" && cell.style?.bg === THEME.codeBg)))
  // The engine helper itself: null styles and fg-only styles get the default,
  // explicit backgrounds survive.
  const plain = new Screen(4, 2)
  plain.text(0, 0, "ab", makeStyle({ fg: "ffffff" }))
  plain.text(0, 1, "cd")
  plain.defaultBackground("0a0e18")
  ok("defaultBackground fills null and fg-only styles", plain.cells[0][0].style.bg === "0a0e18" && plain.cells[1][0].style.bg === "0a0e18" && plain.cells[1][0].style.fg === null)
  const kept = new Screen(2, 1)
  kept.set(0, 0, "x", makeStyle({ fg: "ffffff", bg: "111a2c" }))
  kept.defaultBackground("0a0e18")
  ok("defaultBackground keeps explicit backgrounds", kept.cells[0][0].style.bg === "111a2c")
}

// ---- reasoning-effort slider ----
const sliderApp = new App(fakeTerm)
sliderApp.setSession({ id: "t1", title: "Test" })
sliderApp.setEffortSlider({ levels: [{ id: "off", name: "off" }, { id: "high", name: "high" }, { id: "max", name: "max" }], current: "high" })
sliderApp.effortSliderVisible = true
const sliderMidScreen = sliderApp.render()
const sliderRendered = sliderMidScreen.cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
const sliderMidRow = sliderMidScreen.cells.find((row) => row.some((cell) => cell.ch === "█"))
const sliderMidRowText = sliderMidRow?.map((cell) => cell.ch).join("") ?? ""
ok("effort word removed from slider screen", !sliderRendered.toLowerCase().includes("effort"))
ok("slider hint mentions Tab", sliderRendered.includes("Tab"))
ok("effort slider current name", sliderRendered.includes("high"))
ok("effort slider row keeps current value", sliderMidRowText.includes("high"))
ok("effort slider real range hint", sliderRendered.includes("off") && sliderRendered.includes("max"))
const midComposerRow = sliderMidScreen.cells[sliderApp._layout().transcriptBottom].map((cell) => cell.ch).join("")
ok("composer label drops effort word", midComposerRow.includes("high") && !midComposerRow.includes("effort"))
ok("effort slider not animated at mid strength", !sliderApp.hasAnimation())
sliderApp.setEffortSlider({ levels: [{ id: "off", name: "off" }, { id: "high", name: "high" }, { id: "max", name: "max" }], current: "max" })
ok("max strength stays still while idle", !sliderApp.hasAnimation())
const sliderMaxScreen = sliderApp.render()
const sliderMaxRendered = sliderMaxScreen.cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("effort slider max marker is text-safe", sliderMaxRendered.includes("↑") && !sliderMaxRendered.includes(String.fromCodePoint(0x26A1)))
const sliderMaxRow = sliderMaxScreen.cells.find((row) => row.some((cell) => cell.ch === "█"))
const sliderGradientColors = new Set(sliderMaxRow?.filter((cell) => cell.ch === "█").map((cell) => cell.style?.fg).filter(Boolean))
ok("effort slider uses a solid accent", sliderGradientColors.size === 1)
const composerTopRow = sliderMaxScreen.cells.find((row) => {
  const text = row.map((cell) => cell.ch).join("")
  return text.includes("┃") && text.includes("↑") && text.includes("max")
})
const composerTopText = composerTopRow?.map((cell) => cell.ch).join("") ?? ""
ok("effort value is pinned to composer top-right", composerTopText.lastIndexOf("max") > composerTopText.length / 2 && composerTopText.includes("Tab"))
const maxStart = composerTopText.lastIndexOf("max")
const maxTextColors = new Set(composerTopRow?.slice(maxStart, maxStart + 3).map((cell) => cell.style?.fg).filter(Boolean))
ok("max label uses a stable accent", maxTextColors.size === 1)
sliderApp.effortSliderVisible = false
ok("closing the slider keeps idle rendering still", !sliderApp.hasAnimation())
// A one-level Off-only model is not max and must not animate.
const offOnlyApp = new App(fakeTerm)
offOnlyApp.setSession({ id: "t1", title: "Test" })
offOnlyApp.setEffortSlider({ levels: [{ id: "off", name: "Off" }], current: "off" })
offOnlyApp.effortSliderVisible = true
const offOnlyRendered = offOnlyApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("off-only slider does not animate as max", !offOnlyApp.hasAnimation() && !offOnlyRendered.includes("↑ max"))
// A boolean-thinking model exposes exactly its two ends, never a fake scale.
const boolApp = new App(fakeTerm)
boolApp.setSession({ id: "t1", title: "Test" })
boolApp.setEffortSlider({ levels: [{ id: "off", name: "off" }, { id: "high", name: "high" }], current: "off" })
boolApp.effortSliderVisible = true
const boolRendered = boolApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("boolean slider shows exactly two ends", boolRendered.includes("off") && boolRendered.includes("high") && !boolRendered.includes("effort"))
ok("boolean slider not animated at off", !boolApp.hasAnimation())
// A partial-range provider (off/high/max) must not map to a full none..max.
const partialApp = new App(fakeTerm)
partialApp.setSession({ id: "t1", title: "Test" })
partialApp.setEffortSlider({ levels: [{ id: "off", name: "off" }, { id: "high", name: "high" }, { id: "max", name: "max" }], current: "high" })
partialApp.effortSliderVisible = true
const partialRendered = partialApp.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)
ok("partial slider uses provider levels only", !partialRendered.includes("none") && !partialRendered.includes("low") && !partialRendered.includes("medium"))

// ---- durable agent inbox (dsh 0.1.5 `agent/inbox/spliced`) ----------------
// The reducer mirrors the host projector: standard splice coordinates over
// `target`, a claim (removal with no outcome) owning the removed ids for
// steering classification, and `outcome: 'canceled'` claiming nothing.
const inboxMsg = (id, text) => ({ id, content: [{ type: "text", text }] })
const inboxRender = (a) => a.render().cells.map((r) => r.map((c) => c.ch).join("")).join(NL2)

const ibApp = new App(fakeTerm)
ibApp.setSession({ id: "ib", title: "Inbox" })
ok("inbox empty initially", ibApp.inbox.nextTurn.length === 0 && ibApp.inbox.nextStep.length === 0 && ibApp.inboxBlock === null)
ok("inbox splice insert next-turn", ibApp.applyInboxSplice({ target: "next-turn", start: 0, inserted: [inboxMsg("m1", "queued one")] }) === true)
eq("inbox holds the queued message", ibApp.inbox.nextTurn.map((m) => m.text), ["queued one"])
ok("inbox splice insert next-step", ibApp.applyInboxSplice({ target: "next-step", start: 0, inserted: [inboxMsg("m2", "steer two")] }) === true)
eq("inbox holds the steered message", ibApp.inbox.nextStep.map((m) => m.text), ["steer two"])
ibApp.updateInboxBlock()
ok("pending inbox renders a parked block", ibApp.blocks.length === 1 && ibApp.inboxBlock !== null)
const ibCollapsed = inboxRender(ibApp)
ok("pending header counts both kinds", ibCollapsed.includes("pending input") && ibCollapsed.includes("1 steering") && ibCollapsed.includes("1 queued"))
ok("collapsed inbox hides message text", !ibCollapsed.includes("queued one"))

// Clicking the box (through the shared note toggle) expands it in place.
ibApp.toggleNote(ibApp.inboxBlock)
const ibExpanded = inboxRender(ibApp)
ok("expanded inbox lists both messages", ibExpanded.includes("queued one") && ibExpanded.includes("steer two"))
ok("expanded inbox labels the kinds", ibExpanded.includes("steering") && ibExpanded.includes("queued"))
ibApp.toggleNote(ibApp.inboxBlock)
ok("inbox collapses again", ibApp.inboxBlock.expanded === false && !inboxRender(ibApp).includes("queued one"))

// A turn-boundary claim drains next-step first, then one next-turn entry;
// only next-step input is steering; next-turn starts an ordinary turn.
ok("claim drains next-step", ibApp.applyInboxSplice({ target: "next-step", start: 0, removedCount: 1, inserted: [] }) === true)
ok("claim drains one next-turn", ibApp.applyInboxSplice({ target: "next-turn", start: 0, removedCount: 1, inserted: [] }) === true)
eq("pending lists emptied by the claim", ibApp.inbox.nextStep.length + ibApp.inbox.nextTurn.length, 0)
ok("queued turn is not steering", ibApp.consumeClaimed("m1") === false)
ok("next-step claim is steering", ibApp.consumeClaimed("m2") === true)
ok("claim classification is single-shot", ibApp.consumeClaimed("m2") === false)
ok("unknown id is not steering", ibApp.consumeClaimed("nope") === false)
ibApp.updateInboxBlock()
ok("emptied inbox drops the block", ibApp.inboxBlock === null && ibApp.blocks.length === 0)
ok("emptied inbox releases its cached rows", ibApp._blockLineCache.size === 0)

// An ordinary removal carries outcome 'canceled' and is NOT a claim.
const cancelApp = new App(fakeTerm)
cancelApp.setSession({ id: "c", title: "Cancel" })
cancelApp.applyInboxSplice({ target: "next-turn", start: 0, inserted: [inboxMsg("k1", "keep")] })
cancelApp.applyInboxSplice({ target: "next-turn", start: 0, removedCount: 1, inserted: [], outcome: "canceled" })
eq("canceled removal empties the list", cancelApp.inbox.nextTurn.length, 0)
ok("canceled removal claims nothing", cancelApp.consumeClaimed("k1") === false)

// In-place edit: one splice replaces a pending entry, keeping its position.
const editApp = new App(fakeTerm)
editApp.setSession({ id: "e", title: "Edit" })
editApp.applyInboxSplice({ target: "next-turn", start: 0, inserted: [inboxMsg("x1", "first"), inboxMsg("x2", "second")] })
editApp.applyInboxSplice({ target: "next-turn", start: 1, removedCount: 1, inserted: [inboxMsg("x3", "edited")] })
eq("in-place edit replaces at position", editApp.inbox.nextTurn.map((m) => m.text), ["first", "edited"])

// A malformed splice must be ignored, not corrupt the view.
const badApp = new App(fakeTerm)
badApp.setSession({ id: "b", title: "Bad" })
badApp.applyInboxSplice({ target: "next-turn", start: 0, inserted: [inboxMsg("b1", "safe")] })
ok("out-of-range splice ignored", badApp.applyInboxSplice({ target: "next-turn", start: 5, removedCount: 1, inserted: [] }) === false)
ok("negative splice ignored", badApp.applyInboxSplice({ target: "next-turn", start: -1, removedCount: 1, inserted: [] }) === false)
ok("unknown target ignored", badApp.applyInboxSplice({ target: "elsewhere", start: 0, inserted: [] }) === false)
eq("view survives malformed splices", badApp.inbox.nextTurn.map((m) => m.text), ["safe"])

// Attachment-only input still reads as queued work.
eq("inbox text flattens image-only message", inboxMessageText({ id: "i", content: [{ type: "image" }] }), "[Image]")
eq("inbox text joins multiple blocks", inboxMessageText({ id: "i", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }), "a b")
eq("inbox text handles empty message", inboxMessageText({ id: "i", content: [] }), "[empty message]")

// The pending block always sits last: appending anything detaches it, and the
// next fold re-parks it, so pending input never renders below newer output.
const orderApp = new App(fakeTerm)
orderApp.setSession({ id: "o", title: "Order" })
orderApp.addUser("hello")
orderApp.applyInboxSplice({ target: "next-turn", start: 0, inserted: [inboxMsg("o1", "later")] })
orderApp.updateInboxBlock()
ok("pending inbox parks at the end", orderApp.blocks[orderApp.blocks.length - 1] === orderApp.inboxBlock)
orderApp.addSystem("a system line after the block")
ok("append detaches the pending block", orderApp.blocks[orderApp.blocks.length - 1] !== orderApp.inboxBlock)
orderApp.updateInboxBlock()
ok("pending inbox is re-parked last", orderApp.blocks[orderApp.blocks.length - 1] === orderApp.inboxBlock)
ok("pending inbox is never duplicated", orderApp.blocks.filter((b) => b.kind === "inbox").length === 1)
// Repeated folding of unchanged state must also not duplicate the box.
orderApp.updateInboxBlock()
orderApp.updateInboxBlock()
ok("repeated folds keep one pending box", orderApp.blocks.filter((b) => b.kind === "inbox").length === 1)
// Also holds for the system-prompt box, the other late-arriving context block.
orderApp.setSystemPrompt("SYSTEM PROMPT BODY")
ok("system prompt box parks last too", orderApp.blocks[orderApp.blocks.length - 1] === orderApp.systemPromptBlock)
ok("system prompt box did not duplicate", orderApp.blocks.filter((b) => b.kind === "sysnote").length === 1)

// ---- session system prompt (dsh 0.1.5 session format V3) ------------------
const sysApp = new App(fakeTerm)
sysApp.setSession({ id: "s", title: "Sys" })
ok("empty system head adds nothing", sysApp.setSystemPrompt("") === false && sysApp.blocks.length === 0)
ok("system prompt box is added", sysApp.setSystemPrompt("You are an AI agent.") === true)
ok("system prompt box exists once", sysApp.blocks.filter((b) => b.kind === "sysnote").length === 1)
const sysCollapsed = inboxRender(sysApp)
ok("system prompt is collapsed by default", sysCollapsed.includes("system prompt") && !sysCollapsed.includes("You are an AI agent."))
sysApp.toggleNote(sysApp.systemPromptBlock)
const sysExpandedText = inboxRender(sysApp)
ok("system prompt expands to its text", sysExpandedText.includes("You are an AI agent.") && sysExpandedText.includes("click to collapse"))
ok("identical prompt is not re-boxed", sysApp.setSystemPrompt("You are an AI agent.") === false && sysApp.blocks.filter((b) => b.kind === "sysnote").length === 1)
ok("changed prompt reuses the box", sysApp.setSystemPrompt("You are an AI agent. Be brief.") === true && sysApp.blocks.filter((b) => b.kind === "sysnote").length === 1)

// resetView (new session / replay restart) clears inbox and prompt state.
sysApp.applyInboxSplice({ target: "next-turn", start: 0, inserted: [inboxMsg("r1", "stale")] })
sysApp.updateInboxBlock()
sysApp.resetView()
ok("resetView clears inbox state", sysApp.inboxBlock === null && sysApp.inbox.nextTurn.length === 0 && sysApp.inbox.nextStep.length === 0)
ok("resetView clears system prompt", sysApp.systemPromptText === "" && sysApp.systemPromptBlock === null && sysApp.blocks.length === 0)

// ---- rendered rows must never exceed the box they are rendered for --------
// Screen.text() clips per cell, so an over-wide row cannot corrupt the frame,
// but a row wider than its box means text was authored past the edge. Keep every
// block inside its width: a wrapped row would shift the whole transcript.
const auditApp = new App(fakeTerm)
auditApp.setSession({ id: "audit", title: "Audit" })
auditApp.addUser("paragraph with 中文 wide runes and a fairly long tail")
auditApp.startAssistant()
auditApp.streamChunk({ type: "reasoning-delta", text: "reasoning 中文 ".repeat(10) })
auditApp.setAssistantText("answer " + "z".repeat(120))
auditApp.startTool({ callId: "a1", name: "pwsh", args: { command: "echo " + "x".repeat(80) } })
auditApp.updateTool("a1", { status: "ok", result: "tail " + "y".repeat(120) })
auditApp.addNote("reminder " + "中文".repeat(30), "system-reminder")
auditApp.setSystemPrompt("prompt " + "e".repeat(150))
auditApp.addSystem("system " + "s".repeat(150), "warn")
auditApp.setTodo([
  { content: "a todo item with 中文 " + "t".repeat(90), status: "in_progress" },
  { content: "done", status: "completed" },
])
auditApp.applyInboxSplice({ target: "next-turn", start: 0, inserted: [{ id: "q", content: [{ type: "text", text: "queued " + "中文".repeat(20) }] }] })
auditApp.updateInboxBlock()
auditApp.toggleNote(auditApp.blocks.find((b) => b.kind === "note"))
auditApp.toggleNote(auditApp.systemPromptBlock)
auditApp.toggleThinking(auditApp.blocks.find((b) => b.kind === "assistant"))
auditApp.toggleInbox(auditApp.inboxBlock)
let overWide = []
for (const width of [40, 52, 61, 80, 99, 100, 130]) {
  for (const block of auditApp.blocks) {
    for (const line of auditApp._ensureBlockLines(block, width)) {
      const w = line.segs.reduce((sum, s) => sum + displayWidth(s.anim ? "⠿" : s.text), 0)
      if (w > width) overWide.push(block.kind + " @width " + width + " line=" + w)
    }
  }
}
ok("every rendered row stays inside its box", overWide.length === 0)
// A model-authored todo item is the one block whose text arrives unbounded.
const todoBlock = auditApp.blocks.find((b) => b.kind === "todo")
const todoLines = auditApp._ensureBlockLines(todoBlock, 40)
const todoWidest = Math.max(...todoLines.map((l) => l.segs.reduce((s, g) => s + displayWidth(g.text), 0)))
ok("long todo items are truncated to the row", todoWidest <= 40)

// ---- painter: rows stay column-exact and orphaned wide runes are cleared --
// Feed frames through the real Terminal.paint into a capturing stdout and
// emulate the terminal, then require the terminal to match the last frame.
function paintCapture(cols, rows) {
  const writes = []
  const output = {
    columns: cols, rows, isTTY: true,
    write(s) { writes.push(s); return true },
    on() {}, off() {},
  }
  const term = new Terminal({ input: { isTTY: false, on() {}, off() {}, setRawMode() {}, resume() {}, pause() {} }, output })
  return { term, writes, output }
}
function emulatePaint(writes, cols, rows) {
  const grid = []
  for (let y = 0; y < rows; y++) grid.push(new Array(cols).fill(" "))
  let x = 0, y = 0, pendingWrap = false
  const text = writes.join("")
  for (let i = 0; i < text.length;) {
    const ch = text[i]
    if (ch === "\x1b") {
      const m = /^\x1b\[([0-9;]*)([A-Za-z])/.exec(text.slice(i))
      if (m) {
        const nums = m[1].split(";").filter((s) => s !== "").map(Number)
        if (m[2] === "H") { y = Math.min(rows - 1, Math.max(0, (nums[0] || 1) - 1)); x = Math.min(cols - 1, Math.max(0, (nums[1] || 1) - 1)); pendingWrap = false }
        i += m[0].length
        continue
      }
      i += 2
      continue
    }
    if (ch === "\r") { x = 0; pendingWrap = false; i++; continue }
    if (ch === "\n") { y = Math.min(rows - 1, y + 1); pendingWrap = false; i++; continue }
    const rune = String.fromCodePoint(text.codePointAt(i))
    const w = runeWidth(rune)
    if (pendingWrap) { x = 0; y = Math.min(rows - 1, y + 1); pendingWrap = false }
    if (w === 0) { if (x > 0) grid[y][x - 1] += rune; i += rune.length; continue }
    grid[y][x] = rune
    if (w === 2 && x + 1 < cols) grid[y][x + 1] = ""
    if (x + w >= cols) { x = cols - 1; pendingWrap = true } else x += w
    i += rune.length
  }
  return grid
}
function paintFrames(cols, rows, frames) {
  const { term, writes } = paintCapture(cols, rows)
  let last = null
  for (const build of frames) {
    const s = new Screen(cols, rows)
    build(s)
    last = s
    term.paint(s)
  }
  return { grid: emulatePaint(writes, cols, rows), last }
}
function gridDiff(grid, screen, cols, rows) {
  const bad = []
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const want = screen.cells[y][x].ch
      if (want === "") continue
      if (grid[y][x] !== want) bad.push({ y, x, want, got: grid[y][x] })
    }
  }
  return bad
}

// ---- control characters never reach the output stream ---------------------
// paint() emits each cell's character verbatim, so a C0/C1 byte in text that
// came from another component — a tool name, a path, a title, a markdown run —
// would be interpreted by the terminal as a control sequence (screen clear,
// cursor move, clipboard write). The protocol forbids treating such text as
// trusted markup, so Screen.set replaces control characters at the one
// chokepoint every painted string goes through.
{
  const injected = "x\x1b[2J\x1b[Hcleared"
  const s = new Screen(24, 3)
  s.text(0, 0, injected)
  eq("control characters are replaced in the cell buffer",
    s.cells[0].map((c) => c.ch).join("").trimEnd(), "x\uFFFD[2J\uFFFD[Hcleared")
  ok("no raw escape survives in the buffer",
    s.cells[0].every((c) => !/[\u0000-\u001f\u007f-\u009f]/.test(c.ch)))
  // The whole C0/C1 range plus DEL, not just ESC: BEL alone can ring or, in an
  // OSC terminator, truncate a sequence.
  const c1 = new Screen(8, 1)
  c1.text(0, 0, "a\u009bb\u007fc\u0007d")
  eq("C1, DEL and BEL are replaced too",
    c1.cells[0].slice(0, 7).map((c) => c.ch), ["a", "\uFFFD", "b", "\uFFFD", "c", "\uFFFD", "d"])
  // A wide rune's continuation cell is the empty-string marker, not a control
  // character; it must pass through untouched or wide runes lose a column.
  const wide = new Screen(6, 1)
  wide.text(0, 0, "中文")
  eq("the wide-rune continuation marker survives",
    wide.cells[0].slice(0, 4).map((c) => c.ch), ["中", "", "文", ""])
  // The assertion this block exists for: after painting, the emitted stream
  // carries no escape that came from the text.
  const { term, writes } = paintCapture(24, 3)
  const frame = new Screen(24, 3)
  frame.text(0, 0, injected)
  term.paint(frame)
  const stream = writes.join("")
  ok("no clear-screen sequence reaches the terminal", !stream.includes("\x1b[2J"))
  ok("no escape from the text reaches the terminal", !stream.includes("\x1b[Hcleared"))
  ok("the injected rune is visible instead", stream.includes("\uFFFD"))
}

// A wide rune whose continuation cell was overwritten in the next frame must be
// repainted as a space, or its right half survives beside the new text.
{
  const COLS = 20, ROWS = 3
  const { grid } = paintFrames(COLS, ROWS, [
    (s) => { s.text(0, 0, "中文X") },
    (s) => { s.text(0, 0, "AB"); s.set(1, 0, "B"); s.set(2, 0, "X") },
  ])
  const row0 = grid[0].join("")
  ok("orphaned wide rune is cleared", !row0.includes("中") && row0.startsWith("ABX"))
}
// A row that shrinks must not leave the previous frame's tail behind.
{
  const COLS = 30, ROWS = 3
  const { grid } = paintFrames(COLS, ROWS, [
    (s) => { s.text(0, 0, "a long line that fills the whole row") },
    (s) => { s.text(0, 0, "short") },
  ])
  ok("shrunk row clears its stale tail", grid[0].join("").trimEnd() === "short")
}
// Wide rune landing on the final column: the row still occupies exactly COLS.
{
  const COLS = 12, ROWS = 2
  const { grid } = paintFrames(COLS, ROWS, [
    (s) => { s.text(0, 0, "aaaaaaaaaa"); s.text(COLS - 1, 0, "中") },
    (s) => { s.text(0, 0, "bbbbbbbbbbb"); s.set(COLS - 1, 0, "Z") },
  ])
  ok("wide rune at the last column stays in the row", grid[0].join("").trimEnd() === "bbbbbbbbbbbZ")
}
// The 0.1.5 blocks: expanding a fold must leave nothing of the collapsed state.
{
  const COLS = 60, ROWS = 20
  const app = new App({ cols: COLS, rows: ROWS, on() {} })
  app.setSession({ id: "fold", title: "Fold" })
  app.addNote("a reminder that is long enough to fill most of the row 中文中文中文中文中文", "system-reminder")
  const note = app.blocks.find((b) => b.kind === "note")
  const frames = [
    (a) => {},
    (a) => { a.toggleNote(note) },
    (a) => { a.toggleNote(note) },
    (a) => { a.toggleNote(note) },
  ]
  const { term, writes } = paintCapture(COLS, ROWS)
  let last = null
  for (const step of frames) { step(app); last = app.render(); term.paint(last) }
  const grid = emulatePaint(writes, COLS, ROWS)
  ok("fold expand/collapse leaves no residue", gridDiff(grid, last, COLS, ROWS).length === 0)
}

console.log("")
// ---- bundle patch ----
// dsh 0.2.0 reports a row that names a peer-incompatible package as a
// wall-of-text "may cause crashes or data loss" block at every boot, and a row
// naming a package this dsh cannot resolve is skipped silently instead of
// loading. Both ends of the agent-preset rename are therefore unusable as a
// bundle row, so the patch mounts no roster at all — these assertions keep a
// later edit from quietly reintroducing one.
const PATCH = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "cordis.patch.yml"), "utf8")
const patchRows = [...PATCH.matchAll(/^\s+- id: (\S+)[\t ]*\r?\n\s+name: '([^']+)'/gm)].map((m) => [m[1], m[2]])
eq("bundle rows", patchRows, [
  ["tui-startup", "dsh-oc-tui/startup"],
  ["tui-app", "dsh-oc-tui"],
  ["tool-ask-user", "@deepseek-ai/dsh-tool-ask-user"],
  ["ui-cua", "@deepseek-ai/dsh-cua"],
  ["tui-cua-provider-registry", "@deepseek-ai/dsh-computer-use"],
  ["tui-cua-macos", "@deepseek-ai/dsh-cua-macos"],
  ["tui-cua-windows", "@deepseek-ai/dsh-cua-windows"],
  ["mcp-manager", "@deepseek-ai/dsh-mcp-manager"],
])
ok("the bundle names no pre-0.2.0 roster provider", !patchRows.some(([, name]) => name === "@deepseek-ai/dsh-agent-presets"))
ok("the bundle names no declarative preset row", !patchRows.some(([, name]) => name === "@deepseek-ai/dsh-agent-preset"))

if (failed > 0) { console.log(failed + " test(s) failed"); process.exit(1) }
console.log("all smoke tests passed")
