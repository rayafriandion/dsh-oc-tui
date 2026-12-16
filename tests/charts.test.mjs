// Standalone tests for the visual-guidance stack:
// - lib/visuals.js: capability-gated prompt text and systemPrompt registration
// - lib/charts-skill.js + skills/charts/SKILL.md: the bundled charts skill
// - local markdown image paths: resolveMarkdownImagePath and the App source
// Run: node tests/charts.test.mjs  (no dsh environment required)
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { App } from "../lib/ui.js"
import { resolveMarkdownImagePath } from "../lib/util.js"
import {
  VISUALS_SECTION_NAME,
  VISUALS_SECTION_ORDER,
  buildVisualsPrompt,
  registerVisualsPrompt,
} from "../lib/visuals.js"
import {
  CHARTS_SKILL_NAME,
  loadBundledChartsSkill,
  registerChartsSkill,
} from "../lib/charts-skill.js"

let failed = 0
const ok = (name, cond, extra = "") => {
  if (cond) console.log("ok   " + name)
  else { failed++; console.log("FAIL " + name + (extra ? "  " + extra : "")) }
}
const eq = (name, actual, expected, extra = "") => {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(name, same, same ? "" : "actual=" + JSON.stringify(actual) + " expected=" + JSON.stringify(expected) + (extra ? "  " + extra : ""))
}
const attempt = (fn) => {
  try { return { threw: false, value: fn() } }
  catch (error) { return { threw: true, value: error } }
}

// ---- buildVisualsPrompt: capability gating -------------------------------

const both = buildVisualsPrompt({ graphics: "auto", mermaid: "auto" })
ok("both pipelines enabled yields a section", both.includes("# Visuals") && both.includes("Markdown table"))
ok("both enabled advertises mermaid", both.includes("```mermaid fence"))
ok("both enabled advertises generated chart images", both.includes("matplotlib") && both.includes("![caption](charts/<name>.png)"))
ok("both enabled enforces one visual per idea", both.includes("NEVER show the same content twice"))
ok("both enabled forbids restating the figure", both.includes("NEVER announce or restate what it shows"))
ok("images enabled mentions the supported extensions and no base64", both.includes("png/jpeg/gif/webp") && both.includes("never inline base64"))

const noGraphics = buildVisualsPrompt({ graphics: "off", mermaid: "auto" })
ok("graphics off keeps mermaid guidance", noGraphics.includes("```mermaid fence"))
ok("graphics off drops every image instruction", !noGraphics.includes("matplotlib") && !noGraphics.includes("png/jpeg/gif/webp") && !noGraphics.includes("![caption]"))

const noMermaid = buildVisualsPrompt({ graphics: "auto", mermaid: "off" })
ok("mermaid off drops mermaid guidance", !noMermaid.includes("```mermaid"))
ok("mermaid off keeps image guidance", noMermaid.includes("matplotlib") && noMermaid.includes("![caption](charts/<name>.png)"))
ok("mermaid off keeps table guidance", noMermaid.includes("Markdown table"))

eq("all rendering off withdraws the section", buildVisualsPrompt({ graphics: "off", mermaid: "off" }), "")
eq("missing settings default to enabled", buildVisualsPrompt({}), both)
ok("local mode keeps both capabilities", buildVisualsPrompt({ graphics: "auto", mermaid: "local" }) === both)

// ---- registerVisualsPrompt: verdicts, definition, disposal ---------------

const missingCtx = attempt(() => registerVisualsPrompt(undefined, both))
ok("registering without ctx does not throw", !missingCtx.threw)
eq("registering without ctx reports failure", { ok: missingCtx.value.ok, reason: missingCtx.value.reason }, { ok: false, reason: "the host systemPrompt service is unavailable" })

const throwingLookup = attempt(() => registerVisualsPrompt({ get() { throw new Error("boom") } }, both))
ok("a throwing lookup does not throw", !throwingLookup.threw)
eq("a throwing lookup reports failure", throwingLookup.value.ok, false)
ok("a throwing lookup reports its reason", throwingLookup.value.reason.includes("boom"), "reason=" + throwingLookup.value.reason)

