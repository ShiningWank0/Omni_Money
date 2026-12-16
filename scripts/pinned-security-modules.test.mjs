import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { auditModules, moduleQueries, npmProductionQueries, osvBatch } from './pinned-security-modules.mjs'

const raw = JSON.stringify({ Path: 'private/app', Main: true }) + '\n' + JSON.stringify({ Path: 'example.org/lib', Version: 'v1.2.3' })
test('OSV queries use the selected MVS graph rather than historical go.sum entries', () => {
  assert.deepEqual(moduleQueries(raw), [{ package: { name: 'example.org/lib', ecosystem: 'Go' }, version: 'v1.2.3' }])
  for (const value of ['', '{', JSON.stringify({ Path: 'x', Error: 'failed' }), JSON.stringify({ Path: 'x', Version: 'v1', Replace: {} })]) assert.throws(() => moduleQueries(value))
})

test('OSV findings are retained even for unreachable modules and incomplete batches fail', () => {
  const queries = moduleQueries(raw)
  assert.equal(osvBatch({ results: [{ vulns: [{ id: 'GO-2099-1' }] }] }, queries)[0].version, 'v1.2.3')
  for (const value of [{ results: [] }, { results: [{ next_page_token: 'more' }] }, { results: [{ vulns: [{}] }] }]) assert.throws(() => osvBatch(value, queries))
})

test('every module graph and Go standard library is attempted after another graph fails', async () => {
  const input = { modules: [{ path: 'go.mod' }, { path: 'scripts/tool.mod' }], remoteModules: [{ module: 'example.org/tool', version: 'v1.0.0' }], goVersion: '1.27.4' }
  const calls = []
  const result = await auditModules(input, (args, cwd) => {
    calls.push({ args, cwd })
    if (args.includes('-modfile=/private/go.mod')) throw new Error('fixture failure')
    if (args[0] === 'mod') return JSON.stringify({ Dir: '/cache/example.org/tool@v1.0.0' })
    return raw
  }, async () => [], '/private')
  assert.ok(result[0].error)
  assert.equal(result[1].name, 'scripts/tool.mod')
  assert.equal(result[2].name, 'example.org/tool@v1.0.0')
  assert.equal(result[3].queries[0].package.name, 'stdlib')
  assert.ok(calls.some(x => x.cwd === '/cache/example.org/tool@v1.0.0'))
  assert.ok(calls.filter(x => x.args[0] === 'list').every(x => x.args.includes('-mod=readonly')))
})

const npmManifest = { name: 'app', dependencies: { vue: '^3.0.0', local: 'file:vendor/local' }, devDependencies: { vite: '^8.0.0', tool: 'file:vendor/tool' } }
const npmLock = (packages = {}) => JSON.stringify({ lockfileVersion: 3, packages: {
  '': { name: 'app', dependencies: npmManifest.dependencies, devDependencies: npmManifest.devDependencies },
  'node_modules/vue': { version: '3.5.0' },
  'node_modules/@vue/shared': { version: '3.5.0' },
  'node_modules/optional-native': { version: '1.0.0', optional: true },
  'node_modules/peer-only': { version: '2.0.0', peer: true },
  'node_modules/dev-or-optional': { version: '4.0.0', devOptional: true },
  'node_modules/aliased': { name: 'real-name', version: '5.0.0' },
  'node_modules/vue/node_modules/nested': { version: '6.0.0' },
  'node_modules/dupe/node_modules/@vue/shared': { version: '3.5.0' },
  'node_modules/vite': { version: '8.0.0', dev: true },
  'node_modules/esbuild-native': { version: '0.1.0', dev: true, optional: true },
  'node_modules/local': { resolved: 'vendor/local', link: true },
  'vendor/local': { version: '7.0.0' },
  'node_modules/tool': { resolved: 'vendor/tool', link: true },
  'vendor/tool': { version: '8.0.0', dev: true },
  ...packages } })
const names = queries => queries.map(x => `${x.package.name}@${x.version}`)

