import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { analyzeReports, expectedNames, renderPinned } from './pinned-security.mjs'
import { inventory, root } from './pinned-security-inventory.mjs'
import { absenceThreshold, aliasesFor, classify, environmentFor, headerOrDataDefect, individualEntry, isLegacyPinned, judge, ledgerPath,
  loadLedger, loadProfiles, movedEvidence, nextState, oldKey, publishSummaries, readState, renderImpact, renderSummary, reviewEntries, staleEvidence, summaryMarker,
  usableFixed, validateLedger } from './pinned-security-impact.mjs'
import { publish } from './security-issues.mjs'

const runURL = 'https://github.com/ShiningWank0/Omni_Money/actions/runs/123/attempts/1'
const bot = { login: 'github-actions[bot]' }
const evidence = [{ file: 'Dockerfile', line: 1, text: 'FROM' }]
const base = { reason: 'fixture role', evidence, review: '2027-06-16' }
const ledger = { schema: 1, reviewed: '2026-12-16', environments: [
  { id: 'ubuntu/amd64', results: ['images/ubuntu/amd64'], tier: 'P3', sensitive: false, fix: { kind: 'package' },
    profile: { path: 'build/security/package-profiles/ubuntu-amd64.json', pin: { file: 'build/locks/linux-environments.json', pointer: '/environments/ubuntu/image' } },
    ...base, exceptions: [
      { id: 'glibc', match: ['glibc', 'libc6*'], tier: 'P2', ...base },
      { id: 'curl', match: ['curl', 'libcurl*'], sensitive: true, ...base },
    ] },
  { id: 'ubuntu/arm64', results: ['images/ubuntu/arm64'], tier: 'P3', sensitive: false, fix: { kind: 'package' },
    profile: { path: 'build/security/package-profiles/ubuntu-arm64.json', pin: { file: 'build/locks/linux-environments.json', pointer: '/environments/ubuntu/image' } },
    ...base, exceptions: [] },
  { id: 'buildx', results: ['tools/buildx/*'], tier: 'P2', sensitive: false, fix: { kind: 'release', source: 'updates/buildx' }, ...base, exceptions: [] },
  { id: 'grype', results: ['tools/grype/*'], tier: 'P3', sensitive: false, fix: { kind: 'release', source: 'updates/grype' }, ...base, exceptions: [] },
  { id: 'runtime', results: ['images/alpine-runtime/*'], tier: 'P1', sensitive: false, fix: { kind: 'package' }, ...base, exceptions: [] },
  { id: 'msys2', results: ['native/msys2'], tier: 'P3', sensitive: true, fix: { kind: 'package' }, ...base,
    exceptions: [{ id: 'runtime', match: ['mingw-w64-ucrt-x86_64-libgcc'], tier: 'P1', sensitive: false, ...base }] },
  { id: 'strict', results: ['images/strict/*'], tier: null, sensitive: false, fix: { kind: 'none' }, ...base,
    exceptions: [{ id: 'known', match: ['known'], tier: 'P3', ...base }] },
] }
const finding = (component, values = {}) => ({ tool: 'pinned-trivy', id: 'CVE-2099-1', component, installed: '1.0-1', fixed: '',
  severity: 'MEDIUM', context: 'ghcr.io/example@sha256:1; linux/amd64', summary: 'fixture', ...values })
const report = (group, results) => ({ group, results: results.map(([name, findings, extra = {}]) => ({ name, status: findings.length ? 'findings' : 'clean', findings, ...extra })) })
const byKey = (classified, env, source) => classified.entries.find(x => x.environment === env && x.source === source)
const profileMap = packages => new Map([['ubuntu/amd64', { status: 'ok', packages: new Map(Object.entries(packages)) }]])

test('the repository ledger validates and covers every inventoried scan target exactly once', () => {
  const actual = loadLedger(root)
  const input = inventory()
  for (const group of ['images', 'tools', 'native', 'modules']) for (const name of expectedNames(input, group)) {
    if (name.startsWith('updates/')) continue
    assert.ok(environmentFor(actual, `${group}/${name}`), `${group}/${name} has no role in ${ledgerPath}`)
  }
  for (const env of actual.environments) for (const item of [env, ...env.exceptions]) {
    assert.ok(item.review > actual.reviewed, `${env.id}: review deadline must be after the review`)
  }
})