const noSection = attempt(() => registerVisualsPrompt({ get: () => ({}) }, both))
ok("a service without section reports failure", !noSection.threw && noSection.value.ok === false)

let disposed = 0
let definition = null
const livePrompt = { section(def) { definition = def; return () => { disposed++ } } }
const liveCtx = { get: (name) => (name === "systemPrompt" ? livePrompt : undefined) }
const registered = attempt(() => registerVisualsPrompt(liveCtx, both))
ok("a live service registers without throwing", !registered.threw && registered.value.ok === true, JSON.stringify(registered.value))
eq("the section name is the plugin-owned visuals name", definition?.name, VISUALS_SECTION_NAME)
eq("the section sits before tool guidance", definition?.order, VISUALS_SECTION_ORDER)
ok("the section order is before TOOL_BASH (1000)", definition.order < 1000)
eq("the static text is passed through verbatim", definition?.text, both)
eq("the registration result names the section", registered.value.name, VISUALS_SECTION_NAME)
ok("the registration exposes the service disposer", typeof registered.value.dispose === "function")
registered.value.dispose()
eq("calling dispose forwards to the service", disposed, 1)

let dynamicDefinition = null
registerVisualsPrompt({ get: () => ({ section(def) { dynamicDefinition = def; return () => {} } }) }, () => buildVisualsPrompt({ graphics: "auto", mermaid: "off" }))
ok("a text callback is passed through as a function", typeof dynamicDefinition?.text === "function")
ok("the callback evaluates the current capability gate per call", dynamicDefinition.text().includes("matplotlib") && !dynamicDefinition.text().includes("```mermaid"))

const throwingSection = attempt(() => registerVisualsPrompt({ get: () => ({ section() { throw new Error("nope") } }) }, both))
ok("a throwing section does not throw", !throwingSection.threw)
eq("a throwing section reports failure", throwingSection.value.ok, false)
ok("a throwing section reports its reason", throwingSection.value.reason.includes("nope"), "reason=" + throwingSection.value.reason)

const visualsSource = readFileSync(new URL("../lib/visuals.js", import.meta.url), "utf8")
ok("visuals.js has no top-level @deepseek-ai import", !/^import[^\n]*@deepseek-ai/m.test(visualsSource))
ok("registerVisualsPrompt reads the service through ctx.get", visualsSource.includes("ctx?.get?.('systemPrompt')"))
ok("the visuals prompt is built per call from the text callback", visualsSource.includes("buildVisualsPrompt"))

// ---- resolveMarkdownImagePath: local path forms --------------------------

const base = join(tmpdir(), "dsh-oc-tui-charts-base")
eq("a relative path resolves against the working directory", resolveMarkdownImagePath("charts/a.png", base), resolve(base, "charts/a.png"))
eq("a dot-relative path resolves too", resolveMarkdownImagePath("./charts/plot.webp", base), resolve(base, "charts/plot.webp"))
eq("percent-encoded spaces decode before resolving", resolveMarkdownImagePath("charts/my%20chart.png", base), resolve(base, "charts/my chart.png"))
eq("a query string is ignored", resolveMarkdownImagePath("charts/a.png?v=2", base), resolve(base, "charts/a.png"))
eq("a Windows absolute path passes through", resolveMarkdownImagePath("C:\\pics\\a.png", base), "C:\\pics\\a.png")
eq("a Windows drive path with a fragment passes through", resolveMarkdownImagePath("C:/pics/a.png#x", base), "C:/pics/a.png")
eq("a file URL with a Windows drive drops the leading slash", resolveMarkdownImagePath("file:///C:/pics/a.png", base), "C:/pics/a.png")
eq("a file URL with a POSIX path stays absolute", resolveMarkdownImagePath("file:///tmp/a.jpg", base), "/tmp/a.jpg")
eq("a localhost file URL resolves", resolveMarkdownImagePath("file://localhost/tmp/a.png", base), "/tmp/a.png")
eq("a file URL naming a remote host is refused", resolveMarkdownImagePath("file://server/share/a.png", base), null)
eq("an uppercase extension qualifies", resolveMarkdownImagePath("charts/A.PNG", base), resolve(base, "charts/A.PNG"))
eq("a relative path without a working directory is refused", resolveMarkdownImagePath("charts/a.png", ""), null)
for (const [label, src] of [
  ["an https URL", "https://example.com/a.png"],
  ["a data URL", "data:image/png;base64,AAAA"],
  ["a javascript scheme", "javascript:alert(1)//a.png"],
  ["a non-image extension", "charts/notes.txt"],
  ["a path without an image extension", "see charts/a"],
  ["an empty string", "   "],
  ["a non-string", null],
]) eq("refuses " + label, resolveMarkdownImagePath(src, base), null)

