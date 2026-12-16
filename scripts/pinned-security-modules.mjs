import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { jsonStream } from './security-reports.mjs'

export function moduleQueries(raw) {
  const values = jsonStream(raw), queries = []
  for (const item of values) {
    assert.ok(item.Path && !item.Error && !item.Replace, 'module graph is incomplete or replaced')
    if (item.Main) continue
    assert.match(item.Version, /^v\S+$/)
    queries.push({ package: { name: item.Path, ecosystem: 'Go' }, version: item.Version })
  }
  assert.ok(queries.length > 0, 'empty selected module graph')
  return queries
}

const dependencyFields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']
const packageName = (path, entry) => {
  if (entry.name !== undefined) { assert.ok(typeof entry.name === 'string' && entry.name.length > 0, `${path}: invalid package name`); return entry.name }
  const index = path.lastIndexOf('node_modules/')
  assert.ok(index >= 0 && path.length > index + 13, `${path}: package location is not under node_modules`)
  return path.slice(index + 13)
}

// Production closure of an npm lockfile (lockfileVersion 2/3), using npm's own
// classification: `dev` (including dev+optional) is never installed with
// --omit=dev and is not shipped. `devOptional` is still installed by a default
// production install (npm removes it only when both dev and optional are
// omitted), and `optional`/`peer` packages are installed by default, so they
// stay in the shipped set. A `link` (e.g. a `file:` dependency such as
// vendor/picomatch) takes the classification and version of its target
// folder entry and is queried under the name it is installed as.
export function npmProductionQueries(lockText, manifestText) {
  const lock = JSON.parse(lockText), manifest = JSON.parse(manifestText)
  assert.ok([2, 3].includes(lock.lockfileVersion), 'npm lockfile must use lockfileVersion 2 or 3')
  assert.ok(lock.packages && typeof lock.packages === 'object' && lock.packages[''], 'npm lockfile has no packages section')
  for (const field of dependencyFields) assert.deepEqual(lock.packages[''][field] || {}, manifest[field] || {}, `npm lockfile ${field} differ from package.json`)
  const queries = new Map()
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === '' || !path.includes('node_modules/')) continue
    assert.ok(entry && typeof entry === 'object', `${path}: invalid lockfile entry`)
    let target = entry
    if (entry.link) {
      assert.ok(typeof entry.resolved === 'string' && entry.resolved, `${path}: link without target`)
      target = lock.packages[entry.resolved]
      assert.ok(target && typeof target === 'object' && !target.link, `${path}: link target ${entry.resolved} is missing from the lockfile`)
    }
    if (target.dev === true) continue
    const name = packageName(path, entry)
    assert.ok(typeof target.version === 'string' && /^\d+\.\d+\.\d+\S*$/.test(target.version), `${path}: production package version is missing or not exact`)
    queries.set(`${name}@${target.version}`, { package: { name, ecosystem: 'npm' }, version: target.version })
  }
  for (const name of Object.keys(manifest.dependencies || {})) {
    assert.ok(lock.packages['node_modules/' + name] && lock.packages['node_modules/' + name].dev !== true, `${name}: production dependency is missing or marked dev in the lockfile`)
  }
  assert.ok(queries.size > 0, 'empty npm production dependency set')
  return [...queries.values()].sort((a, b) => a.package.name.localeCompare(b.package.name) || a.version.localeCompare(b.version))
}

export async function auditModules(input, execute, query, directory) {
  const results = []
  for (const item of input.modules) {
    if (item.ecosystem === 'npm') {
      try {
        const queries = npmProductionQueries(readFileSync(join(directory, item.path), 'utf8'), readFileSync(join(directory, item.sum), 'utf8'))
        results.push({ name: item.path, queries, vulnerabilities: await query(queries) })
      } catch { results.push({ name: item.path, error: '同梱するnpm本番依存の一覧またはOSV検査を完全に取得できませんでした。' }) }
      continue
    }
    try {
      const raw = execute(['list', '-mod=readonly', '-modfile=' + join(directory, item.path), '-m', '-json', 'all'], dirname(join(directory, item.path)))
      const queries = moduleQueries(raw)
      results.push({ name: item.path, queries, vulnerabilities: await query(queries) })
    } catch { results.push({ name: item.path, error: '選択中のGo依存graphまたはOSV検査を完全に取得できませんでした。' }) }
  }
  for (const item of input.remoteModules) {
    const name = `${item.module}@${item.version}`
    try {
      const selected = JSON.parse(execute(['mod', 'download', '-json', `${item.module}@${item.version}`], directory))
      assert.ok(selected.Dir && !selected.Error)
      const raw = execute(['list', '-mod=readonly', '-m', '-json', 'all'], selected.Dir)
      const queries = [{ package: { name: item.module, ecosystem: 'Go' }, version: item.version }, ...moduleQueries(raw)]
      results.push({ name, queries, vulnerabilities: await query(queries) })
    } catch { results.push({ name, error: '独立して取得するGo製CIツールの依存graphまたはOSV検査を完全に取得できませんでした。' }) }
  }
  try {
    const queries = [{ package: { name: 'stdlib', ecosystem: 'Go' }, version: input.goVersion }]
    results.push({ name: 'Go-toolchain', queries, vulnerabilities: await query(queries) })
  } catch { results.push({ name: 'Go-toolchain', error: 'Go標準ライブラリの版に対するOSV検査を取得できませんでした。' }) }
  return results
}

export function osvBatch(data, queries) {
  assert.ok(Array.isArray(data.results) && data.results.length === queries.length, 'OSV batch is incomplete')
  return data.results.flatMap((result, i) => {
    assert.ok(!result.next_page_token, 'OSV query was truncated')
    assert.ok(result.vulns === undefined || Array.isArray(result.vulns))
    return (result.vulns || []).map(v => {
      assert.ok(typeof v.id === 'string' && v.id.length > 0 && v.id.length < 200)
      return { id: v.id, name: queries[i].package.name, version: queries[i].version }
    })
  })
}
