// The bundled `charts` skill: the model-facing how-to for picking a visual
// form (Markdown table, Mermaid diagram, generated chart image) and the style
// and embedding constraints this TUI's renderer supports. Its description is
// the trigger text in the skill catalog the model sees every turn; the body
// loads only when the skill is read.
//
// Mirrors lib/mcp-skill.js: no top-level @deepseek-ai import, and every entry
// point answers with a verdict instead of throwing, so a host without the
// skill service still boots the TUI.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { formatError } from './util.js'
import { parseSkillFile } from './skill-file.js'

export const CHARTS_SKILL_NAME = 'charts'

const SKILL_FILE = new URL('../skills/charts/SKILL.md', import.meta.url)
const SKILL_DIR = fileURLToPath(new URL('../skills/charts/', import.meta.url))

export function loadBundledChartsSkill() {
  try {
    return parseSkillFile(readFileSync(SKILL_FILE, 'utf8'))
  } catch {
    return null
  }
}

export function registerChartsSkill(ctx) {
  let skills
  try {
    skills = ctx?.get?.('skills')
  } catch (error) {
    return { ok: false, reason: 'skills lookup failed: ' + formatError(error) }
  }
  if (!skills || typeof skills.register !== 'function') {
    return { ok: false, reason: 'the host skill service is unavailable' }
  }
  const skill = loadBundledChartsSkill()
  if (!skill) return { ok: false, reason: 'the bundled ' + CHARTS_SKILL_NAME + ' skill could not be read' }
  const registration = {
    name: skill.name,
    description: skill.description,
    content: skill.content,
    source: 'bundled',
    resourceBase: { kind: 'directory', path: SKILL_DIR },
    invocation: { modelInvocable: true, userInvocable: true },
  }
  if (skill.whenToUse) registration.whenToUse = skill.whenToUse
  try {
    skills.register(registration)
    return { ok: true, name: skill.name }
  } catch (error) {
    return { ok: false, reason: 'skill registration failed: ' + formatError(error) }
  }
}
