// Parsing for a bundled SKILL.md. The frontmatter this project writes is a
// `---` fence, `key: value` scalars and a closing fence; only those scalars are
// read. The host parses the real YAML when a skill is discovered from disk.

function scalar(text) {
  const value = text.trim()
  if (value.length >= 2 && (value.startsWith('"') && value.endsWith('"') || value.startsWith("'") && value.endsWith("'"))) {
    const inner = value.slice(1, -1)
    return value[0] === '"' ? inner.replace(/\\(["\\])/g, '$1') : inner.replace(/''/g, "'")
  }
  return value
}

export function parseSkillFile(text) {
  if (typeof text !== 'string') return null
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return null
  let end = -1
  for (let index = 1; index < lines.length; index++) {
    if (lines[index].trim() === '---') { end = index; break }
  }
  if (end < 0) return null
  const fields = {}
  for (const line of lines.slice(1, end)) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
    if (match) fields[match[1]] = scalar(match[2])
  }
  if (!fields.name || !fields.description) return null
  const skill = {
    name: fields.name,
    description: fields.description,
    content: lines.slice(end + 1).join('\n').trim(),
  }
  if (fields.whenToUse) skill.whenToUse = fields.whenToUse
  return skill
}
