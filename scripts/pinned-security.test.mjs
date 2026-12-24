import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { groups, inputFiles, inventory, root } from './pinned-security-inventory.mjs'
import { attempt, expectedNames, get, grypeReport, impactContext, publishReports, releaseUpdates, renderPinned,
  reportEntries, reportSummary, requireCollected, scanAdvisories, scanEnvironment, scanImages, scanTools, trivyReport, validateReport } from './pinned-security.mjs'
import { classify, loadLedger } from './pinned-security-impact.mjs'
import { publish } from './security-issues.mjs'

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'pinned-security-test-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const files = [...inputFiles, 'go.mod', 'go.sum', 'scripts/security-reports.mjs', '.github/workflows/pinned-input-security.yml']
  for (const path of files) {
    mkdirSync(dirname(join(folder, path)), { recursive: true })
    writeFileSync(join(folder, path), readFileSync(join(root, path)))
  }
  return folder
}
const runURL = 'https://github.com/ShiningWank0/Omni_Money/actions/runs/123/attempts/1'
const bot = { login: 'github-actions[bot]' }
// Publication tests must not depend on today's date or on cited line numbers.
const quietImpact = () => ({ ...impactContext(), stale: new Map() })
const finding = { tool: 'pinned-trivy', id: 'CVE-2099-1234', component: 'ubuntu/amd64/openssl', installed: '1.0-1',
  fixed: '', severity: 'LOW', context: 'immutable digest', summary: 'fixture' }

test('inventory includes OS images, both architectures, Go tools and reviewed native versions', () => {
  const input = inventory()
  assert.ok(input.images.some(x => x.name === 'ubuntu/amd64') && input.images.some(x => x.name === 'ubuntu/arm64'))
  for (const tool of ['engine', 'buildx', 'compose']) {
    assert.ok(input.tools.some(x => x.name === `${tool}/x86_64`) && input.tools.some(x => x.name === `${tool}/aarch64`))
  }
  assert.ok(input.native.some(x => x.name === 'openssl'))
  const mac = JSON.parse(readFileSync(new URL('../build/locks/macos.json', import.meta.url), 'utf8')).xcode
  for (const [name, pin] of [['xcode', mac.amd64], ['xcode-arm64', mac.arm64]]) {
    assert.equal(input.native.find(x => x.name === name)?.cpe, `cpe:2.3:a:apple:xcode:${pin.version}:*:*:*:*:*:*:*`)
  }
  assert.ok(input.advisories.some(x => x.name === 'webview2'))
  assert.equal(input.advisories.find(x => x.name === 'sqlite')?.version,
    readFileSync(new URL('../scripts/build-sqlcipher-linux.sh', import.meta.url), 'utf8').match(/SQLCIPHER_SQLITE_VERSION="([^"]+)"/)[1])
  assert.ok(input.modules.some(x => /gosec/.test(x.path)))
  assert.ok(input.remoteModules.some(x => x.module === 'golang.org/x/vuln') || input.modules.some(x => /govulncheck/.test(x.path)))
  assert.equal(new Set(input.images.map(x => x.name)).size, input.images.length)
})

