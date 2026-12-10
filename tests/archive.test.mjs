// The session-archiving helpers: prefix resolution, directory grouping, and
// the row partition the sidebar and the session manager read. Also the
// manifest mirror: dsh-plugin.json contributes each owned command with the
// same title command-list.js declares. Runs standalone — no dsh, no terminal.
import { readFileSync } from 'node:fs'
import { partitionSessionRows, resolveSessionPrefix, sameDirectory } from '../lib/std/archive.js'
import { TUI_OWNED_COMMANDS, COMMAND_DESCRIPTIONS } from '../lib/std/command-list.js'

let failed = 0
const eq = (name, actual, expected) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected)
  if (a === e) console.log('ok   ' + name)
  else { console.log('FAIL ' + name + '\n     got  ' + a + '\n     want ' + e); failed++ }
}
const ok = (name, cond) => cond ? console.log('ok   ' + name) : (console.log('FAIL ' + name), failed++)

function record(id, { origin, cwd, time } = {}) {
  return { header: { id, createdAt: time ?? id.length, origin, cwd } }
}

// ---- resolveSessionPrefix --------------------------------------------------
{
  const records = [record('aaaa-1'), record('bbbb-2'), record('bbbb-3'), record('cccc-4')]
  eq('an exact id wins outright', resolveSessionPrefix(records, 'aaaa-1'), { id: 'aaaa-1' })
  eq('a unique prefix resolves', resolveSessionPrefix(records, 'aaaa'), { id: 'aaaa-1' })
  eq('a repeated prefix is ambiguous', resolveSessionPrefix(records, 'bbbb'), { ambiguous: ['bbbb-2', 'bbbb-3'] })
  eq('a longer prefix cuts through ambiguity', resolveSessionPrefix(records, 'bbbb-2'), { id: 'bbbb-2' })
  eq('an unknown prefix is missing', resolveSessionPrefix(records, 'dddd'), { missing: true })
  eq('an empty prefix is missing', resolveSessionPrefix(records, ''), { missing: true })
  eq('no records is missing', resolveSessionPrefix([], 'aaaa'), { missing: true })
  ok('a non-array listing degrades to missing', resolveSessionPrefix(undefined, 'a').missing === true)
}

// ---- sameDirectory ---------------------------------------------------------
eq('identical spellings match everywhere', sameDirectory('D:\\w', 'D:\\w', 'win32'), true)
eq('windows compares case-insensitively', sameDirectory('D:\\Work', 'd:\\work', 'win32'), true)
eq('posix stays case-sensitive', sameDirectory('/tmp/Work', '/tmp/work', 'linux'), false)
eq('posix exact match', sameDirectory('/tmp/w', '/tmp/w', 'linux'), true)
ok('a missing cwd never groups', sameDirectory(undefined, 'D:\\w') === false)
ok('a non-string path never groups', sameDirectory(42, 'D:\\w') === false)

// ---- partitionSessionRows --------------------------------------------------
{
  const records = [
    record('live-2', { origin: 'user', time: 20 }),
    record('sub-3', { origin: 'subagent', time: 30 }),
    record('gone-4', { origin: 'user', time: 40 }),
    record('live-1', { origin: 'user', time: 10 }),
  ]
  const { sidebar, manager } = partitionSessionRows(records, new Set(['gone-4']))
  eq('the sidebar hides subagent and archived rows', sidebar.map((r) => r.id), ['live-2', 'live-1'])
  ok('sidebar sorts newest first', sidebar[0].time >= sidebar[1].time)
  eq('the manager keeps archived rows flagged and last',
    manager.map((r) => r.id), ['live-2', 'live-1', 'gone-4'])
  eq('the manager flags the archived row', manager.find((r) => r.id === 'gone-4').archived, true)
  eq('a subagent row never reaches the manager', manager.some((r) => r.id === 'sub-3'), false)
  ok('a host without archival filters nothing',
    partitionSessionRows(records, new Set()).manager.length === 3)
  ok('a non-set archive set degrades to empty', partitionSessionRows(records, undefined).sidebar.length === 3)
}

// ---- manifest mirror -------------------------------------------------------
// command-list.js mirrors the `title` of each contributed command in
// dsh-plugin.json; the help catalog renders from the i18n keys with these as
// fallback, so a drift here reads as a wrong description on screen.
{
  const manifest = JSON.parse(readFileSync(new URL('../dsh-plugin.json', import.meta.url), 'utf8'))
  const contributed = manifest.contributes['x-dev.dsh-std.extensions']
    .filter((e) => e.kind === 'Command')
    .map((e) => [e.name, e.spec.title])
  eq('the manifest contributes exactly the owned commands',
    contributed.map(([name]) => name), [...TUI_OWNED_COMMANDS])
  for (const [name, title] of contributed) {
    eq('the description of /' + name + ' mirrors the manifest title', COMMAND_DESCRIPTIONS[name], title)
  }
}

console.log(failed === 0 ? '\narchive tests passed' : '\n' + failed + ' archive test(s) failed')
if (failed > 0) process.exit(1)
