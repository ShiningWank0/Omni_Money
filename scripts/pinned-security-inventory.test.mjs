import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { inputFiles, inventory, npmLocks, root } from './pinned-security-inventory.mjs'
import { expectedNames } from './pinned-security.mjs'

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'pinned-security-inventory-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  for (const path of [...inputFiles, 'go.mod', 'go.sum', 'scripts/security-reports.mjs', '.github/workflows/pinned-input-security.yml']) {
    mkdirSync(dirname(join(folder, path)), { recursive: true })
    writeFileSync(join(folder, path), readFileSync(join(root, path)))
  }
  return folder
}

test('the shipped frontend lockfile is a modules scan target with its package.json and changes the input identity', t => {
  assert.deepEqual(npmLocks, ['frontend/package-lock.json'])
  const input = inventory()
  assert.deepEqual(input.modules.filter(x => x.ecosystem === 'npm'), [{ path: 'frontend/package-lock.json', sum: 'frontend/package.json', ecosystem: 'npm' }])
  assert.ok(expectedNames(input, 'modules').includes('frontend/package-lock.json'))
  const folder = fixture(t), before = inventory(folder).identity
  const path = join(folder, 'frontend/package-lock.json')
  writeFileSync(path, readFileSync(path, 'utf8') + '\n')
  assert.notEqual(inventory(folder).identity, before)
})

test('unregistered or missing npm lockfiles fail inventory validation; local agent folders and node_modules are ignored', t => {
  const folder = fixture(t)
  for (const path of ['node_modules/x/package-lock.json', 'frontend/node_modules/y/package-lock.json', '.claude/worktrees/w/frontend/package-lock.json']) {
    mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), '{}')
  }
  assert.ok(inventory(folder))
  for (const name of ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml']) {
    const path = join(folder, 'scripts/new-tool', name)
    mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, '{}')
    assert.throws(() => inventory(folder), /unregistered fixed input/)
    rmSync(path)
  }
  rmSync(join(folder, 'frontend/package-lock.json'))
  assert.throws(() => inventory(folder), /registered npm lockfile missing/)
})
