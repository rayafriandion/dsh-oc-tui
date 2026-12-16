import assert from 'node:assert/strict'
import { OMP_SYMBOLS, ompToolIcon } from '../lib/omp-symbols.js'
import { THEME_IDS, getTheme } from '../lib/themes.js'

assert.equal(OMP_SYMBOLS.toolBash, '❯')
assert.equal(OMP_SYMBOLS.toolEdit, '✎')
assert.equal(OMP_SYMBOLS.toolSearch, '⌕')
assert.equal(OMP_SYMBOLS.checkboxChecked, '☑')
assert.equal(OMP_SYMBOLS.checkboxUnchecked, '☐')
assert.equal(ompToolIcon('bash'), '❯')
assert.equal(ompToolIcon('edit'), '✎')
assert.equal(ompToolIcon('glob'), '⌕')
assert.equal(ompToolIcon('mystery'), '◇')
assert.ok(THEME_IDS.includes('oh-my-pi'))
assert.equal(getTheme('oh-my-pi').userMessageBg, '221d1a')
console.log('omp-symbols tests passed')