// ---- App markdown pipeline: local image source ---------------------------

const fakeTerm = { cols: 100, rows: 30, on() {} }
const work = mkdtempSync(join(tmpdir(), "dsh-oc-tui-charts-"))
try {
  mkdirSync(join(work, "charts"), { recursive: true })
  const chart = join(work, "charts", "latency.png")
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  writeFileSync(chart, png)
  const info = statSync(chart)

  const app = new App(fakeTerm)
  app.setWorkspace({ workingDirectory: work })
  const requests = []
  app.onImageRequest = (src) => requests.push(src)
  const block = { kind: "assistant", text: "![latency](charts/latency.png)", rev: 0 }

  const first = []
  app._markdownLines(block.text, block, 60, first)
  eq("a local image markdown line requests a path source once", requests.length, 1)
  eq("the source resolves the path against the workspace", requests[0]?.path, chart)
  eq("the source kind is path", requests[0]?.kind, "path")
  ok("the source key carries a version stamp", typeof requests[0]?.key === "string" && requests[0].key.endsWith(info.mtimeMs + ":" + info.size), requests[0]?.key)
  ok("the first paint shows the loading placeholder", JSON.stringify(first).includes("image.rendering") || first.some((row) => row?.segs?.some((seg) => String(seg.text).includes("⏳"))))

  app.setImageResult(requests[0].key, { state: "done", protocol: "halfblock", cellsW: 4, cellsH: 1, segLines: [[{ text: "▀▀▀▀", style: { fg: "ffffff", bg: "000000" } }]] })
  const second = []
  app._markdownLines(block.text, block, 60, second)
  eq("a landed render is reused without a second request", requests.length, 1)
  ok("the landed halfblock row is drawn", second.some((row) => row?.segs?.some((seg) => seg.text === "▀▀▀▀")))

  // Overwriting the file changes its stamp, so the next reference re-reads it
  // instead of keeping the stale render for the path.
  writeFileSync(chart, Buffer.concat([png, Buffer.from([9, 9, 9, 9, 9])]))
  const third = []
  app._markdownLines(block.text, block, 60, third)
  eq("a regenerated chart requests a new render", requests.length, 2)
  ok("the new request carries a different key", requests[1]?.key !== requests[0]?.key)

  const fallback = []
  app._markdownLines("![diagram](notes.txt)", { kind: "assistant", text: "![diagram](notes.txt)" }, 60, fallback)
  ok("a non-image local path keeps its alt fallback", JSON.stringify(fallback).includes("diagram"))
  ok("a non-image local path requests no image", requests.length === 2)
} finally {
  rmSync(work, { recursive: true, force: true })
}

// ---- the bundled charts skill ------------------------------------------