test('source version mismatches and newly unregistered locks fail inventory validation', t => {
  const folder = fixture(t)
  const initial = inventory(folder)
  const path = join(folder, 'scripts/build-openssl-windows.sh')
  const original = readFileSync(path, 'utf8')
  writeFileSync(path, original.replace(/OPENSSL_VERSION="[^"]+"/, 'OPENSSL_VERSION="0.0.0"'))
  assert.throws(() => inventory(folder), /source versions disagree/)
  writeFileSync(path, original)
  assert.equal(inventory(folder).identity, initial.identity)
  writeFileSync(join(folder, 'build/locks/new-tool.json'), '{"schema":1}')
  assert.throws(() => inventory(folder), /unregistered fixed input/)
})

test('the SQLite version recorded for SQLCipher must be present and equal in every build script', t => {
  const folder = fixture(t)
  const path = join(folder, 'scripts/build-sqlcipher-darwin.sh')
  const original = readFileSync(path, 'utf8')
  for (const value of ['SQLCIPHER_SQLITE_VERSION="3.0.0"', '']) {
    writeFileSync(path, original.replace(/SQLCIPHER_SQLITE_VERSION="[^"]+"/, value))
    assert.throws(() => inventory(folder), /SQLCIPHER_SQLITE_VERSION/)
  }
  for (const os of ['linux', 'darwin', 'windows']) {
    assert.match(readFileSync(join(folder, `scripts/build-sqlcipher-${os}.sh`), 'utf8'), /sqlite_version="\$\(cat "\$source_dir\/VERSION"\)"/)
  }
})

test('SQLite CVEs are collected from NVD and the publisher, and reach the SQLCipher role as P1', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'sqlite-advisories-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const source = { name: 'sqlite', version: '3.55.0', keyword: 'SQLite', product: 'sqlite', names: ['sqlite', 'sqlite3'], cpe: 'sqlite:sqlite' }
  const cpe = name => [{ nodes: [{ cpeMatch: [{ vulnerable: true, criteria: `cpe:2.3:a:${name}:*:*:*:*:*:*:*:*` }] }] }]
  const items = [{ id: 'CVE-2099-0001' }, { id: 'CVE-2099-0002', configurations: cpe('example:app') }, { id: 'CVE-2099-0003', configurations: cpe('sqlite:sqlite') }, { id: 'CVE-2099-0004' }]
  const affected = { 'CVE-2099-0001': [{ product: 'SQLite', defaultStatus: 'unaffected', versions: [{ version: '0', lessThanOrEqual: '3.55.0', status: 'affected' }] }],
    'CVE-2099-0003': [{ product: 'n/a' }], 'CVE-2099-0004': [{ product: 'n/a' }] }
  let failures = 1
  const requested = []
  const isNVD = url => new URL(url).hostname === 'services.nvd.nist.gov'
  const download = async url => {
    if (isNVD(url)) return JSON.stringify({ totalResults: items.length, startIndex: 0, vulnerabilities: items.map(cve => ({ cve })) })
    const id = url.split('/').at(-1); requested.push(id)
    if (failures-- > 0) throw new Error('temporary failure')
    return JSON.stringify({ dataType: 'CVE_RECORD', cveMetadata: { cveId: id, state: 'PUBLISHED' }, containers: { cna: { affected: affected[id] } } })
  }
  const result = await scanAdvisories(source, folder, download, 0)
  assert.deepEqual(result.findings.map(x => x.id), ['CVE-2099-0001', 'CVE-2099-0003'])
  assert.equal(result.reviews.length, 1); assert.match(result.reviews[0], /^CVE-2099-0004:/)
  assert.ok(!requested.includes('CVE-2099-0002'))
  const classified = classify([{ group: 'native', results: [{ name: 'advisories/sqlite', status: 'findings', ...result }] }], { ledger: loadLedger(root) })
  assert.equal(classified.entries.length, 1)
  const [entry] = classified.entries
  assert.deepEqual([entry.environment, entry.source, entry.tier, entry.decision, entry.route], ['sqlcipher', 'sqlite', 'P1', 'notify', 'individual'])
  await assert.rejects(scanAdvisories(source, folder, async url => { if (isNVD(url)) return download(url); throw new Error('down') }, 0), /down/)
})

test('Docker buildx and compose accept repository-owned GHCR fixed archives and reject mismatched URLs', t => {
  const folder = fixture(t)
  const path = join(folder, 'build/locks/docker.json')
  const lock = JSON.parse(readFileSync(path, 'utf8'))
  const digest = 'a'.repeat(64), sha = 'b'.repeat(64)
  for (const tool of ['buildx', 'compose']) {
    lock.platforms.x86_64[tool] = {
      artifact: `ghcr.io/shiningwank0/omni_money-ci-${tool}@sha256:${digest}`,
      url: `https://ghcr.io/v2/shiningwank0/omni_money-ci-${tool}/blobs/sha256:${sha}`,
      sha256: sha,
    }
  }
  writeFileSync(path, JSON.stringify(lock, null, 2))
  const input = inventory(folder)
  assert.equal(input.tools.find(x => x.name === 'buildx/x86_64')?.sha256, sha)
  assert.equal(input.tools.find(x => x.name === 'compose/x86_64')?.sha256, sha)
  lock.platforms.x86_64.buildx.url = `https://ghcr.io/v2/shiningwank0/omni_money-ci-engine/blobs/sha256:${sha}`
  writeFileSync(path, JSON.stringify(lock, null, 2))
  assert.throws(() => inventory(folder))
})

test('the temporary picomatch patch is watched until an official replacement can be reviewed', t => {
  const folder = fixture(t), before = inventory(folder).identity
  mkdirSync(join(folder, 'scripts/security-patches'), { recursive: true })
  writeFileSync(join(folder, 'scripts/security-patches/picomatch.json'), JSON.stringify({ schema: 1, name: 'picomatch', version: '4.0.7', trackingIssue: 348 }))
  const input = inventory(folder), source = input.sources.find(x => x.name === 'picomatch')
  assert.notEqual(input.identity, before)
  assert.equal(source.trackingIssue, 348)
  assert.deepEqual(releaseUpdates([{ tag_name: '4.0.7' }], source), [])
  assert.match(releaseUpdates([{ tag_name: '4.0.8' }], source)[0].summary, /Issue #348/)
})

test('a newly added tool module is discovered automatically and requires its checksum file', t => {
  const folder = fixture(t), path = 'scripts/securitytools/new/go.mod'
  mkdirSync(dirname(join(folder, path)), { recursive: true })
  writeFileSync(join(folder, path), 'module example.org/tool\n\ngo 1.27.4\n')
  assert.throws(() => inventory(folder), /checksum file missing/)
  writeFileSync(join(folder, path.replace('.mod', '.sum')), '')
  assert.ok(inventory(folder).modules.some(x => x.path === path))
})

test('new Dockerfile base images are automatically inventoried and moving tags are rejected', t => {
  const folder = fixture(t), path = join(folder, 'Dockerfile'), original = readFileSync(path, 'utf8')
  const initial = inventory(folder).images.length
  writeFileSync(path, original + `\nFROM example.com/tool@sha256:${'a'.repeat(64)} AS audit-tool\n`)
  assert.equal(inventory(folder).images.length, initial + 2)
  writeFileSync(path, original + '\nFROM example.com/tool:latest AS audit-tool\n')
  assert.throws(() => inventory(folder))
})

test('Trivy retains low severity and unfixed CVEs, and rejects absent binary/OS inventories', () => {
  const raw = { SchemaVersion: 2, Metadata: { OS: { Family: 'ubuntu' } }, Results: [{ Type: 'ubuntu', Packages: [{ Name: 'openssl' }],
    Vulnerabilities: [{ VulnerabilityID: finding.id, PkgName: 'openssl', InstalledVersion: '1.0-1', Severity: 'LOW' }] }] }
  const values = trivyReport(raw, { name: 'ubuntu/amd64', ref: 'digest' }, 'image')
  assert.equal(values[0].severity, 'LOW'); assert.equal(values[0].fixed, '')
  assert.throws(() => trivyReport({ ...raw, Results: [] }, { name: 'ubuntu/amd64' }, 'image'), /inventory/)
  assert.throws(() => trivyReport(raw, { name: 'tool' }, 'rootfs'), /Go binary/)
  assert.throws(() => trivyReport({ ...raw, Metadata: {} }, { name: 'ubuntu/amd64' }, 'image'), /OS inventory/)
})

test('static tool scans enable binary analysis and fail on missing inventories without executing payloads', async t => {
  const folder = fixture(t), calls = []
  const input = { tools: [{ name: 'complete' }, { name: 'empty' }, { name: 'not-go' }] }
  const result = await scanTools(input, (program, args) => {
    calls.push({ program, args })
    const name = args.at(-1).split('/').at(-1)
    const raw = { SchemaVersion: 2 }
    if (name !== 'empty') raw.Results = [{ Type: name === 'complete' ? 'gobinary' : 'gomod', Packages: [{}],
      Vulnerabilities: [{ VulnerabilityID: finding.id, PkgName: 'stdlib', InstalledVersion: '1.0', Severity: 'LOW' }] }]
    writeFileSync(args[args.indexOf('--output') + 1], JSON.stringify(raw))
  }, folder, folder, async (item, work, folderName) => {
    assert.equal(folderName, 'audit-' + item.name)
    const path = join(work, item.name); mkdirSync(path); return path
  })
  assert.deepEqual(result.map(x => x.status), ['findings', 'error', 'error'])
  assert.equal(result[0].findings[0].id, finding.id)
  assert.ok(calls.every(x => x.program === 'trivy' && x.args[0] === 'rootfs'))
  assert.ok(calls.every(x => x.args.includes('--list-all-pkgs') && x.args.includes('/dev/null')))
  assert.ok(input.tools.every(x => !existsSync(join(folder, x.name))))
})

test('Grype matches retain installed package revisions and reject incomplete results', () => {
  const raw = { source: { type: 'cyclonedx-json' }, descriptor: { name: 'grype' }, matches: [{
    artifact: { name: 'openssl', version: '1.0', locations: [{ path: 'msys2/pkg' }] }, vulnerability: { id: finding.id, severity: 'High', fix: { versions: ['1.1'] } },
  }] }
  const result = grypeReport(raw, 'msys2', new Map([['msys2/pkg', { name: 'pkg', installed: '1.0-2' }]]))
  assert.equal(result[0].installed, '1.0-2'); assert.equal(result[0].component, 'msys2/pkg')
  assert.throws(() => grypeReport({ matches: [] }, 'msys2'), /incomplete/)
})

test('every target is attempted even when another image fails', async t => {
  t.mock.method(console, 'error', () => {})
  const folder = fixture(t), calls = []
  const result = await scanImages({ images: [{ name: 'one', ref: 'a' }, { name: 'two', ref: 'b' }] }, (_, args) => {
    calls.push(args.at(-1))
    if (args.at(-1) === 'a') throw new Error('scan failure')
    writeFileSync(args[args.indexOf('--output') + 1], JSON.stringify({ SchemaVersion: 2, Results: [{ Type: 'gobinary', Packages: [{}] }] }))
  }, folder)
  assert.deepEqual(calls, ['a', 'b']); assert.equal(result[0].status, 'error'); assert.equal(result[1].status, 'clean')
})

test('release notices preserve OpenSSL patch-series selection and distinguish newer versions from CVEs', () => {
  const source = { name: 'openssl', version: '3.5.9', pattern: '^openssl-(3\\.5\\.[0-9]+)$' }
  const releases = [{ tag_name: 'openssl-4.1.1' }, { tag_name: 'openssl-3.5.10' }, { tag_name: 'openssl-3.5.11', prerelease: true }]
  assert.equal(releaseUpdates(releases, source)[0].latest, '3.5.10')
  assert.deepEqual(releaseUpdates([{ tag_name: 'openssl-3.5.9' }], source), [])
  assert.throws(() => releaseUpdates([], source), /empty/)
})

test('Docker Engine release notices follow moby/moby docker-v tags, not legacy v or module tags', () => {
  const source = inventory().sources.find(x => x.name === 'engine')
  const releases = [{ tag_name: 'v25.0.99' }, { tag_name: 'api/v1.99.0' }, { tag_name: 'client/v9.9.9' },
    { tag_name: 'docker-v99.0.0-rc.1', prerelease: true }, { tag_name: `docker-v${source.version}` }, { tag_name: 'docker-v99.0.1' }]
  assert.equal(releaseUpdates(releases, source)[0].latest, '99.0.1')
  assert.deepEqual(releaseUpdates(releases.slice(0, 5), source), [])
})

test('a clean report cannot omit targets, findings, coverage gaps, reviews or input identity', () => {
  const input = inventory(), group = 'images'
  const report = { schema: 1, group, inputIdentity: input.identity, results: expectedNames(input, group).map(name => ({ name, status: 'clean', findings: [] })) }
  validateReport(report, input, group)
  for (const mutate of [r => r.results.pop(), r => r.inputIdentity = 'wrong', r => r.results[0].findings.push(finding),
    r => r.results[0].gaps = ['unknown'], r => r.results[0].reviews = ['needs review']]) {
    const changed = structuredClone(report); mutate(changed)
    assert.throws(() => validateReport(changed, input, group))
  }
})

test('notification collection preserves vulnerabilities and partial coverage without claiming clean results', () => {
  const report = { group: 'fixture', results: [{ name: 'tool', status: 'findings', findings: [finding] },
    { name: 'msys2', status: 'partial', findings: [], gaps: ['unmapped'], reviews: ['CNA range unknown'],
      updates: [{ name: 'tool', installed: '1', latest: '2', summary: 'new version' }] }] }
  requireCollected(report)
  assert.equal(report.results[0].status, 'findings')
  assert.equal(report.results[1].status, 'partial')
  assert.deepEqual(reportEntries([report]).map(x => x.data.kind).sort(), ['coverage', 'review', 'update', 'vulnerability'])
  const summary = reportSummary(report)
  assert.match(summary, /job成功は脆弱性なしを意味しません/)
  assert.match(summary, /\| tool \| findings \| 1 \| 0 \| 0 \| 0 \|/)
  assert.match(summary, /\| msys2 \| partial \| 0 \| 1 \| 1 \| 1 \|/)
  assert.throws(() => requireCollected({ results: [...report.results, { status: 'error', findings: [] }] }), /collection failed/)
})

test('vulnerabilities, updates, coverage gaps and scanner errors use distinct stable issue identities', async () => {
  const failed = await attempt('failed', () => { throw new Error('fixture') })
  const reports = [{ group: 'images', results: [failed, { name: 'image', status: 'partial', findings: [finding], gaps: ['unmapped'], reviews: ['unknown CNA range'],
    updates: [{ name: 'tool', installed: '1.0', latest: '1.1', summary: 'new version' }] }] }]
  const entries = reportEntries(reports)
  assert.deepEqual(entries.map(x => x.data.kind).sort(), ['coverage', 'review', 'scan-error', 'update', 'vulnerability'])
  assert.deepEqual(reportEntries(structuredClone(reports)), entries)
  assert.equal(new Set(entries.map(x => x.key)).size, 5)
})

test('rendered upstream data cannot inject mentions, links or workflow content into issues', () => {
  const entries = reportEntries([{ group: 'native', results: [{ name: 'msys2', status: 'partial', findings: [], gaps: ['@everyone [x](https://evil.invalid) <script>\nline'] }] }])
  const view = renderPinned(entries[0], runURL)
  assert.ok(!view.body.includes('@everyone')); assert.ok(!view.body.includes('<script>')); assert.ok(!view.body.includes('[x]('))
  assert.ok(view.body.includes(view.marker) && view.body.includes(view.revision))
})

test('publisher cannot write from PRs, a fork, a feature branch or an unapproved event', async () => {
  const base = { GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'ShiningWank0/Omni_Money' }
  for (const patch of [{ GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_REF: 'refs/heads/feature' }, { GITHUB_REPOSITORY: 'attacker/fork' }]) {
    let calls = 0
    await assert.rejects(publishReports({ ...base, ...patch }, () => { calls++; return () => {} }), /requires/)
    assert.equal(calls, 0)
  }
})

test('failed artifact download completes monitoring after separate error issues are delivered', async () => {
  const writes = []
  const api = async (method, path, body) => { if (method === 'GET') return []; writes.push({ path, body }); return {} }
  const result = await publishReports({ GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'ShiningWank0/Omni_Money',
    GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 'fixture', PINNED_TEST_OUTCOME: 'success', PINNED_REPORT_DOWNLOAD_OUTCOME: 'failure' }, () => api,
    inventory, quietImpact, '2026-12-17')
  assert.equal(result.deferred, 0)
  assert.equal(writes.length, groups.length)
  assert.ok(writes.every(x => x.path === 'issues' && x.body.title.includes('検査エラー')))
})

test('unchanged closed issues stay quiet; changed advisories create a new issue without reopening', async () => {
  const entry = reportEntries([{ group: 'images', results: [{ name: 'image', status: 'findings', findings: [finding] }] }])[0]
  const view = renderPinned(entry, runURL), writes = []
  const api = async (method, path, body) => {
    if (method === 'GET' && path.startsWith('issues?')) return [{ number: 7, state: 'closed', user: bot, body: view.body }]
    if (method === 'GET') return []
    writes.push({ method, path, body }); return {}
  }
  assert.equal((await publish(api, [entry], runURL, renderPinned, { respectClosed: true })).unchanged, 1)
  assert.equal(writes.length, 0)
  const changed = { ...entry, digest: 'changed' }
  await publish(api, [changed], runURL, renderPinned, { respectClosed: true })
  assert.equal(writes.length, 1); assert.equal(writes[0].path, 'issues'); assert.ok(writes[0].body.body.includes('#7'))
})

test('download authorization is restricted to the GitHub API and non-HTTPS is rejected', async () => {
  const calls = [], fetcher = async (url, options) => {
    calls.push(options.headers)
    return { ok: true, url, body: [new Uint8Array([123, 125])] }
  }
  await get('https://api.github.com/repos/owner/repo/releases', { GITHUB_TOKEN: 'token' }, fetcher)
  await get('https://example.org/advisory', { GITHUB_TOKEN: 'token' }, fetcher)
  assert.equal(calls[0].Authorization, 'Bearer token'); assert.equal(calls[1].Authorization, undefined)
  await assert.rejects(get('http://example.org', {}, fetcher))
})

test('GHCR credentials are private and never supplied globally to other registries', t => {
  const folder = fixture(t)
  const env = scanEnvironment(folder, { GITHUB_ACTOR: 'fixture', GITHUB_TOKEN: 'secret', TRIVY_USERNAME: 'wrong', TRIVY_PASSWORD: 'wrong' })
  assert.equal(env.TRIVY_USERNAME, undefined); assert.equal(env.TRIVY_PASSWORD, undefined)
  const path = join(env.DOCKER_CONFIG, 'config.json'), config = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(Object.keys(config.auths), ['ghcr.io'])
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(Buffer.from(config.auths['ghcr.io'].auth, 'base64').toString(), 'fixture:secret')
})

test('inventory failures themselves create an issue instead of preventing notification', async () => {
  const writes = []
  const api = async (method, path, body) => { if (method === 'GET') return []; writes.push({ path, body }); return {} }
  await publishReports({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'ShiningWank0/Omni_Money',
    GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 'fixture', PINNED_TEST_OUTCOME: 'success' }, () => api, () => { throw new Error('unregistered input') })
  assert.equal(writes.length, 1); assert.ok(writes[0].body.title.includes('inventory/configuration'))
})

test('failed validation does not silence notification of an unexecuted security scan', async () => {
  const writes = []
  const api = async (method, path, body) => { if (method === 'GET') return []; writes.push({ path, body }); return {} }
  await publishReports({ GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'ShiningWank0/Omni_Money',
    GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 'fixture', PINNED_TEST_OUTCOME: 'failure' }, () => api)
  assert.equal(writes.length, 1); assert.ok(writes[0].body.title.includes('workflow/validation'))
})

test('failed validation also reports raw test failures and skipped matrices', async () => {
  const writes = []
  const api = async (method, path, body) => {
    if (method === 'GET' && path.startsWith('actions/')) return { total_count: 1, jobs: [{ id: 1,
      name: 'Validate pinned input monitoring', status: 'completed', conclusion: 'success', steps: [
        { name: 'Test detection, incomplete reports and issue publication boundaries', number: 4, conclusion: 'failure' },
      ] }] }
    if (method === 'GET') return []
    writes.push({ path, body }); return {}
  }
  const result = await publishReports({ GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'ShiningWank0/Omni_Money',
    GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 'fixture', PINNED_TEST_OUTCOME: 'failure', PINNED_REPORT_DOWNLOAD_OUTCOME: 'success',
    CI_MONITOR_REPORT_JOB: 'notify', CI_MONITOR_NEEDS_JSON: JSON.stringify({ tests: { result: 'success' }, scan: { result: 'skipped' } }) }, () => api)
  assert.equal(result.created, 6)
  assert.ok(writes.some(write => write.body.body.includes('incomplete reports and issue publication boundaries')))
  for (const group of groups) assert.ok(writes.some(write => write.body.body.includes(`Collect saved input advisories (${group})`)))
  assert.ok(writes.every(write => write.body.title.startsWith('[Bot]')))
})

test('job API collection failures are reported and publication failures remain fatal', async () => {
  const writes = [], env = { GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'ShiningWank0/Omni_Money',
    GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 'fixture', PINNED_TEST_OUTCOME: 'failure',
    CI_MONITOR_REPORT_JOB: 'notify', CI_MONITOR_NEEDS_JSON: '{}' }
  const api = async (method, path, body) => {
    if (path.startsWith('actions/')) throw new Error('job API unavailable')
    if (method === 'GET') return []
    writes.push({ path, body }); return {}
  }
  await publishReports(env, () => api)
  assert.equal(writes.length, 2)
  assert.ok(writes.some(write => write.body.title.includes('結果取得エラー')))
  await assert.rejects(publishReports(env, () => async (method, path, body) => {
    if (method === 'POST') throw new Error('publication unavailable')
    return api(method, path, body)
  }), /publication unavailable/)
})

test('notification job owns write permission; scanning never executes archived programs with that token', () => {
  const workflow = readFileSync(join(root, '.github/workflows/pinned-input-security.yml'), 'utf8')
  const scan = workflow.slice(workflow.indexOf('\n  scan:'), workflow.indexOf('\n  notify:'))
  const notify = workflow.slice(workflow.indexOf('\n  notify:'))
  assert.ok(scan.includes('packages: read')); assert.ok(!scan.includes(': write'))
  assert.ok(notify.includes('issues: write') && !notify.includes('packages: write'))
  assert.ok(notify.includes('needs.tests.result') && notify.includes("github.ref == 'refs/heads/main'"))
  assert.ok(!workflow.includes('pull_request_target'))
  assert.ok(notify.includes('node scripts/pinned-security.mjs publish'))
  assert.equal((workflow.match(/ref: \$\{\{ github.sha \}\}/g) || []).length, 3)
})

test('an invalid impact ledger is reported and does not silently judge vulnerabilities', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'pinned-impact-publish-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const input = inventory()
  const cwd = process.cwd(); process.chdir(folder); t.after(() => process.chdir(cwd))
  mkdirSync('security-reports')
  for (const group of groups) writeFileSync(`security-reports/pinned-${group}.json`, JSON.stringify({ schema: 1, group, inputIdentity: input.identity,
    results: expectedNames(input, group).map(name => name === 'msys2' ? { name, status: 'findings', findings: [{ ...finding, tool: 'pinned-grype', component: 'msys2/libssh2', severity: 'High' }] }
      : { name, status: 'clean', findings: [] }) }))
  const writes = []
  const api = async (method, path, body) => { if (method === 'GET') return []; writes.push({ method, path, body }); return {} }
  const env = { GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'ShiningWank0/Omni_Money', GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 'fixture', PINNED_TEST_OUTCOME: 'success', PINNED_REPORT_DOWNLOAD_OUTCOME: 'success' }
  await publishReports(env, () => api, () => input, () => { throw new Error('broken ledger') })
  assert.equal(writes.length, 1); assert.match(writes[0].body.title, /impact\/ledger/)
  writes.length = 0
  const result = await publishReports(env, () => api, () => input, quietImpact, '2026-12-17')
  assert.deepEqual(writes.map(x => x.body.title).sort(), ['[Bot][Security: まとめ] 固定入力 msys2', '[Bot][Security: 脆弱性 P3] msys2 / libssh2'])
  assert.equal(result.summariesCreated, 1)
})

test('Trivy source package names are kept when provided and validated as an optional field', () => {
  const raw = { SchemaVersion: 2, Metadata: { OS: { Family: 'alpine' } }, Results: [{ Type: 'alpine', Packages: [
    { ID: 'busybox@1.37.0-r30', Name: 'busybox', SrcName: 'busybox' }, { ID: 'ssl_client@1.37.0-r30', Name: 'ssl_client', SrcName: 'busybox' },
    { ID: 'zlib@1.3', Name: 'zlib' }], Vulnerabilities: [
    { VulnerabilityID: 'CVE-2026-38754', PkgID: 'ssl_client@1.37.0-r30', PkgName: 'ssl_client', InstalledVersion: '1.37.0-r30', Severity: 'HIGH' },
    { VulnerabilityID: 'CVE-2099-1', PkgName: 'zlib', InstalledVersion: '1.3', Severity: 'LOW' }] }] }
  const values = trivyReport(raw, { name: 'alpine-runtime/amd64', ref: 'digest' }, 'image')
  assert.equal(values[0].source, 'busybox'); assert.equal(values[0].component, 'alpine-runtime/amd64/alpine/ssl_client')
  assert.ok(!('source' in values[1]), 'findings without a source name keep their previous shape')
  const input = inventory(), group = 'images'
  const report = { schema: 1, group, inputIdentity: input.identity, results: expectedNames(input, group).map(name => ({ name, status: 'clean', findings: [] })) }
  Object.assign(report.results[0], { status: 'findings', findings: [values[0], values[1]] })
  validateReport(report, input, group)
  for (const source of ['', 'x'.repeat(201), 7]) {
    const changed = structuredClone(report); changed.results[0].findings[0].source = source
    assert.throws(() => validateReport(changed, input, group))
  }
})

test('a target or job that completes again notes recovery once on its open error issue, and a recurrence is recorded again', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'pinned-recovery-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const input = inventory()
  const cwd = process.cwd(); process.chdir(folder); t.after(() => process.chdir(cwd))
  mkdirSync('security-reports')
  for (const group of groups) writeFileSync(`security-reports/pinned-${group}.json`, JSON.stringify({ schema: 1, group, inputIdentity: input.identity,
    results: expectedNames(input, group).map(name => ({ name, status: 'clean', findings: [] })) }))
  const failed = reportEntries([{ group: 'images', results: [{ name: 'ubuntu/arm64', status: 'error', findings: [], error: 'fixture' }] }])[0]
  const issues = [{ number: 14, state: 'open', user: bot, title: 'error', body: renderPinned(failed, runURL).body },
    { number: 15, state: 'closed', user: bot, title: 'other', body: renderPinned(reportEntries([{ group: 'images', results: [{ name: 'ubuntu/amd64', status: 'error', findings: [] }] }])[0], runURL).body }]
  const comments = new Map()
  const api = async (method, path, body) => {
    if (method === 'GET' && path.startsWith('issues?')) return Number(new URL(`https://x.test/${path}`).searchParams.get('page')) > 1 ? [] : structuredClone(issues)
    if (method === 'GET') return structuredClone(comments.get(Number(path.match(/^issues\/(\d+)\/comments/)?.[1])) || [])
    assert.match(path, /^issues\/14\/comments$/, 'only the open error issue is written')
    comments.set(14, [...comments.get(14) || [], { user: bot, body: body.body }]); return {}
  }
  const env = { GITHUB_EVENT_NAME: 'schedule', GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'ShiningWank0/Omni_Money', GITHUB_RUN_ID: '124',
    GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 'fixture', PINNED_TEST_OUTCOME: 'success', PINNED_REPORT_DOWNLOAD_OUTCOME: 'success' }
  const first = await publishReports(env, () => api, () => input, quietImpact, '2026-12-17')
  assert.equal(first.recovered, 1); assert.equal(comments.get(14).length, 1)
  assert.match(comments.get(14)[0].body, /回復しました（\[検査ログ\]\(https:\/\/github\.com\/ShiningWank0\/Omni_Money\/actions\/runs\/124\/attempts\/1\)）/)
  await publishReports(env, () => api, () => input, quietImpact, '2026-12-17')
  assert.equal(comments.get(14).length, 1, 'the recovery is noted once')
  await publish(api, [failed], runURL, renderPinned, { respectClosed: true, deferOverflow: true, scope: 'pinned-inputs' })
  assert.match(comments.get(14).at(-1).body, /^検査結果に変更があります/, 'the same error after a recovery is recorded again')
  await publishReports(env, () => api, () => input, quietImpact, '2026-12-17')
  assert.equal(comments.get(14).filter(x => x.body.includes('回復しました')).length, 2)
  assert.equal(issues.every(x => x.state === (x.number === 15 ? 'closed' : 'open')), true, 'nothing is closed or reopened')
})
