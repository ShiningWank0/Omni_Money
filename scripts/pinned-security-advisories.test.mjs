import assert from 'node:assert/strict'
import test from 'node:test'
import { classifyCNA, classifyNVD, combineDecisions, nvdPage, nvdSeverity } from './pinned-security-advisories.mjs'

const source = { product: 'sqlcipher', version: '4.18.0' }
const record = versions => ({ dataType: 'CVE_RECORD', cveMetadata: { cveId: 'CVE-2099-1234', state: 'PUBLISHED' },
  containers: { cna: { affected: [{ product: 'SQLCipher', defaultStatus: 'unaffected', versions }] } } })

test('CNA ranges respect inclusive/exclusive bounds and exact installed versions', () => {
  assert.equal(classifyCNA(record([{ version: '0', lessThan: '4.19.0', versionType: 'semver', status: 'affected' }]), source), 'affected')
  assert.equal(classifyCNA(record([{ version: '0', lessThan: '4.18.0', status: 'affected' }]), source), 'unaffected')
  assert.equal(classifyCNA(record([{ version: '0', lessThanOrEqual: '4.18.0', status: 'affected' }]), source), 'affected')
  assert.equal(classifyCNA(record([{ version: '4.18.0', status: 'affected' }]), source), 'affected')
})

test('unsupported ranges and keyword-only matches require review rather than asserting vulnerability or safety', () => {
  assert.equal(classifyCNA(record([{ version: 'before 5', status: 'affected' }]), source), 'review')
  assert.equal(classifyCNA(record([{ version: '0', lessThan: '5.0', versionType: 'git', status: 'affected' }]), source), 'review')
  const unrelated = record([]); unrelated.containers.cna.affected[0].product = 'Unrelated app using SQL library'
  assert.equal(classifyCNA(unrelated, source), 'review')
  const rejected = record([]); rejected.cveMetadata.state = 'REJECTED'
  assert.equal(classifyCNA(rejected, source), 'unaffected')
})

test('NVD pagination requires valid identities and cannot treat a truncated page as a complete scan', () => {
  assert.deepEqual(nvdPage({ totalResults: 1, startIndex: 0, vulnerabilities: [{ cve: { id: 'CVE-2099-1234' } }] }, 0), ['CVE-2099-1234'])
  for (const value of [{ totalResults: 1, startIndex: 0, vulnerabilities: [] }, { totalResults: 1, startIndex: 1, vulnerabilities: [] },
    { totalResults: 1, startIndex: 0, vulnerabilities: [{ cve: { id: 'invalid' } }] }]) assert.throws(() => nvdPage(value, 0))
})

const sqlite = { name: 'sqlite', product: 'sqlite', names: ['sqlite', 'sqlite3'], cpe: 'sqlite:sqlite', version: '3.55.0' }
const named = (product, versions) => { const value = record(versions); value.containers.cna.affected[0].product = product; return value }
const range = [{ version: '0', lessThanOrEqual: '3.55.0', versionType: 'semver', status: 'affected' }]
const nvd = (...cpeMatch) => ({ configurations: [{ nodes: [{ operator: 'OR', cpeMatch: cpeMatch.map(x => ({ vulnerable: true, ...x })) }] }] })
const cpe = version => `cpe:2.3:a:sqlite:sqlite:${version}:*:*:*:*:*:*:*`
const any = cpe('*')

test('an exactly named product ignores other products but keeps records without a product name for review', () => {
  assert.equal(classifyCNA(named('SQLite', range), sqlite), 'affected')
  assert.equal(classifyCNA(named('SQLite', [{ ...range[0], lessThanOrEqual: undefined, lessThan: '3.55.0' }]), sqlite), 'unaffected')
  for (const product of ['sqlite-mcp', 'sqlite3-ruby', 'LangGraph']) assert.equal(classifyCNA(named(product, range), sqlite), 'unaffected')
  for (const product of ['n/a', '', undefined]) assert.equal(classifyCNA(named(product, range), sqlite), 'review')
  const mixed = named('Example app', range); mixed.containers.cna.affected.push({ product: 'n/a', versions: [] })
  assert.equal(classifyCNA(mixed, sqlite), 'review')
  const missing = named('SQLite', range); delete missing.containers.cna.affected
  assert.equal(classifyCNA(missing, sqlite), 'review')
  assert.throws(() => classifyCNA(missing, source), /affected-version data missing/)
})

test('NVD CPE ranges are evaluated for the bundled SQLite version', () => {
  assert.equal(classifyNVD(nvd({ criteria: any, versionEndExcluding: '3.55.1' }), sqlite), 'affected')
  assert.equal(classifyNVD(nvd({ criteria: any, versionEndExcluding: '3.55.0' }), sqlite), 'unaffected')
  assert.equal(classifyNVD(nvd({ criteria: any, versionStartIncluding: '3.55.0', versionEndIncluding: '3.55.0' }), sqlite), 'affected')
  assert.equal(classifyNVD(nvd({ criteria: any, versionStartExcluding: '3.55.0' }), sqlite), 'unaffected')
  assert.equal(classifyNVD(nvd({ criteria: any }), sqlite), 'affected')
  assert.equal(classifyNVD(nvd({ criteria: cpe('3.55.0') }), sqlite), 'affected')
  assert.equal(classifyNVD(nvd({ criteria: cpe('3.54.1') }), sqlite), 'unaffected')
  assert.equal(classifyNVD(nvd({ criteria: cpe('-') }), sqlite), 'review')
  assert.equal(classifyNVD(nvd({ criteria: 'cpe:2.3:a:example:app:*:*:*:*:*:*:*:*' }), sqlite), 'other')
  assert.equal(classifyNVD(nvd({ criteria: any, vulnerable: false }), sqlite), 'unanalyzed')
  assert.equal(classifyNVD({}, sqlite), 'unanalyzed')
})

test('either source reporting the version as affected is enough, and an unanalyzed CVE follows its publisher', () => {
  assert.equal(combineDecisions('unanalyzed', 'affected'), 'affected')
  assert.equal(combineDecisions('unaffected', 'affected'), 'affected')
  assert.equal(combineDecisions('affected', 'unaffected'), 'affected')
  assert.equal(combineDecisions('unaffected', 'review'), 'unaffected')
  assert.equal(combineDecisions('review', 'unaffected'), 'review')
  assert.equal(combineDecisions('unanalyzed', 'review'), 'review')
  assert.equal(nvdSeverity({ metrics: { cvssMetricV31: [{ type: 'Secondary', cvssData: { baseSeverity: 'LOW' } }, { type: 'Primary', cvssData: { baseSeverity: 'HIGH' } }] } }), 'HIGH')
  assert.equal(nvdSeverity({}), 'UNKNOWN')
})