const SKILL_DIR = fileURLToPath(new URL("../skills/charts/", import.meta.url))
const SKILL_TEXT = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8")
const shipped = loadBundledChartsSkill()
ok("the charts SKILL.md loads", shipped !== null)
eq("the shipped skill is named charts", shipped?.name, CHARTS_SKILL_NAME)
eq("the skill name is charts", CHARTS_SKILL_NAME, "charts")
ok("the name satisfies the host kebab-case grammar", /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(shipped?.name ?? ""))
ok("the description is non-empty", typeof shipped?.description === "string" && shipped.description.trim().length > 0)
ok("the whenToUse is non-empty", typeof shipped?.whenToUse === "string" && shipped.whenToUse.trim().length > 0)
ok("the body is non-empty", typeof shipped?.content === "string" && shipped.content.trim().length > 0)
for (const trigger of ["table", "mermaid", "chart", "比较", "趋势", "流程", "Mermaid"]) {
  ok("the description carries the trigger " + JSON.stringify(trigger), shipped?.description.includes(trigger))
}
const skillLines = SKILL_TEXT.replace(/^\uFEFF/, "").split(/\r?\n/)
const fenceEnd = skillLines.indexOf("---", 1)
const fenceKeys = skillLines.slice(1, fenceEnd).filter((line) => line.trim() !== "").map((line) => line.split(":")[0].trim())
eq("the frontmatter carries exactly name, description and whenToUse", [...fenceKeys].sort(), ["description", "name", "whenToUse"])
for (const fact of ["```mermaid", "flowchart", "sequenceDiagram", "stateDiagram-v2", "matplotlib", "Agg", "bbox_inches=\"tight\"", "charts/", "file://", "base64", "never show the same data twice", "alone on its own line"]) {
  ok("the body documents " + JSON.stringify(fact), shipped?.content.includes(fact))
}
ok("the skill's matplotlib example saves and closes the figure", shipped.content.includes("savefig") && shipped.content.includes("plt.close(fig)"))
ok("the skill tells the model to check Python availability first", shipped.content.includes("python -c") && shipped.content.includes("import matplotlib"))

// ---- registerChartsSkill -----------------------------------------------

const noCtx = attempt(() => registerChartsSkill(undefined))
ok("registering a charts skill without ctx does not throw", !noCtx.threw)
eq("registering a charts skill without ctx reports failure", noCtx.value, { ok: false, reason: "the host skill service is unavailable" })

const throwing = attempt(() => registerChartsSkill({ get() { throw new Error("boom") } }))
ok("a throwing skill lookup does not throw", !throwing.threw && throwing.value.ok === false && throwing.value.reason.includes("boom"))

const noRegister = attempt(() => registerChartsSkill({ get: () => ({}) }))
ok("a skill service without register reports failure", !noRegister.threw && noRegister.value.ok === false)

const throwingRegister = attempt(() => registerChartsSkill({ get: () => ({ register() { throw new Error("nope") } }) }))
ok("a throwing skill register reports failure", !throwingRegister.threw && throwingRegister.value.ok === false && throwingRegister.value.reason.includes("nope"))

let registeredSkill = null
const okResult = attempt(() => registerChartsSkill({ get: (name) => (name === "skills" ? { register(skill) { registeredSkill = skill; return () => {} } } : undefined) }))
ok("a live skill service registers without throwing", !okResult.threw && okResult.value.ok === true)
eq("the live registration result names charts", okResult.value, { ok: true, name: "charts" })
eq("the registration keeps the parsed description", registeredSkill?.description, shipped?.description)
eq("the registration keeps the parsed whenToUse", registeredSkill?.whenToUse, shipped?.whenToUse)
eq("the registration keeps the parsed content", registeredSkill?.content, shipped?.content)
eq("the registration is labelled bundled", registeredSkill?.source, "bundled")
eq("the registration resolves resources from the shipped skill directory", registeredSkill?.resourceBase, { kind: "directory", path: SKILL_DIR })
eq("the registration permits both invocation surfaces", registeredSkill?.invocation, { modelInvocable: true, userInvocable: true })
eq("the registration passes exactly the documented fields",
  Object.keys(registeredSkill ?? {}).sort(),
  ["content", "description", "invocation", "name", "resourceBase", "source", "whenToUse"])
ok("the resource base is a real directory holding the skill",
  (() => { try { return statSync(join(registeredSkill.resourceBase.path, "SKILL.md")).isFile() } catch { return false } })())

const chartsSource = readFileSync(new URL("../lib/charts-skill.js", import.meta.url), "utf8")
ok("charts-skill.js has no top-level @deepseek-ai import", !/^import[^\n]*@deepseek-ai/m.test(chartsSource))
ok("registerChartsSkill reads the service through ctx.get", chartsSource.includes("ctx?.get?.('skills')"))
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
ok("the package ships the skills directory", Array.isArray(manifest.files) && manifest.files.includes("skills"))

console.log("")
console.log(failed === 0 ? "all charts tests passed" : failed + " charts test(s) failed")
process.exit(failed === 0 ? 0 : 1)