test('ledger validation rejects claimed P4, missing evidence and ambiguous rules; moved citations become review notices', t => {
  const mutate = change => { const copy = structuredClone(ledger); change(copy); return copy }
  assert.doesNotThrow(() => validateLedger(ledger))
  for (const [change, message] of [
    [x => { x.environments[0].tier = 'P4' }, /tier/],
    [x => { x.environments[0].evidence = [] }, /evidence/],
    [x => { x.environments[0].review = '2027-13-01' }, /review/],
    [x => { x.environments[1].fix = { kind: 'release' } }, /updates/],
    [x => { x.environments[0].exceptions[0].tier = undefined }, /tier or sensitive/],
    [x => { x.environments.push(structuredClone(x.environments[1])) }, /duplicate/],
    [x => { x.environments[0].evidence[0].file = '../secret' }, /repository-relative/],
  ]) assert.throws(() => validateLedger(mutate(change)), message)
  const folder = mkdtempSync(join(tmpdir(), 'impact-ledger-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  writeFileSync(join(folder, 'Dockerfile'), 'COPY only\n')
  const stale = staleEvidence(ledger, folder)
  assert.deepEqual(stale.get('ubuntu/amd64'), ['Dockerfile:1'])
  const notices = reviewEntries(ledger, '2026-12-17', stale)
  assert.equal(notices.length, ledger.environments.length + ledger.environments.reduce((n, env) => n + env.exceptions.length, 0))
  assert.match(notices[0].data.detail, /記録した記述が見つかりません/)
  assert.equal(staleEvidence(structuredClone(ledger), folder).size, ledger.environments.length + ledger.environments.reduce((n, env) => n + env.exceptions.length, 0))
  const first = ledger.environments[0].evidence[0]
  writeFileSync(join(folder, first.file), `inserted line\n${first.text}\n`)
  assert.equal(staleEvidence(ledger, folder).has(ledger.environments[0].id), false, 'a recorded text that only moved is not stale')
  assert.deepEqual(movedEvidence(ledger, folder).find(x => x.text === first.text), { file: first.file, line: first.line, now: 2, text: first.text })
  const overlapping = mutate(x => { x.environments.push({ ...structuredClone(x.environments[1]), id: 'other', results: ['tools/*'] }) })
  assert.throws(() => environmentFor(overlapping, 'tools/buildx/x86_64'), /more than one/)
})

test('decision table follows the product path, never the number of findings', () => {
  const notify = values => judge({ sensitive: false, unregistered: false, high: false, unrated: false, fix: false, ...values }).decision
  assert.equal(notify({ tier: 'P1' }), 'notify')
  assert.equal(notify({ tier: 'P2' }), 'summary')
  for (const flag of ['high', 'unrated', 'fix']) assert.equal(notify({ tier: 'P2', [flag]: true }), 'notify')
  assert.equal(notify({ tier: 'P3', high: true }), 'summary')
  assert.equal(notify({ tier: 'P3', unrated: true, sensitive: true }), 'summary', 'unrated is High only for P1 and P2')
  assert.equal(notify({ tier: 'P3', high: true, sensitive: true }), 'notify')
  assert.equal(notify({ tier: 'P3', fix: true }), 'notify')
  assert.equal(notify({ tier: 'P4', high: true, fix: true }), 'record')
  assert.equal(notify({ tier: 'P2', unregistered: true }), 'notify')
  const many = Array.from({ length: 500 }, (_, index) => finding('ubuntu/amd64/ubuntu/webkit', { id: `CVE-2099-${index}`, severity: 'HIGH' }))
  const classified = classify([report('images', [['ubuntu/amd64', many]])], { ledger })
  assert.equal(byKey(classified, 'ubuntu/amd64', 'webkit').decision, 'summary', 'volume alone never changes the decision')
})

test('unregistered environments and packages are individual P2 notices', () => {
  const classified = classify([report('images', [['new-image/amd64', [finding('new-image/amd64/alpine/zlib', { severity: 'LOW' })]],
    ['strict/amd64', [finding('strict/amd64/alpine/unknown', { severity: 'LOW' }), finding('strict/amd64/alpine/known', { severity: 'LOW' })]]])], { ledger })
  for (const [env, source] of [['images/new-image/amd64', 'zlib'], ['strict', 'unknown']]) {
    const entry = byKey(classified, env, source)
    assert.equal(entry.tier, 'P2'); assert.equal(entry.decision, 'notify'); assert.deepEqual(entry.reasons, ['unregistered'])
  }
  assert.equal(byKey(classified, 'strict', 'known').decision, 'summary')
})

test('P4 needs a current package profile; header or data defects are raised to P2', () => {
  const findings = [finding('ubuntu/amd64/ubuntu/linux-libc-dev', { id: 'CVE-2099-2', severity: 'HIGH', summary: 'kernel: net: crafted IPv6 header' }),
    finding('ubuntu/amd64/ubuntu/linux-libc-dev', { id: 'CVE-2099-3', severity: 'UNKNOWN', summary: 'kernel: incorrect uapi definition in a header file' })]
  const reports = [report('images', [['ubuntu/amd64', findings]])]
  const none = classify(reports, { ledger })
  assert.equal(byKey(none, 'ubuntu/amd64', 'linux-libc-dev').tier, 'P3', 'without a profile the ledger tier applies and nothing is P4')
  assert.ok(byKey(none, 'ubuntu/amd64', 'linux-libc-dev').findings.every(x => x.tier !== 'P4'))
  const headers = profileMap({ 'linux-libc-dev': { source: 'linux', version: '6.8', hasCode: false } })
  const entry = byKey(classify(reports, { ledger, profiles: headers }), 'ubuntu/amd64', 'linux')
  assert.deepEqual(entry.findings.map(x => [x.id, x.tier, x.decision]), [['CVE-2099-2', 'P4', 'record'], ['CVE-2099-3', 'P2', 'notify']])
  assert.equal(entry.decision, 'notify'); assert.ok(entry.reasons.includes('header-data-defect'))
  const onlyKernel = classify([report('images', [['ubuntu/amd64', [findings[0]]]])], { ledger, profiles: headers })
  assert.equal(byKey(onlyKernel, 'ubuntu/amd64', 'linux').decision, 'record')
  for (const status of ['missing', 'stale', 'invalid']) {
    const stale = classify([report('images', [['ubuntu/amd64', [findings[0]]]])], { ledger, profiles: new Map([['ubuntu/amd64', { status }]]) })
    assert.notEqual(byKey(stale, 'ubuntu/amd64', 'linux-libc-dev').tier, 'P4', `${status} profile must not establish P4`)
  }
  const code = classify([report('images', [['ubuntu/amd64', [findings[0]]]])], { ledger, profiles: profileMap({ 'linux-libc-dev': { source: 'linux', version: '6.8', hasCode: true } }) })
  assert.equal(byKey(code, 'ubuntu/amd64', 'linux').tier, 'P3')
  assert.ok(!headerOrDataDefect('kernel: OverlayFS integrity check bypass via missing lower data files'))
  assert.ok(!headerOrDataDefect('libsoup: HTTP header injection via CRLF'))
  assert.ok(headerOrDataDefect('linux: include/uapi/linux/if.h wrong struct size'))
})

test('package profiles are used only for the pinned image and must be well formed', t => {
  const folder = mkdtempSync(join(tmpdir(), 'impact-profile-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const write = (path, value) => { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), typeof value === 'string' ? value : JSON.stringify(value)) }
  write('build/locks/linux-environments.json', { environments: { ubuntu: { image: 'ghcr.io/x@sha256:aa' } } })
  const profile = { schema: 1, environment: 'ubuntu', arch: 'amd64', image: 'ghcr.io/x@sha256:aa',
    packages: { 'libc6-dev': { source: 'glibc', version: '2.39', hasCode: true }, 'linux-libc-dev': { source: 'linux', version: '6.8', hasCode: false } } }
  assert.equal(loadProfiles(ledger, folder).get('ubuntu/amd64').status, 'missing')
  write(ledger.environments[0].profile.path, profile)
  const loaded = loadProfiles(ledger, folder).get('ubuntu/amd64')
  assert.equal(loaded.status, 'ok'); assert.equal(loaded.packages.get('linux-libc-dev').hasCode, false)
  write(ledger.environments[0].profile.path, { ...profile, image: 'ghcr.io/x@sha256:bb' })
  assert.equal(loadProfiles(ledger, folder).get('ubuntu/amd64').status, 'stale')
  write(ledger.environments[0].profile.path, { ...profile, packages: { x: { source: 'x', version: '1', hasCode: 'no' } } })
  assert.equal(loadProfiles(ledger, folder).get('ubuntu/amd64').status, 'invalid')
  write(ledger.environments[0].profile.path, '{')
  assert.equal(loadProfiles(ledger, folder).get('ubuntu/amd64').status, 'invalid')
})

test('binaries of one source and CPU variants of one environment share one entry; profiles map binaries to sources', () => {
  const reports = [report('images', [['ubuntu/amd64', [finding('ubuntu/amd64/ubuntu/libc6'), finding('ubuntu/amd64/ubuntu/libc6-dev')]]]),
    report('tools', [['buildx/x86_64', [finding('buildx/x86_64/gobinary/github.com/docker/docker')]],
      ['buildx/aarch64', [finding('buildx/aarch64/gobinary/github.com/docker/docker', { context: 'other digest' })]]])]
  const plain = classify(reports, { ledger })
  assert.ok(byKey(plain, 'ubuntu/amd64', 'libc6') && byKey(plain, 'ubuntu/amd64', 'libc6-dev'), 'without a profile, binary names are kept')
  assert.equal(byKey(plain, 'ubuntu/amd64', 'libc6').tier, 'P2', 'exceptions also match binary names')
  const docker = byKey(plain, 'buildx', 'github.com/docker/docker')
  assert.deepEqual([...docker.results].sort(), ['buildx/aarch64', 'buildx/x86_64'])
  const merged = classify(reports, { ledger, profiles: profileMap({ libc6: { source: 'glibc', version: '2.39', hasCode: true }, 'libc6-dev': { source: 'glibc', version: '2.39', hasCode: true } }) })
  assert.deepEqual([...byKey(merged, 'ubuntu/amd64', 'glibc').binaries].sort(), ['libc6', 'libc6-dev'])
  assert.ok(byKey(merged, 'ubuntu/amd64', 'glibc').oldKeys.has(oldKey('ubuntu/amd64/ubuntu/libc6-dev')))
})

test('an official fix comes from the pinned thing, not from a library fixed field inside a tool', () => {
  assert.ok(usableFixed('2.42-4ubuntu2.13')); assert.ok(usableFixed('1.26.12, 1.27.5'))
  assert.ok(!usableFixed('')); assert.ok(!usableFixed('2023-09-12'), 'a date is not an installable version')
  const tool = finding('grype/amd64/gobinary/stdlib', { fixed: '1.27.4', severity: 'MEDIUM' })
  const reports = [report('tools', [['grype/amd64', [tool]]]), report('native', [['updates/grype', [], { status: 'clean' }]])]
  assert.equal(byKey(classify(reports, { ledger }), 'grype', 'stdlib').decision, 'summary')
  reports[1].results[0] = { name: 'updates/grype', status: 'findings', findings: [], updates: [{ name: 'grype', installed: '0.1.0', latest: '0.2.0', summary: 'new' }] }
  const released = byKey(classify(reports, { ledger }), 'grype', 'stdlib')
  assert.equal(released.decision, 'notify'); assert.equal(released.officialFix, 'grype 0.2.0'); assert.deepEqual(released.reasons, ['fix'])
  const ubuntu = classify([report('images', [['ubuntu/amd64', [finding('ubuntu/amd64/ubuntu/webkit', { fixed: '2.50-0ubuntu1' })]]])], { ledger })
  assert.equal(byKey(ubuntu, 'ubuntu/amd64', 'webkit').decision, 'notify')
  const msys = classify([report('native', [['msys2', [{ ...finding('msys2/gcc-libs', { tool: 'pinned-grype', fixed: '2023-09-12', severity: 'Medium' }) }]]])], { ledger })
  assert.equal(byKey(msys, 'msys2', 'gcc-libs').decision, 'summary')
})

test('P1 products notify everything; P3 network/secret handlers notify High; unrated counts as High in P2', () => {
  const classified = classify([
    report('images', [['alpine-runtime/amd64', [finding('alpine-runtime/amd64/alpine/zlib', { severity: 'LOW' })]],
      ['ubuntu/amd64', [finding('ubuntu/amd64/ubuntu/curl', { severity: 'HIGH' }), finding('ubuntu/amd64/ubuntu/webkit', { severity: 'CRITICAL' }),
        finding('ubuntu/amd64/ubuntu/libc6', { severity: 'UNKNOWN' })]]]),
    report('native', [['msys2', [finding('msys2/mingw-w64-ucrt-x86_64-libgcc', { tool: 'pinned-grype', severity: 'Low' })]]]),
  ], { ledger })
  assert.equal(byKey(classified, 'runtime', 'zlib').decision, 'notify')
  assert.equal(byKey(classified, 'msys2', 'mingw-w64-ucrt-x86_64-libgcc').tier, 'P1')
  assert.equal(byKey(classified, 'ubuntu/amd64', 'curl').decision, 'notify')
  assert.equal(byKey(classified, 'ubuntu/amd64', 'webkit').decision, 'summary')
  assert.deepEqual(byKey(classified, 'ubuntu/amd64', 'libc6').reasons, ['unrated'])
})

test('the change digest uses CVE, severity, fix, installed version, tier and decision only', () => {
  const make = values => {
    const classified = classify([report('tools', [['buildx/x86_64', [finding('buildx/x86_64/gobinary/github.com/docker/docker', { severity: 'HIGH', ...values })]]])], { ledger })
    return individualEntry(classified.entries[0], classified.environments.get('buildx'))
  }
  const first = make({})
  assert.equal(make({ context: 'new image digest', summary: 'reworded description' }).digest, first.digest)
  for (const change of [{ id: 'CVE-2099-9' }, { severity: 'CRITICAL' }, { fixed: '1.0-2' }, { installed: '1.0-3' }]) assert.notEqual(make(change).digest, first.digest)
  const view = renderImpact(first, runURL)
  assert.ok(view.body.startsWith(`${view.marker}\n${view.revision}\n`))
  assert.ok(!view.body.includes('固定入力の自動照合結果です'), 'new reports must not look like legacy per-package issues')
  assert.match(view.title, /^\[Bot\]\[Security: 脆弱性 P2\] buildx \/ github\.com\/docker\/docker$/)
  const hostile = make({ summary: '@everyone <script> [x](https://evil.invalid)' })
  assert.ok(!renderImpact(hostile, runURL).body.includes('@everyone')); assert.ok(!renderImpact(hostile, runURL).body.includes('<script>'))
})

test('expired ledger judgments become review notices that repeat only after a new deadline expires', () => {
  assert.equal(reviewEntries(ledger, '2027-06-16').length, 0)
  const expired = reviewEntries(ledger, '2027-06-17')
  assert.ok(expired.length >= ledger.environments.length)
  assert.ok(expired.every(x => x.data.kind === 'ledger-review' && x.data.detail.includes('2027-06-16')))
  const renewed = structuredClone(ledger); renewed.environments[0].review = '2027-01-01'
  const first = reviewEntries(renewed, '2027-06-17').find(x => x.data.component === 'impact-ledger/ubuntu/amd64')
  const original = expired.find(x => x.data.component === 'impact-ledger/ubuntu/amd64')
  assert.equal(first.key, original.key); assert.notEqual(first.digest, original.digest)
})

test('absence is counted only on complete scans and reported once after three in a row', () => {
  const env = complete => ({ id: 'ubuntu/amd64', env: ledger.environments[0], complete, gaps: new Set(), profile: 'missing' })
  const entry = { key: 'a'.repeat(64), source: 'curl', binaries: new Set(['curl']), decision: 'notify', ids: ['CVE-2099-1'] }
  let { state } = nextState(readState(''), env(true), [entry], new Map([[entry.key, 7]]))
  const notices = []
  for (const complete of [true, false, true, true, true, true]) {
    const next = nextState(readState(renderSummary(env(complete), [], state, runURL, new Map()).body), env(complete), [], new Map())
    state = next.state; notices.push(...next.notices)
  }
  assert.equal(absenceThreshold, 3)
  assert.deepEqual(notices.map(({ ids, ...rest }) => rest), [{ key: entry.key, issue: 7, source: 'curl', count: 3 }])
  assert.equal(state.absent[entry.key], undefined, 'a reported absence is dropped on the next complete scan')
  const gap = { ...env(true), gaps: new Set(['curl']) }
  const covered = nextState(nextState(readState(''), env(true), [entry], new Map()).state, gap, [], new Map())
  assert.equal(covered.state.absent[entry.key].count, 0, 'a binary without scanner coverage is not counted as fixed')
  const back = nextState({ entries: {}, absent: { [entry.key]: { source: 'curl', binaries: ['curl'], count: 2 } }, adopted: {} }, env(true), [entry], new Map())
  assert.equal(back.state.absent[entry.key], undefined, 'reappearance resets the count')
  assert.deepEqual(readState('<!-- omni-security-monitor:v1:summary-state:not-base64!! -->'), { entries: {}, absent: {}, adopted: {} })
})

// ---- Publication -------------------------------------------------------------

function mockAPI(initial = []) {
  const state = { issues: structuredClone(initial), comments: new Map(), writes: [] }
  const api = async (method, path, body) => {
    if (method === 'GET') {
      const page = Number(new URL(`https://example.test/${path}`).searchParams.get('page') || 1)
      const number = Number(path.match(/^issues\/(\d+)\/comments/)?.[1])
      const values = path.startsWith('issues?') ? state.issues.filter(issue => path.includes('state=all') || issue.state !== 'closed')
        : state.comments.get(number) || []
      return structuredClone(values.slice((page - 1) * 100, page * 100))
    }
    state.writes.push({ method, path, body })
    if (method === 'PATCH') {
      const issue = state.issues.find(x => `issues/${x.number}` === path)
      assert.ok(issue && issue.user.login === bot.login && issue.body.includes(':summary:'), 'only Bot summaries may be rewritten')
      assert.deepEqual(Object.keys(body).sort(), ['body', 'title'], 'state, labels and assignees are never changed')
      Object.assign(issue, body); return structuredClone(issue)
    }
    assert.equal(method, 'POST')
    if (path === 'issues') { const issue = { number: state.issues.length + 1, user: bot, state: 'open', ...body }; state.issues.push(issue); return structuredClone(issue) }
    const number = Number(path.match(/^issues\/(\d+)\/comments$/)?.[1])
    assert.ok(number, `unexpected mutation ${path}`)
    state.comments.set(number, [...state.comments.get(number) || [], { user: bot, ...body }])
    return {}
  }
  return { api, state }
}

async function run(api, state, reports, { budget = 25, today = '2026-12-17', profiles = new Map() } = {}) {
  const issues = (await api('GET', 'issues?state=all&per_page=100&page=1'))
  const { entries, classified, notifyKeys } = analyzeReports(reports, { ledger, profiles, issues })
  const aliases = aliasesFor(issues, classified, notifyKeys)
  const result = await publish(api, [...entries, ...reviewEntries(ledger, today)], runURL, renderPinned,
    { respectClosed: true, deferOverflow: true, scope: 'pinned-inputs', aliases, budget, adoptionNotice: 'ADOPTED' })
  const after = await api('GET', 'issues?state=all&per_page=100&page=1')
  return Object.assign(result, await publishSummaries(api, { classified, ledger, issues: after, runURL,
    budget: budget - result.created - result.updated, notifyKeys, aliases }))
}

const scan = (findings, arm64 = []) => [report('images', [['ubuntu/amd64', findings], ['ubuntu/arm64', arm64]]), report('native', [['updates/grype', [], { status: 'clean' }]])]

test('summary-only findings rewrite one environment summary in place and add no comments', async () => {
  const { api, state } = mockAPI()
  const first = await run(api, state, scan([finding('ubuntu/amd64/ubuntu/webkit'), finding('ubuntu/amd64/ubuntu/cairo')]))
  assert.equal(first.created, 0); assert.equal(first.summariesCreated, 1)
  const summary = state.issues.find(x => x.body.includes(summaryMarker('ubuntu/amd64')))
  assert.match(summary.body, /- \[ \] \*\*cairo\*\*/); assert.match(summary.body, /- \[ \] \*\*webkit\*\*/)
  assert.equal(state.writes.length, 1)
  await run(api, state, scan([finding('ubuntu/amd64/ubuntu/webkit'), finding('ubuntu/amd64/ubuntu/cairo', { context: 'new digest', summary: 'new text' })]))
  assert.equal(state.writes.length, 1, 'context and description changes do not rewrite or notify')
  await run(api, state, scan([finding('ubuntu/amd64/ubuntu/webkit'), finding('ubuntu/amd64/ubuntu/cairo', { id: 'CVE-2099-7' })]))
  assert.deepEqual(state.writes.slice(1).map(x => [x.method, x.path]), [['PATCH', `issues/${summary.number}`]])
  assert.equal(state.comments.size, 0)
})

test('a summary entry is raised to the fix-group issue for an official fix, and to an individual issue for a High finding', async () => {
  const { api, state } = mockAPI()
  await run(api, state, scan([finding('ubuntu/amd64/ubuntu/libc6')]))
  assert.equal(state.issues.length, 1)
  await run(api, state, scan([finding('ubuntu/amd64/ubuntu/libc6', { fixed: '2.39-0ubuntu8.7' })]))
  assert.equal(state.issues.filter(x => x.title.includes('脆弱性')).length, 0, 'an official fix alone opens no per-package issue')
  const group = state.issues.find(x => x.title.includes('更新でまとめて解消'))
  assert.equal(group.title, '[Bot][Security: 更新でまとめて解消] ubuntu/amd64, ubuntu/arm64')
  assert.match(group.body, /\| ubuntu\/amd64 \| libc6 \| CVE-2099-1 \| MEDIUM \| 1\.0-1 \| 2\.39-0ubuntu8\.7 \|/)
  const summary = state.issues.find(x => x.body.includes(summaryMarker('ubuntu/amd64')))
  assert.match(summary.body, new RegExp(`\\*\\*libc6\\*\\* 段階 P2／検知 1件（High 以上 0）／公式修正版: 2\\.39-0ubuntu8\\.7／更新でまとめて解消 #${group.number}`))
  await run(api, state, scan([finding('ubuntu/amd64/ubuntu/libc6', { fixed: '2.39-0ubuntu8.7', severity: 'HIGH' })]))
  const raised = state.issues.find(x => x.title.includes('libc6'))
  assert.match(raised.title, /P2\] ubuntu\/amd64 \/ libc6/); assert.match(raised.body, /使える公式修正版あり、High 以上/)
  assert.match(state.issues.find(x => x === summary).body, new RegExp(`\\*\\*libc6\\*\\* 段階 P2／検知 1件（High 以上 1）／#${raised.number}`))
  assert.match(state.comments.get(group.number)?.at(-1)?.body || '', /^検査結果に変更があります。[^]*\| なし \|/, 'the group records that nothing is left')
})

test('three complete scans without a finding comment once on its issue and never close it', async () => {
  const { api, state } = mockAPI()
  await run(api, state, scan([finding('ubuntu/amd64/ubuntu/curl', { severity: 'HIGH' }), finding('ubuntu/amd64/ubuntu/webkit')]))
  const issue = state.issues.find(x => x.title.includes('curl'))
  for (let i = 0; i < 6; i++) await run(api, state, scan([finding('ubuntu/amd64/ubuntu/webkit')]))
  const notes = (state.comments.get(issue.number) || []).filter(x => x.body.includes(':absent:'))
  assert.equal(notes.length, 1); assert.match(notes[0].body, /3 回続けて/)
  assert.equal(issue.state, 'open')
  await run(api, state, scan([finding('ubuntu/amd64/ubuntu/curl', { severity: 'HIGH', id: 'CVE-2099-5' }), finding('ubuntu/amd64/ubuntu/webkit')]))
  for (let i = 0; i < 4; i++) await run(api, state, scan([finding('ubuntu/amd64/ubuntu/webkit')]))
  assert.equal((state.comments.get(issue.number) || []).filter(x => x.body.includes(':absent:')).length, 2, 'a later disappearance is reported again')
  issue.state = 'closed'
  await run(api, state, scan([finding('ubuntu/amd64/ubuntu/curl', { severity: 'HIGH', id: 'CVE-2099-6' }), finding('ubuntu/amd64/ubuntu/webkit')]))
  const reopened = state.issues.find(x => x.title.includes('curl') && x.state === 'open')
  const writes = state.writes.length
  for (let i = 0; i < 4; i++) await run(api, state, scan([finding('ubuntu/amd64/ubuntu/webkit')]))
  assert.equal((state.comments.get(reopened.number) || []).filter(x => x.body.includes(':absent:')).length, 1)
  assert.ok(state.writes.slice(writes).every(x => x.path !== `issues/${issue.number}/comments`), 'closed issues get no absence notice')
  const failed = mockAPI()
  await run(failed.api, failed.state, scan([finding('ubuntu/amd64/ubuntu/curl', { severity: 'HIGH' })]))
  for (let i = 0; i < 5; i++) await run(failed.api, failed.state, [report('images', [['ubuntu/amd64', [], { status: 'error' }]])])
  assert.equal([...failed.state.comments.values()].flat().length, 0, 'incomplete scans never count as absence')
})

test('legacy per-package issues are adopted or pointed to the new unit once, without duplicates or closing', async () => {
  const legacy = (number, component, state = 'open') => ({ number, state, user: bot, title: `[Bot][Security: 脆弱性] pinned-trivy CVE-2099-1 / ${component}`,
    body: `<!-- omni-security-monitor:v1:${oldKey(component)} -->\n<!-- omni-security-monitor:v1:revision:${'0'.repeat(64)} -->\n\n- 対象: ${component}\n\n固定入力の自動照合結果です。` })
  const human = { number: 4, state: 'open', user: { login: 'someone' }, title: 'copy', body: legacy(4, 'ubuntu/amd64/ubuntu/curl').body }
  const { api, state } = mockAPI([legacy(1, 'ubuntu/amd64/ubuntu/libcurl4t64'), legacy(2, 'ubuntu/amd64/ubuntu/webkit'),
    legacy(3, 'ubuntu/amd64/ubuntu/gone'), human, legacy(5, 'ubuntu/amd64/ubuntu/curl')])
  assert.ok(isLegacyPinned(state.issues[0])); assert.ok(!isLegacyPinned(human))
  const reports = scan([finding('ubuntu/amd64/ubuntu/curl', { severity: 'HIGH' }), finding('ubuntu/amd64/ubuntu/webkit')])
  for (let i = 0; i < 3; i++) await run(api, state, reports)
  assert.equal(state.issues.filter(x => x.title.includes('脆弱性 P3')).length, 0, 'the legacy issue is adopted instead of opening a duplicate')
  const adopted = state.comments.get(5)
  assert.equal(adopted.length, 1); assert.match(adopted[0].body, /^ADOPTED/); assert.ok(adopted[0].body.includes(':scheme:impact-v1'))
  const summary = state.issues.find(x => x.body.includes(summaryMarker('ubuntu/amd64')))
  assert.match(state.comments.get(2)[0].body, new RegExp(`まとめ #${summary.number}`))
  assert.match(state.comments.get(3)[0].body, /最新の完全な検査で、この Issue の検出はありませんでした/)
  assert.equal(state.comments.get(4), undefined, 'human copies of Bot markers are ignored')
  for (const number of [2, 3]) assert.equal(state.comments.get(number).length, 1, 'each legacy issue is pointed to the new unit once')
  assert.ok(state.issues.every(x => x.state === 'open'))
  assert.ok(!state.writes.some(x => x.method === 'PATCH' && !x.path.endsWith(`/${summary.number}`)))
  const writes = state.writes.length
  await run(api, state, reports)
  assert.equal(state.writes.length, writes, 'a settled migration writes nothing')
  const changed = scan([finding('ubuntu/amd64/ubuntu/curl', { severity: 'CRITICAL' }), finding('ubuntu/amd64/ubuntu/webkit')])
  await run(api, state, changed)
  assert.equal(state.comments.get(5).length, 2, 'later changes continue on the adopted issue')
})

test('all writes of one run share the 25-write budget and the rest waits for the next run', async () => {
  const many = Array.from({ length: 40 }, (_, index) => ({ group: 'images', results: [{ name: `extra-${index}/amd64`, status: 'findings',
    findings: [finding(`extra-${index}/amd64/alpine/pkg`, { severity: 'LOW' })] }] }))
  const { api, state } = mockAPI()
  const first = await run(api, state, many)
  assert.ok(state.writes.length <= 25)
  assert.ok(first.deferred > 0, 'individual notices that do not fit are saved to a backlog page')
  assert.ok(first.pending > 0, 'summaries that do not fit wait for the next run')
  let rounds = 0
  while (rounds++ < 10) { const before = state.writes.length; await run(api, state, many); assert.ok(state.writes.length - before <= 25); if (state.writes.length === before) break }
  assert.ok(rounds < 10, 'publication converges')
  assert.equal(state.issues.filter(x => x.title.includes('[Security: 脆弱性 P2]')).length, 40)
})

test('binaries of one Alpine source share an entry through the scanner source name; a profile still wins and digests stay stable', async () => {
  const alpine = (name, values = {}) => finding(`alpine-runtime/amd64/alpine/${name}`, { id: 'CVE-2026-38754', fixed: '1.37.0-r31', severity: 'HIGH', ...values })
  const merged = classify([report('images', [['alpine-runtime/amd64', [alpine('busybox', { source: 'busybox' }), alpine('busybox-binsh', { source: 'busybox' }),
    alpine('ssl_client', { source: 'busybox' })]], ['alpine-runtime/arm64', [alpine('ssl_client', { source: 'busybox', component: 'alpine-runtime/arm64/alpine/ssl_client' })]]])], { ledger })
  assert.equal(merged.entries.length, 1)
  const entry = byKey(merged, 'runtime', 'busybox')
  assert.deepEqual([...entry.binaries].sort(), ['busybox', 'busybox-binsh', 'ssl_client'])
  assert.equal(entry.route, 'individual'); assert.equal(entry.tier, 'P1')
  const plain = classify([report('images', [['alpine-runtime/amd64', [alpine('busybox')]]])], { ledger })
  assert.equal(byKey(plain, 'runtime', 'busybox').key, entry.key, 'the source package keeps the key it had before')
  const digest = values => { const c = classify([report('images', [['alpine-runtime/amd64', [alpine('busybox', values)]]])], { ledger }); return individualEntry(c.entries[0], c.environments.get('runtime')).digest }
  assert.equal(digest({ source: 'busybox' }), digest({}), 'a source name equal to the binary changes nothing')
  const profiled = classify([report('images', [['ubuntu/amd64', [finding('ubuntu/amd64/ubuntu/libc6', { source: 'other' })]]])],
    { ledger, profiles: profileMap({ libc6: { source: 'glibc', version: '2.39', hasCode: true } }) })
  assert.ok(byKey(profiled, 'ubuntu/amd64', 'glibc'), 'the package profile wins over the scanner source name')
  assert.ok(byKey(classify([report('images', [['ubuntu/amd64', [finding('ubuntu/amd64/ubuntu/libc6', { source: 'glibc' })]]])], { ledger }), 'ubuntu/amd64', 'glibc'),
    'without a profile the scanner source name is used')

  const { api, state } = mockAPI()
  const runtime = findings => [report('images', [['alpine-runtime/amd64', findings]])]
  await run(api, state, runtime([alpine('busybox'), alpine('ssl_client')]))
  const old = state.issues.find(x => x.title.endsWith('runtime / ssl_client')), kept = state.issues.find(x => x.title.endsWith('runtime / busybox'))
  assert.ok(old && kept)
  for (let i = 0; i < 4; i++) await run(api, state, runtime([alpine('busybox', { source: 'busybox' }), alpine('ssl_client', { source: 'busybox' })]))
  assert.equal(state.issues.filter(x => x.title.includes('脆弱性')).length, 2, 'no new issue for the merged unit')
  const notes = state.comments.get(old.number) || []
  assert.equal(notes.length, 1); assert.match(notes[0].body, new RegExp(`バイナリを1件にまとめ、この検出は #${kept.number}`))
  assert.ok(!notes.some(x => x.body.includes(':absent:')), 'a merged binary is not reported as disappeared')
  assert.ok(state.issues.every(x => x.state === 'open'))
})

test('fix-only findings of environments captured from one pinned image share one issue; an earlier per-package issue is pointed there once', async () => {
  const { api, state } = mockAPI()
  const fixed = (arch, name, values = {}) => finding(`ubuntu/${arch}/ubuntu/${name}`, { fixed: '9.9-0ubuntu1', ...values })
  const sources = ['gstreamer1.0', 'avahi', 'python3.12', 'shadow', 'gdk-pixbuf']
  const all = arch => sources.map(name => fixed(arch, name))
  await run(api, state, scan([...all('amd64'), fixed('amd64', 'curl', { severity: 'HIGH' })], all('arm64')))
  const curl = state.issues.find(x => x.title.includes('ubuntu/amd64 / curl'))
  assert.ok(curl, 'a sensitive High finding keeps its individual issue')
  const groups = state.issues.filter(x => x.title.includes('更新でまとめて解消'))
  assert.equal(groups.length, 1, 'ten fix-only findings of both CPUs are one action and one issue')
  assert.equal(state.issues.filter(x => x.title.includes('脆弱性')).length, 1)
  for (const arch of ['amd64', 'arm64']) for (const name of sources) assert.ok(groups[0].body.includes(`| ubuntu/${arch} | ${name} |`))
  const fixOnly = scan([...all('amd64'), fixed('amd64', 'curl')], all('arm64'))
  await run(api, state, fixOnly)
  const pointer = (state.comments.get(curl.number) || []).filter(x => x.body.includes(':regrouped:'))
  assert.equal(pointer.length, 1); assert.match(pointer[0].body, new RegExp(`使える公式修正版あり」だけが通知の理由のため、固定入力の更新でまとめて解消する #${groups[0].number}`))
  assert.match(state.comments.get(groups[0].number).at(-1).body, /\| ubuntu\/amd64 \| curl \|/)
  const writes = state.writes.length
  await run(api, state, fixOnly)
  assert.equal(state.writes.length, writes, 'a settled grouping writes nothing')
  assert.ok(state.issues.every(x => x.state === 'open'))
})

test('a release-fixed tool is tracked by its update-candidate issue when the fix is the only reason', async () => {
  const { api, state } = mockAPI()
  const tool = severity => [report('tools', [['buildx/x86_64', [finding('buildx/x86_64/gobinary/stdlib', { severity, fixed: '1.27.6' })]]]),
    report('native', [['updates/buildx', [], { status: 'findings', updates: [{ name: 'buildx', installed: '0.30.0', latest: '0.31.0', summary: 'new' }] }]])]
  await run(api, state, tool('HIGH'))
  const individual = state.issues.find(x => x.title.includes('P2] buildx / stdlib'))
  const update = state.issues.find(x => x.title.includes('更新候補') && x.title.includes('buildx'))
  assert.ok(individual && update)
  await run(api, state, tool('MEDIUM'))
  assert.equal(state.issues.filter(x => x.title.includes('脆弱性')).length, 1, 'no per-module issue duplicates the update candidate')
  assert.equal(state.issues.filter(x => x.title.includes('更新でまとめて解消')).length, 0)
  const pointer = (state.comments.get(individual.number) || []).filter(x => x.body.includes(':regrouped:'))
  assert.equal(pointer.length, 1); assert.match(pointer[0].body, new RegExp(`固定したツール（buildx）の更新候補 #${update.number}`))
  const summary = state.issues.find(x => x.body.includes(summaryMarker('buildx')))
  assert.match(summary.body, new RegExp(`\\*\\*stdlib\\*\\* 段階 P2／検知 1件（High 以上 0）／公式修正版: buildx 0\\.31\\.0／更新候補（buildx） #${update.number}`))
})