test('npm production closure follows npm dev/devOptional/optional/peer and link classification', () => {
  const queries = npmProductionQueries(npmLock(), JSON.stringify(npmManifest))
  assert.ok(queries.every(x => x.package.ecosystem === 'npm'))
  // dev and dev+optional are excluded; devOptional, optional and peer stay because
  // a default (--omit=dev) production install still installs them.
  assert.deepEqual(names(queries).sort(), ['@vue/shared@3.5.0', 'dev-or-optional@4.0.0', 'local@7.0.0', 'nested@6.0.0',
    'optional-native@1.0.0', 'peer-only@2.0.0', 'real-name@5.0.0', 'vue@3.5.0'])
})

test('npm production extraction fails closed on stale, incomplete or unsupported lockfiles', () => {
  const manifest = JSON.stringify(npmManifest)
  const invalid = [
    [JSON.stringify({ lockfileVersion: 1, dependencies: {} }), manifest],
    [npmLock(), JSON.stringify({ ...npmManifest, dependencies: { ...npmManifest.dependencies, pinia: '^4.0.0' } })],
    [npmLock({ 'node_modules/local': { resolved: 'vendor/missing', link: true } }), manifest],
    [npmLock({ 'node_modules/vue': { dev: true, version: '3.5.0' } }), manifest],
    [npmLock({ 'node_modules/unversioned': { resolved: 'https://example.org/x.tgz' } }), manifest],
    [npmLock({ 'node_modules/ranged': { version: '^1.0.0' } }), manifest],
    ['{', manifest],
  ]
  for (const [lock, pkg] of invalid) assert.throws(() => npmProductionQueries(lock, pkg))
})

test('the shipped frontend lockfile yields its runtime dependencies but not build tools or the dev-only picomatch copy', () => {
  const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
  const queries = names(npmProductionQueries(read('frontend/package-lock.json'), read('frontend/package.json'))).map(x => x.replace(/@[^@]+$/, ''))
  for (const name of Object.keys(JSON.parse(read('frontend/package.json')).dependencies)) assert.ok(queries.includes(name), name)
  for (const name of ['vite', 'vitest', 'picomatch', '@playwright/test']) assert.ok(!queries.includes(name), name)
})

test('npm lockfiles are queried without Go and their failure does not stop other module graphs', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'pinned-security-npm-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  mkdirSync(join(folder, 'frontend')); mkdirSync(join(folder, 'broken'))
  writeFileSync(join(folder, 'frontend/package-lock.json'), npmLock()); writeFileSync(join(folder, 'frontend/package.json'), JSON.stringify(npmManifest))
  writeFileSync(join(folder, 'broken/package-lock.json'), '{'); writeFileSync(join(folder, 'broken/package.json'), '{}')
  const input = { modules: [{ path: 'go.mod', sum: 'go.sum' }, { path: 'broken/package-lock.json', sum: 'broken/package.json', ecosystem: 'npm' },
    { path: 'frontend/package-lock.json', sum: 'frontend/package.json', ecosystem: 'npm' }], remoteModules: [], goVersion: '1.27.4' }
  const calls = []
  const result = await auditModules(input, args => { calls.push(args); return raw },
    async queries => queries.filter(x => x.package.name === 'vue').map(x => ({ id: 'GHSA-test', name: x.package.name, version: x.version })), folder)
  assert.deepEqual(result.map(x => x.name), ['go.mod', 'broken/package-lock.json', 'frontend/package-lock.json', 'Go-toolchain'])
  assert.ok(result[1].error)
  assert.deepEqual(result[2].vulnerabilities, [{ id: 'GHSA-test', name: 'vue', version: '3.5.0' }])
  assert.equal(calls.length, 1)
  assert.equal(osvBatch({ results: result[2].queries.map(x => x.package.name === 'vue' ? { vulns: [{ id: 'GHSA-test' }] } : {}) }, result[2].queries)[0].name, 'vue')
})
