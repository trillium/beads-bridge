// Gateway tool count from the API, compared with live (1.8.2, PR #54).
// Unit tests: bun test src/lib/gateway-tools.test.ts
// node:test + __dirname (not bun:test/import.meta/Bun) so `tsc --noEmit` under
// type:commonjs checks this file like every other test in src.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HELPER = join(__dirname, '..', '..', 'ops', 'gateway-tools.py')
const dir = mkdtempSync(join(tmpdir(), 'gw-tools-'))

function run(args: string[]) {
  return spawnSync('python3', [HELPER, ...args], { encoding: 'utf8' })
}
function fixture(name: string, body: unknown): string {
  const p = join(dir, name)
  writeFileSync(p, JSON.stringify(body))
  return p
}

const tools = [
  { name: 'beads-bridge__whoami', enabled: true },
  { name: 'beads-bridge__bead_show', enabled: true },
  { name: 'beads-bridge__off', enabled: false },
]

describe('ops/gateway-tools.py', () => {
  it('names: enabled only, prefix stripped, sorted', () => {
    const r = run(['names', fixture('a.json', tools)])
    assert.equal(r.status, 0)
    assert.deepEqual(r.stdout.trim().split('\n'), ['bead_show', 'whoami'])
  })
  it('report: match exits 0', () => {
    const r = run(['report', fixture('b.json', tools), '2'])
    assert.equal(r.status, 0)
    assert.equal(r.stdout.trim(), 'beads-bridge tools via gateway: 2 (live 2)')
  })
  it('report: short register exits 1', () => {
    const r = run(['report', fixture('c.json', { tools }), '46'])
    assert.equal(r.status, 1)
    assert.equal(r.stdout.trim(), 'beads-bridge tools via gateway: 2 (live 46)')
  })
  it('unparseable reply exits 2', () => {
    const p = join(dir, 'bad.json')
    writeFileSync(p, 'not json')
    assert.equal(run(['report', p, '1']).status, 2)
  })
})
