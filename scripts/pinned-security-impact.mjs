// Impact-path classification for pinned input vulnerability findings.
//
// Every finding keeps its place in the reports and in the per-environment
// summary. The ledger decides how far a component reaches the released
// product (P1-P3); P4 (no executable code) is only ever derived from the
// package profiles captured with the environment, never from the ledger.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateRawSync, inflateRawSync } from 'node:zlib'

export const scheme = 'impact-v1'
export const prefix = 'omni-security-monitor:v1'
export const ledgerPath = 'build/security/impact-ledger.json'
export const absenceThreshold = 3
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const tierRank = { P1: 1, P2: 2, P3: 3, P4: 4 }
const decisionRank = { notify: 3, summary: 2, record: 1 }
const decisionLabels = { notify: '個別通知', summary: 'まとめのみ', record: '記録のみ' }
const reasonLabels = {
  product: '製品に入る（P1 はすべて通知）',
  unregistered: '役割が台帳に未登録（P2 として扱う）',
  fix: '使える公式修正版あり',
  high: 'High 以上',
  unrated: '深刻度が未評価（P1・P2 では High と同じに扱う）',
  'sensitive-high': '秘密情報・ネットワーク入力を扱い High 以上',
  'header-data-defect': '実行コードを含まないが、ヘッダー・データ自体の欠陥と読める説明（P2 に上げる）',
  'no-code': '実行コードを含まない（パッケージの記録で確認）',
  'below-threshold': '通知の条件に当たらない',
}
const safe = value => String(value ?? '').slice(0, 1000).replaceAll('@', '@​')
  .replace(/[&<>"'`\[\]\\|*_\r\n]/g, c => `&#${c.charCodeAt(0)};`)
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + 'T00:00:00Z'))

export function glob(pattern) {
  assert.ok(typeof pattern === 'string' && pattern.length > 0 && pattern.length <= 200, 'invalid ledger pattern')
  return new RegExp('^' + pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
}
const matchesAny = (patterns, value) => patterns.some(pattern => glob(pattern).test(value))

function validateEvidence(item, where) {
  assert.ok(typeof item.reason === 'string' && item.reason.length > 0 && item.reason.length <= 1000, `${where}: reason is required`)
  assert.ok(date(item.review), `${where}: review must be YYYY-MM-DD`)
  assert.ok(Array.isArray(item.evidence) && item.evidence.length > 0, `${where}: evidence is required`)
  for (const evidence of item.evidence) {
    assert.ok(evidence && typeof evidence.file === 'string' && !evidence.file.startsWith('/') && !evidence.file.split('/').includes('..'),
      `${where}: evidence file must be repository-relative`)
    assert.ok(Number.isSafeInteger(evidence.line) && evidence.line > 0, `${where}: evidence line must be positive`)
    assert.ok(typeof evidence.text === 'string' && evidence.text.length > 0, `${where}: evidence text is required`)
  }
}

// Evidence that no longer matches the repository does not stop notification:
// the judgment is reported for review instead (see reviewEntries). The line is
// where the text was recorded; an edit elsewhere in the file only moves it, so
// the judgment needs review only when the text is gone from the file.
export function staleEvidence(ledger, root) {
  const stale = new Map()
  for (const env of ledger.environments) for (const item of [env, ...env.exceptions]) {
    const id = item === env ? env.id : `${env.id}#${item.id}`
    for (const evidence of item.evidence) {
      const path = join(root, evidence.file)
      const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []
      if (!lines.some(line => line.includes(evidence.text))) stale.set(id, [...stale.get(id) || [], `${evidence.file}:${evidence.line}`])
    }
  }
  return stale
}

// Where each recorded text now is, for keeping the ledger's line numbers exact.
export function movedEvidence(ledger, root) {
  const moved = []
  for (const env of ledger.environments) for (const item of [env, ...env.exceptions]) for (const evidence of item.evidence) {
    const path = join(root, evidence.file)
    const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []
    if (lines[evidence.line - 1]?.includes(evidence.text)) continue
    const found = lines.findIndex(line => line.includes(evidence.text))
    if (found >= 0) moved.push({ file: evidence.file, line: evidence.line, now: found + 1, text: evidence.text })
  }
  return moved
}

export function validateLedger(ledger) {
  assert.equal(ledger?.schema, 1, 'impact ledger schema must be 1')
  assert.ok(date(ledger.reviewed), 'impact ledger reviewed date is required')
  assert.ok(Array.isArray(ledger.environments) && ledger.environments.length > 0, 'impact ledger needs environments')
  const ids = new Set()
  for (const env of ledger.environments) {
    const where = `environment ${env?.id}`
    assert.ok(typeof env.id === 'string' && /^[A-Za-z0-9._/@-]{1,80}$/.test(env.id), `${where}: invalid id`)
    assert.ok(!ids.has(env.id), `${where}: duplicate id`); ids.add(env.id)
    assert.ok(Array.isArray(env.results) && env.results.length > 0, `${where}: results are required`)
    for (const pattern of env.results) glob(pattern)
    // P4 is never a human claim; only package profiles can establish it.
    assert.ok(env.tier === null || ['P1', 'P2', 'P3'].includes(env.tier), `${where}: tier must be P1-P3 or null`)
    assert.equal(typeof env.sensitive, 'boolean', `${where}: sensitive must be boolean`)
    assert.ok(['package', 'release', 'none'].includes(env.fix?.kind), `${where}: fix.kind must be package, release or none`)
    if (env.fix.kind === 'release') assert.match(env.fix.source, /^updates\/[a-z0-9-]+$/, `${where}: release fix needs updates/<name>`)
    else assert.equal(env.fix.source, undefined, `${where}: only release fixes name a source`)
    if (env.profile !== undefined) {
      assert.match(env.profile.path, /^build\/security\/package-profiles\/[a-z0-9_.-]+\.json$/, `${where}: invalid profile path`)
      assert.match(env.profile.pin?.file, /^build\/locks\/[a-z0-9-]+\.json$/, `${where}: invalid profile pin file`)
      assert.match(env.profile.pin?.pointer, /^(\/[A-Za-z0-9_.-]+)+$/, `${where}: invalid profile pin pointer`)
    }
    validateEvidence(env, where)
    assert.ok(Array.isArray(env.exceptions), `${where}: exceptions must be an array`)
    const exceptionIds = new Set()
    for (const exception of env.exceptions) {
      const at = `${where} exception ${exception?.id}`
      assert.ok(typeof exception.id === 'string' && /^[a-z0-9._-]{1,60}$/.test(exception.id), `${at}: invalid id`)
      assert.ok(!exceptionIds.has(exception.id), `${at}: duplicate id`); exceptionIds.add(exception.id)
      assert.ok(Array.isArray(exception.match) && exception.match.length > 0, `${at}: match is required`)
      for (const pattern of exception.match) glob(pattern)
      assert.ok(exception.tier === undefined || ['P1', 'P2', 'P3'].includes(exception.tier), `${at}: tier must be P1-P3`)
      assert.ok(exception.sensitive === undefined || typeof exception.sensitive === 'boolean', `${at}: sensitive must be boolean`)
      assert.ok(exception.tier !== undefined || exception.sensitive !== undefined, `${at}: set tier or sensitive`)
      validateEvidence(exception, at)
    }
  }
  return ledger
}

export function loadLedger(root) {
  return validateLedger(JSON.parse(readFileSync(join(root, ledgerPath), 'utf8')))
}

function pointer(value, path) {
  for (const part of path.split('/').slice(1)) {
    assert.ok(value && typeof value === 'object' && Object.hasOwn(value, part))
    value = value[part]
  }
  return value
}

// Profiles are produced from the captured environment (dpkg -L / pacman -Ql).
// A profile for another image digest describes other bytes: never use it.
export function loadProfiles(ledger, root) {
  const profiles = new Map()
  for (const env of ledger.environments) {
    if (!env.profile) continue
    const file = join(root, env.profile.path)
    if (!existsSync(file)) { profiles.set(env.id, { status: 'missing' }); continue }
    try {
      const profile = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(profile.schema, 1)
      for (const key of ['environment', 'arch', 'image']) assert.ok(typeof profile[key] === 'string' && profile[key].length > 0)
      assert.ok(profile.packages && typeof profile.packages === 'object' && !Array.isArray(profile.packages))
      const packages = new Map()
      for (const [name, item] of Object.entries(profile.packages)) {
        assert.ok(name.length > 0 && name.length <= 200 && typeof item?.source === 'string' && item.source.length > 0 &&
          item.source.length <= 200 && typeof item.version === 'string' && typeof item.hasCode === 'boolean')
        packages.set(name, { source: item.source, version: item.version, hasCode: item.hasCode })
      }
      const pinned = pointer(JSON.parse(readFileSync(join(root, env.profile.pin.file), 'utf8')), env.profile.pin.pointer)
      profiles.set(env.id, profile.image === pinned ? { status: 'ok', packages } : { status: 'stale' })
    } catch {
      profiles.set(env.id, { status: 'invalid' })
    }
  }
  return profiles
}

export function environmentFor(ledger, resultId) {
  const matches = ledger.environments.filter(env => matchesAny(env.results, resultId))
  assert.ok(matches.length <= 1, `${resultId} matches more than one ledger environment`)
  return matches[0]
}

// Package name inside one scan result. Trivy components carry a package type
// segment (ubuntu, gobinary, node-pkg ...); Grype/OSV/CNA components do not.
export function packageName(result, finding) {
  const component = finding.component
  let rest = component.startsWith(result.name + '/') ? component.slice(result.name.length + 1)
    : component.includes('/') ? component.slice(component.indexOf('/') + 1) : component
  if (finding.tool === 'pinned-trivy' && rest.includes('/')) rest = rest.slice(rest.indexOf('/') + 1)
  assert.ok(rest.length > 0, 'finding has no package name')
  return rest
}

const severityOf = value => String(value || '').toUpperCase()
const isHigh = severity => ['HIGH', 'CRITICAL'].includes(severity)
const isUnrated = severity => ['', 'UNKNOWN', 'UNSPECIFIED'].includes(severity)
// Scanner "fixed" values that are not package versions (for example a CVE
// publication date) cannot be installed and are not an official fix.
export const usableFixed = value => String(value || '').split(/,\s*/).map(x => x.trim())
  .some(x => /\d/.test(x) && !/^\d{4}-\d{2}-\d{2}$/.test(x))
// A header- or data-only package is still affected when the defect is in the
// header/data itself. Network "header" wording alone is not enough.
export const headerOrDataDefect = text => /\buapi\b|user[- ]?space (?:api|abi)|\bheader files?\b|\binclude\/|\.h\b|\bkernel headers?\b|\blocale (?:data|definition) files?\b|\btranslation files?\b/i.test(String(text || ''))

export function judge({ tier, sensitive, unregistered, high, unrated, fix }) {
  if (tier === 'P4') return { decision: 'record', reasons: ['no-code'] }
  if (unregistered) return { decision: 'notify', reasons: ['unregistered'] }
  if (tier === 'P1') return { decision: 'notify', reasons: ['product'] }
  const reasons = []
  if (fix) reasons.push('fix')
  if (tier === 'P2') {
    if (high) reasons.push('high')
    if (unrated) reasons.push('unrated')
  } else if (sensitive && high) reasons.push('sensitive-high')
  return reasons.length ? { decision: 'notify', reasons } : { decision: 'summary', reasons: ['below-threshold'] }
}

export function updatesFrom(reports) {
  const updates = new Map()
  for (const report of reports) for (const result of report.results || []) {
    if (!result.name?.startsWith('updates/') || result.status === 'error') continue
    updates.set(result.name, (result.updates || [])[0] || null)
  }
  return updates
}

function classifyFinding(env, profile, result, finding, updates) {
  const binary = packageName(result, finding)
  const info = profile?.status === 'ok' ? profile.packages.get(binary) : undefined
  // The package profile wins; otherwise the scanner's source name (Trivy
  // SrcName), and only then the binary name itself.
  const source = info?.source || finding.source || binary
  const exception = env?.exceptions.find(x => matchesAny(x.match, source) || matchesAny(x.match, binary))
  let tier = exception?.tier ?? env?.tier ?? null
  const sensitive = exception?.sensitive ?? env?.sensitive ?? false
  const unregistered = tier === null
  if (unregistered) tier = 'P2'
  const severity = severityOf(finding.severity)
  let raised = false
  if (!unregistered && tier !== 'P1' && info?.hasCode === false) {
    if (headerOrDataDefect(`${finding.summary} ${finding.id}`)) { tier = 'P2'; raised = true } else tier = 'P4'
  }
  let fix = false, officialFix = ''
  const kind = env?.fix.kind ?? 'package'
  if (kind === 'package') { fix = usableFixed(finding.fixed); officialFix = fix ? finding.fixed : '' }
  else if (kind === 'release') {
    const update = updates.get(env.fix.source)
    if (update) { fix = true; officialFix = `${update.name} ${update.latest}` }
  }
  const verdict = judge({ tier, sensitive, unregistered, high: isHigh(severity), unrated: isUnrated(severity), fix })
  // Notified only because an official fix exists: no other rule applies.
  const fixOnly = verdict.decision === 'notify' && verdict.reasons.length === 1 && verdict.reasons[0] === 'fix'
  if (raised) verdict.reasons.unshift('header-data-defect')
  return { binary, source, tier, sensitive, unregistered, severity: severity || 'UNKNOWN', fix, officialFix, exception: exception?.id || '', fixOnly, ...verdict }
}

// Re-capturing one pinned image fixes every environment that is profiled from
// it (for example Ubuntu amd64 and arm64), so they share one fix group.
export function fixGroupOf(ledger, env) {
  const id = env.profile ? `${env.profile.pin.file}#${env.profile.pin.pointer}` : env.id
  const members = ledger.environments.filter(x => x.fix.kind === 'package' &&
    (x.profile ? `${x.profile.pin.file}#${x.profile.pin.pointer}` : x.id) === id).map(x => x.id).sort()
  return { key: sha(['pinned-impact-fix', id]), id, environments: members }
}
export const updateKey = name => sha(['pinned-input-security', 'update', name])

export function oldKey(component) {
  return sha(['pinned-input-security', 'vulnerability', component])
}

const gapNames = result => new Set((result.gaps || []).map(gap => String(gap).split('@')[0]))

// Groups findings into environment x source package entries. CPU variants of
// one environment and binaries of one source share an entry.
//
// route says where a "notify" entry is tracked: its own issue (individual),
// one issue per fix group when an official fix is the only reason (group), or
// the tool's update-candidate issue for release-fixed tools (update).
export function classify(reports, { ledger, profiles = new Map() }) {
  const updates = updatesFrom(reports)
  const environments = new Map(), entries = new Map(), oldKeys = new Map()
  const environment = (id, env) => {
    if (!environments.has(id)) environments.set(id, { id, env, results: [], complete: true, gaps: new Set(), profile: env?.profile ? profiles.get(env.id)?.status || 'missing' : '' })
    return environments.get(id)
  }
  for (const report of reports) for (const result of report.results || []) {
    if (result.name?.startsWith('updates/')) continue
    const resultId = `${report.group}/${result.name}`
    const env = environmentFor(ledger, resultId)
    // A report-level failure has no target names. It is not a finding, but it
    // leaves every environment of that group without a complete scan.
    if (!env && result.status === 'error') continue
    const group = environment(env?.id ?? resultId, env)
    group.results.push(resultId)
    if (result.status === 'error') group.complete = false
    for (const name of gapNames(result)) group.gaps.add(name)
    for (const finding of result.findings || []) {
      const item = classifyFinding(env, profiles.get(env?.id), result, finding, updates)
      const key = sha(['pinned-impact', group.id, item.source])
      if (!entries.has(key)) entries.set(key, { key, environment: group.id, env, source: item.source, binaries: new Set(), results: new Set(), findings: [], oldKeys: new Set(), formerKeys: new Set() })
      const entry = entries.get(key)
      entry.binaries.add(item.binary); entry.results.add(result.name); entry.oldKeys.add(oldKey(finding.component))
      // The key this binary had when it was its own source (before merging).
      if (item.binary !== item.source) entry.formerKeys.add(sha(['pinned-impact', group.id, item.binary]))
      entry.findings.push({ ...item, id: finding.id, installed: finding.installed, fixed: finding.fixed, summary: finding.summary, tool: finding.tool })
      oldKeys.set(oldKey(finding.component), key)
    }
  }
  for (const entry of entries.values()) {
    entry.decision = entry.findings.reduce((best, f) => decisionRank[f.decision] > decisionRank[best] ? f.decision : best, 'record')
    const deciding = entry.findings.filter(f => f.decision === entry.decision)
    entry.tier = deciding.reduce((best, f) => tierRank[f.tier] < tierRank[best] ? f.tier : best, 'P4')
    entry.reasons = [...new Set(deciding.flatMap(f => f.reasons))]
    entry.sensitive = entry.findings.some(f => f.sensitive)
    entry.unregistered = entry.findings.some(f => f.unregistered)
    entry.officialFix = [...new Set(entry.findings.map(f => f.officialFix).filter(Boolean))].sort().join(', ')
    entry.high = new Set(entry.findings.filter(f => isHigh(f.severity)).map(f => f.id)).size
    entry.ids = [...new Set(entry.findings.map(f => f.id))].sort()
    const kind = entry.env?.fix.kind
    entry.route = entry.decision !== 'notify' ? '' : !deciding.every(f => f.fixOnly) ? 'individual'
      : kind === 'package' ? 'group' : kind === 'release' ? 'update' : 'individual'
    if (entry.route === 'group') entry.fixGroup = fixGroupOf(ledger, entry.env)
    if (entry.route === 'update') entry.update = updates.get(entry.env.fix.source).name
  }
  const current = new Set(entries.keys())
  for (const entry of entries.values()) for (const key of entry.formerKeys) if (current.has(key)) entry.formerKeys.delete(key)
  return { environments, entries: [...entries.values()].sort((a, b) => a.key.localeCompare(b.key)), oldKeys }
}

// Only the state that matters for a human decision changes the digest. The
// image digest (context) and scanner description (summary) are left out.
export function individualEntry(entry, envInfo) {
  const counted = entry.findings.filter(f => f.decision !== 'record')
  const findings = [...new Map(counted.map(f => [JSON.stringify([f.id, f.severity, f.installed, f.fixed]), [f.id, f.severity, f.installed, f.fixed]])).values()]
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  const state = { scheme, environment: entry.environment, source: entry.source, tier: entry.tier, decision: entry.decision,
    officialFix: entry.officialFix, findings }
  const results = [...entry.results]
  const env = envInfo?.env
  return { key: entry.key, digest: sha(state), data: { kind: 'vulnerability', scheme, tool: [...new Set(entry.findings.map(f => f.tool))].sort().join(', '),
    component: results.length === 1 ? `${results[0]}/${entry.source}` : `${entry.environment}/${entry.source}`,
    environment: entry.environment, source: entry.source, binaries: [...entry.binaries].sort(), id: entry.ids, tier: entry.tier,
    decision: entry.decision, reasons: entry.reasons, sensitive: entry.sensitive, unregistered: entry.unregistered, officialFix: entry.officialFix,
    findings, summaries: Object.fromEntries(findings.map(([id]) => [id, entry.findings.find(f => f.id === id)?.summary || ''])),
    role: env ? { reason: env.reason, evidence: env.evidence, exception: env.exceptions.find(x => x.id === entry.findings.find(f => f.exception)?.exception) } : null } }
}

export function renderImpact(entry, runURL) {
  const d = entry.data
  const marker = `<!-- ${prefix}:${entry.key} -->`, revision = `<!-- ${prefix}:revision:${entry.digest} -->`
  const role = d.role?.exception || d.role
  const evidence = role?.evidence?.map(x => `${safe(x.file)}:${x.line}`).join(', ') || '台帳に未登録'
  const maxRows = 300
  const rows = d.findings.slice(0, maxRows).map(([id, severity, installed, fixed]) =>
    `| ${safe(id)} | ${safe(severity)} | ${safe(installed || '未提供')} | ${safe(fixed || 'なし')} | ${safe(d.summaries[id]).slice(0, 300)} |`)
  const more = d.findings.length > maxRows ? `\n\n他${d.findings.length - maxRows}件は同じ run の pinned-report artifact を参照してください。` : ''
  const body = `${marker}\n${revision}\n<!-- ${prefix}:scheme:${scheme} -->\n\nGitHub Actions（github-actions[bot]）が定期・手動CIから自動作成した報告です。固定入力の検知を「製品に届く経路」で判定し、個別に通知する条件に当たったものです。\n\n` +
    `- 環境: ${safe(d.environment)}\n- ソースパッケージ: ${safe(d.source)}\n- バイナリ: ${safe(d.binaries.join(', '))}\n` +
    `- 段階: ${d.tier}${d.unregistered ? '（役割が台帳に未登録のため P2 として扱う）' : ''}${d.sensitive ? '・秘密情報やネットワーク入力を扱う' : ''}\n` +
    `- 経路: ${safe(role?.reason || '台帳に未登録。build/security/impact-ledger.json に役割を登録してください。')}\n- 根拠: ${evidence}\n` +
    `- 判定: ${decisionLabels[d.decision]}（${d.reasons.map(x => reasonLabels[x] || x).join('、')}）\n` +
    `- 使える公式修正版: ${safe(d.officialFix || 'なし（ツールに入っているライブラリだけの修正版は数えない）')}\n\n` +
    `| 識別子 | 深刻度 | 検出版 | 修正版（検査元） | 概要 |\n| --- | --- | --- | --- | --- |\n${rows.join('\n')}${more}\n\n` +
    `[検査ログ・証跡](${runURL})\n\n以降の変化（CVE・深刻度・修正版・検出版・段階・判定）だけをコメントに記録します。自動クローズ・再オープンは行いません。`
  return { marker, revision, title: `[Bot][Security: 脆弱性 ${d.tier}] ${d.environment} / ${d.source}`.replaceAll('@', '@​').replace(/[\r\n]/g, ' ').slice(0, 240), body }
}

// One issue per fix group for entries whose only reason to notify is an
// official fix: the action (re-capturing the pinned environment) is shared.
// Only the rows that this action fixes change the digest. A group that has an
// open issue and no rows after complete scans of all its environments is
// published once as empty, so the issue records that nothing is left.
export function fixGroupEntries(classified, ledger = { environments: [] }, issues = []) {
  const groups = new Map()
  for (const env of ledger.environments) if (env.fix.kind === 'package') {
    const group = fixGroupOf(ledger, env)
    const scanned = group.environments.map(id => classified.environments.get(id))
    const open = issues.some(issue => bot(issue) && issue.state !== 'closed' && String(issue.body || '').includes(`<!-- ${prefix}:${group.key} -->`))
    if (open && scanned.every(x => x?.complete)) groups.set(group.key, { ...group, rows: new Map() })
  }
  for (const entry of classified.entries) if (entry.route === 'group') {
    const group = groups.get(entry.fixGroup.key) || { ...entry.fixGroup, rows: new Map() }
    for (const f of entry.findings) if (f.decision === 'notify') {
      const row = [entry.environment, entry.source, f.id, f.severity, f.installed, f.fixed]
      group.rows.set(JSON.stringify(row), row)
    }
    groups.set(group.key, group)
  }
  return [...groups.values()].map(group => {
    const rows = [...group.rows.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    const state = { scheme, kind: 'fix-group', group: group.id, rows }
    return { key: group.key, digest: sha(state), data: { kind: 'fix-group', scheme, tool: 'pinned-inputs', group: group.id,
      environments: group.environments, sources: new Set(rows.map(row => `${row[0]}/${row[1]}`)).size, rows } }
  }).sort((a, b) => a.key.localeCompare(b.key))
}

export function renderFixGroup(entry, runURL) {
  const d = entry.data
  const marker = `<!-- ${prefix}:${entry.key} -->`, revision = `<!-- ${prefix}:revision:${entry.digest} -->`
  const title = `[Bot][Security: 更新でまとめて解消] ${d.environments.join(', ')}`.replaceAll('@', '@​').replace(/[\r\n]/g, ' ').slice(0, 240)
  for (const maxRows of [300, 150, 50, 10]) {
    const rows = d.rows.length ? d.rows.slice(0, maxRows).map(row => `| ${row.map(x => safe(x || '未提供')).join(' | ')} |`)
      : ['| なし | | | | | |', '', 'この回の完全な検査では、固定入力の更新でまとめて解消する検出はありません。自動では閉じません。対応の記録を確かめ、閉じるかどうかを判断してください。']
    const more = d.rows.length > maxRows ? `\n\n他${d.rows.length - maxRows}件は同じ run の pinned-report artifact と環境ごとのまとめを参照してください。` : ''
    const body = `${marker}\n${revision}\n<!-- ${prefix}:scheme:${scheme} -->\n\nGitHub Actions（github-actions[bot]）が定期・手動CIから自動作成した報告です。次の検出は「使える公式修正版あり」だけが通知の理由です。固定した入力を新しい版にする（保存環境の取り直し、または \`build/locks/\` などの固定値の更新）とまとめて解消するため、1件にまとめています。\n\n` +
      `- 環境: ${safe(d.environments.join(', '))}\n- 固定値: ${safe(d.group)}\n- ソースパッケージ: ${d.sources}件\n\n` +
      `| 環境 | ソースパッケージ | 識別子 | 深刻度 | 検出版 | 修正版（検査元） |\n| --- | --- | --- | --- | --- | --- |\n${rows.join('\n')}${more}\n\n` +
      `P1（製品に入る）、High 以上、深刻度が未評価、役割が未登録など、ほかの条件にも当たるものは、環境×ソースパッケージの個別 Issue で追跡します。\n\n` +
      `[検査ログ・証跡](${runURL})\n\n以降の変化（CVE・深刻度・修正版・検出版）だけをコメントに記録します。自動クローズ・再オープンは行いません。`
    if (Buffer.byteLength(body) <= 55_000) return { marker, revision, title, body }
  }
  throw new Error('Fix group report is too large to publish')
}

export function reviewEntries(ledger, today, stale = new Map()) {
  const values = []
  for (const env of ledger.environments) for (const item of [env, ...env.exceptions]) {
    const id = item === env ? env.id : `${env.id}#${item.id}`
    const moved = stale.get(id) || []
    if (item.review >= today && !moved.length) continue
    const why = [item.review < today ? `台帳の見直し期限 ${item.review} を過ぎました。` : '',
      moved.length ? `根拠のファイル（記録した行: ${moved.join(', ')}）に、記録した記述が見つかりません。` : ''].join('')
    const data = { kind: 'ledger-review', tool: 'pinned-inputs', component: `impact-ledger/${id}`,
      detail: `${why}段階: ${item.tier ?? env.tier ?? '未設定'}。理由: ${item.reason} 根拠: ${item.evidence.map(x => `${x.file}:${x.line}`).join(', ')}。現行の配布手順と照らして判断を確かめ、${ledgerPath} の根拠と review を更新してください。` }
    values.push({ key: sha(['pinned-impact-ledger-review', id]), digest: sha(data), data })
  }
  return values
}

// ---- Per-environment summaries ---------------------------------------------

export const summaryMarker = envId => `<!-- ${prefix}:summary:${sha(['pinned-impact-summary', envId])} -->`
const stateTag = `<!-- ${prefix}:summary-state:`

export function readState(body) {
  const encoded = String(body || '').match(/<!-- omni-security-monitor:v1:summary-state:([A-Za-z0-9+/=]+) -->/)?.[1]
  if (!encoded) return { entries: {}, absent: {}, adopted: {} }
  try {
    const value = JSON.parse(inflateRawSync(Buffer.from(encoded, 'base64'), { maxOutputLength: 4 * 1024 * 1024 }).toString('utf8'))
    assert.equal(value.v, 1)
    for (const field of ['entries', 'absent', 'adopted']) assert.ok(value[field] && typeof value[field] === 'object' && !Array.isArray(value[field]))
    for (const key of [...Object.keys(value.entries), ...Object.keys(value.absent), ...Object.keys(value.adopted)]) assert.match(key, /^[a-f0-9]{64}$/)
    for (const number of Object.values(value.adopted)) assert.ok(Number.isSafeInteger(number) && number > 0)
    return value
  } catch {
    // A damaged state never blocks notification; absence counting restarts.
    return { entries: {}, absent: {}, adopted: {} }
  }
}

// Absence is counted only on complete scans of the environment. A binary that
// lost scanner coverage (partial result gap) is not counted as fixed. A key
// merged into its source package (merged) did not disappear: it is dropped.
export function nextState(previous, envInfo, current, issueNumbers, merged = new Set()) {
  const state = { v: 1, entries: {}, absent: {}, adopted: { ...previous.adopted } }
  const notices = []
  for (const entry of current) {
    state.entries[entry.key] = { source: entry.source, binaries: [...entry.binaries].sort(), ids: sha(entry.ids).slice(0, 16),
      ...(issueNumbers.get(entry.key) ? { issue: issueNumbers.get(entry.key) } : {}) }
  }
  const seen = new Set(current.map(entry => entry.key))
  const earlier = new Map([...Object.entries(previous.absent), ...Object.entries(previous.entries).map(([key, value]) => [key, { ...previous.absent[key], ...value, count: previous.absent[key]?.count || 0 }])])
  for (const [key, value] of earlier) {
    if (seen.has(key) || merged.has(key)) continue
    const binaries = Array.isArray(value.binaries) ? value.binaries : []
    const uncovered = binaries.length > 0 && binaries.every(name => envInfo.gaps.has(name))
    if (!envInfo.complete || uncovered) { state.absent[key] = { ...value, count: value.count || 0 }; continue }
    // Once reported, the record is dropped on the next complete scan.
    if (value.notified) continue
    const count = (value.count || 0) + 1
    state.absent[key] = { ...value, count }
    if (count >= absenceThreshold) {
      state.absent[key].notified = true
      if (value.issue) notices.push({ key, issue: value.issue, source: value.source, count, ids: String(value.ids || '') })
    }
  }
  for (const key of Object.keys(state.adopted)) if (!state.entries[key] && !state.absent[key]) delete state.adopted[key]
  return { state, notices }
}

const bodyLimit = 60_000

export function renderSummary(envInfo, current, state, runURL, issueNumbers, links = new Map()) {
  const marker = summaryMarker(envInfo.id)
  const env = envInfo.env
  const byDecision = decision => current.filter(entry => entry.decision === decision).sort((a, b) => a.source.localeCompare(b.source))
  const profile = { ok: '有効', missing: 'なし（P4 は判定しない）', stale: '固定値と一致しない（P4 は判定しない）', invalid: '読めない（P4 は判定しない）', '': '対象外' }[envInfo.profile]
  const render = cap => {
    const line = entry => {
      const ids = cap > 0 ? `／CVE: ${entry.ids.slice(0, cap).map(safe).join(', ')}${entry.ids.length > cap ? ` ほか${entry.ids.length - cap}件` : ''}` : ''
      return `- [ ] **${safe(entry.source)}**（${safe([...entry.binaries].sort().join(', '))}）段階 ${entry.tier}${entry.sensitive ? '・印あり' : ''}／検知 ${entry.findings.length}件（High 以上 ${entry.high}）／公式修正版: ${safe(entry.officialFix || 'なし')}${ids}`
    }
    const grouped = entry => ['group', 'update'].includes(entry.route)
    const notify = byDecision('notify').filter(entry => !grouped(entry)).map(entry => `- **${safe(entry.source)}** 段階 ${entry.tier}／検知 ${entry.findings.length}件（High 以上 ${entry.high}）${issueNumbers.get(entry.key) ? `／#${issueNumbers.get(entry.key)}` : '／Issue の作成待ち'}`)
    const fixes = byDecision('notify').filter(grouped).map(entry => `- **${safe(entry.source)}** 段階 ${entry.tier}／検知 ${entry.findings.length}件（High 以上 ${entry.high}）／公式修正版: ${safe(entry.officialFix || 'なし')}／${links.get(entry.key) || (entry.route === 'group' ? '更新でまとめて解消する Issue の作成待ち' : '更新候補の Issue の作成待ち')}`)
    const summary = byDecision('summary').map(line)
    const record = byDecision('record').map(entry => `- **${safe(entry.source)}**（${safe([...entry.binaries].sort().join(', '))}）検知 ${entry.findings.length}件（High 以上 ${entry.high}）`)
    const absent = Object.values(state.absent).filter(x => x.count > 0).sort((a, b) => String(a.source).localeCompare(String(b.source)))
      .map(x => `- **${safe(x.source)}**: 完全な検査で ${x.count} 回続けて未検出${x.issue ? `（#${x.issue}）` : ''}`)
    const section = (title, items, empty) => `### ${title}（${items.length}）\n\n${items.length ? items.join('\n') : empty}`
    return [
      `GitHub Actions（github-actions[bot]）が自動で更新する、環境ごとのまとめです。検査のたびに本文を書き換え、コメントは追加しません。本文のチェックや編集は保持されません。`,
      `- 環境: ${safe(envInfo.id)}\n- 既定の段階: ${env ? `${env.tier ?? '未設定（例外にない部品は未登録）'}${env.sensitive ? '・秘密情報やネットワーク入力を扱う' : ''}` : '台帳に未登録'}\n- 経路: ${safe(env?.reason || '台帳に未登録')}\n- パッケージの記録: ${profile}\n- 最新の検査: ${envInfo.complete ? '完全' : '一部が失敗（検出が消えたかどうかを数えない）'}`,
      section('個別に通知しているもの', notify, 'なし'),
      section('修正版の適用でまとめて解消するもの（使える公式修正版だけが通知の理由）', fixes, 'なし'),
      section('まとめのみ（状態が変わると個別通知に上がる）', summary, 'なし'),
      section('記録のみ（実行コードを含まない）', record, 'なし'),
      section('検出が消えたもの', absent, 'なし'),
      `全件と入力・DBの証跡は検査 run の pinned-report / pinned-evidence artifact にあります。段階の基準と台帳の書き方は docs/development/pinned-input-security.md を参照してください。`,
    ].join('\n\n')
  }
  for (const cap of [200, 50, 10, 0]) {
    const content = render(cap)
    // Compressed: one summary may track hundreds of packages within one body.
    const encoded = deflateRawSync(JSON.stringify(state), { level: 9 }).toString('base64')
    const digest = sha([content, state])
    const revision = `<!-- ${prefix}:revision:${digest} -->`
    const body = `${marker}\n${revision}\n<!-- ${prefix}:scheme:${scheme} -->\n${stateTag}${encoded} -->\n\n${content}\n\n[最新の更新の検査ログ](${runURL})`
    if (Buffer.byteLength(body) <= bodyLimit) {
      return { marker, revision, body, title: `[Bot][Security: まとめ] 固定入力 ${envInfo.id}`.replaceAll('@', '@​').slice(0, 240) }
    }
  }
  throw new Error('Environment summary is too large to publish')
}

// ---- Publication of summaries, absence notices and migration ---------------

const bot = issue => issue.user?.login === 'github-actions[bot]' && !issue.pull_request
const markerKey = body => String(body || '').match(/^<!-- omni-security-monitor:v1:([a-f0-9]{64}) -->/)?.[1]

export function isLegacyPinned(issue) {
  return bot(issue) && Boolean(markerKey(issue.body)) && String(issue.body).includes('固定入力の自動照合結果です') &&
    !String(issue.body).includes(`${prefix}:scheme:${scheme}`)
}

// The newest scheme issue for a key, or the issue that takes over from the
// legacy per-package issues for that key.
export function aliasesFor(issues, classified, notifyKeys) {
  const legacy = issues.filter(isLegacyPinned)
  const states = new Map()
  for (const issue of issues.filter(bot)) for (const [envId] of classified.environments) {
    if (String(issue.body || '').includes(summaryMarker(envId))) states.set(envId, readState(issue.body))
  }
  const aliases = new Map()
  for (const entry of classified.entries) {
    if (!notifyKeys.has(entry.key)) continue
    if (issues.some(issue => bot(issue) && String(issue.body || '').includes(`<!-- ${prefix}:${entry.key} -->`))) continue
    const adopted = states.get(entry.environment)?.adopted?.[entry.key]
    const candidates = legacy.filter(issue => entry.oldKeys.has(markerKey(issue.body)))
    const chosen = candidates.find(issue => issue.number === adopted) ||
      candidates.filter(issue => issue.state !== 'closed').sort((a, b) => a.number - b.number)[0] ||
      candidates.filter(issue => issue.state === 'closed').sort((a, b) => b.number - a.number)[0]
    if (chosen) aliases.set(entry.key, chosen)
  }
  return aliases
}

async function listComments(api, number) {
  const all = []
  for (let page = 1; ; page++) {
    assert.ok(page <= 100, 'GitHub pagination limit reached')
    const batch = await api('GET', `issues/${number}/comments?per_page=100&page=${page}`)
    assert.ok(Array.isArray(batch), 'invalid GitHub list response')
    all.push(...batch)
    if (batch.length < 100) return all
  }
}

const hasBotComment = async (api, number, marker) =>
  (await listComments(api, number)).some(comment => comment.user?.login === 'github-actions[bot]' && String(comment.body || '').includes(marker))

// Legacy reports name the component in the body ("- 対象: ...", escaped) and
// at the end of the title, which may be truncated.
export function legacyComponent(issue) {
  const line = String(issue.body || '').match(/^- 対象: (.+)$/m)?.[1]
  if (line) return line.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))).replaceAll('@\u200b', '@')
  return String(issue.title || '').split(' / ').at(-1) || ''
}

function componentResult(component, resultIds) {
  // Legacy titles end with " / <component>". Map it back to a scan result.
  return resultIds.filter(id => {
    const name = id.slice(id.indexOf('/') + 1)
    return component.startsWith(name + '/') || (id === 'native/native-libraries' && component.startsWith('native/')) ||
      (id.startsWith('native/advisories/') && component === name.slice('advisories/'.length))
  }).sort((a, b) => b.length - a.length)[0]
}

export async function publishSummaries(api, { classified, ledger, issues, runURL, budget, notifyKeys, aliases }) {
  const result = { summariesCreated: 0, summariesUpdated: 0, absenceNotices: 0, migrated: 0, regrouped: 0, pending: 0 }
  const botIssues = issues.filter(bot)
  const byMarker = key => botIssues.filter(issue => String(issue.body || '').includes(`<!-- ${prefix}:${key} -->`))
    .sort((a, b) => (a.state === 'closed') - (b.state === 'closed') || b.number - a.number)[0]
  const individual = new Map()
  for (const entry of classified.entries) {
    const found = byMarker(entry.key) || aliases.get(entry.key)
    if (found && notifyKeys.has(entry.key)) individual.set(entry.key, found.number)
  }
  // Entries notified only for an official fix are tracked by their fix-group
  // issue, or by the update-candidate issue of a release-fixed tool.
  const grouped = new Map(), links = new Map()
  for (const entry of classified.entries) {
    const found = entry.route === 'group' ? byMarker(entry.fixGroup.key) : entry.route === 'update' ? byMarker(updateKey(entry.update)) : undefined
    if (!found) continue
    grouped.set(entry.key, found.number)
    links.set(entry.key, `${entry.route === 'group' ? '更新でまとめて解消' : `更新候補（${safe(entry.update)}）`} #${found.number}`)
  }
  const merged = new Set(classified.entries.flatMap(entry => [...entry.formerKeys]))
  const summaries = new Map()
  for (const issue of botIssues) for (const [envId] of classified.environments) {
    if (String(issue.body || '').includes(summaryMarker(envId)) && (!summaries.has(envId) || issue.state !== 'closed')) summaries.set(envId, issue)
  }
  const isGrouped = entry => ['group', 'update'].includes(entry.route)
  const trackedAt = entry => notifyKeys.has(entry.key) ? individual.get(entry.key)
    : isGrouped(entry) ? grouped.get(entry.key) : summaries.get(entry.environment)?.number
  const where = (entry, target) => notifyKeys.has(entry.key) ? `#${target}（${safe(entry.environment)} / ${safe(entry.source)}）`
    : entry.route === 'group' ? `固定入力の更新でまとめて解消する #${target}`
      : entry.route === 'update' ? `固定したツール（${safe(entry.update)}）の更新候補 #${target}` : `環境ごとのまとめ #${target}`
  // Summaries of environments that no longer produce results keep their state.
  const plans = []
  for (const [envId, envInfo] of classified.environments) {
    const current = classified.entries.filter(entry => entry.environment === envId)
    const existing = summaries.get(envId)
    const previous = readState(existing?.body)
    if (!current.length && !existing) continue
    const { state, notices } = nextState(previous, envInfo, current, individual, merged)
    for (const entry of current) if (aliases.get(entry.key) && notifyKeys.has(entry.key)) state.adopted[entry.key] = aliases.get(entry.key).number
    const view = renderSummary(envInfo, current, state, runURL, individual, links)
    plans.push({ envId, existing, view, notices, changed: !String(existing?.body || '').includes(view.revision) })
  }
  let remaining = budget
  const writes = []
  for (const plan of plans) if (plan.changed) {
    if (remaining <= 0) { result.pending++; continue }
    remaining--; writes.push(plan)
  }
  const comments = []
  // Only open issues get the notice; the marker includes the vanished CVE set
  // so a later, different disappearance is reported again.
  for (const plan of plans) for (const notice of plan.notices) if (botIssues.some(x => x.number === notice.issue && x.state !== 'closed')) comments.push({ number: notice.issue,
    marker: `<!-- ${prefix}:absent:${notice.key}:${notice.ids} -->`,
    body: `<!-- ${prefix}:absent:${notice.key}:${notice.ids} -->\n\n完全な検査で ${notice.count} 回続けて、この Issue の検出（${safe(notice.source)}）がありませんでした。自動では閉じません。対応の記録を確かめ、閉じるかどうかを判断してください。`,
    kind: 'absenceNotices' })
  // Legacy per-package issues: point to the new unit once, never close them.
  const aliased = new Set([...aliases.values()].map(issue => issue.number))
  const resultIds = [...classified.environments.values()].flatMap(x => x.results)
  for (const issue of botIssues.filter(x => isLegacyPinned(x) && x.state !== 'closed' && !aliased.has(x.number)).sort((a, b) => a.number - b.number)) {
    const key = classified.oldKeys.get(markerKey(issue.body))
    const entry = classified.entries.find(x => x.key === key)
    let text
    if (entry) {
      const target = trackedAt(entry)
      if (!target) { result.pending++; continue }
      text = notifyKeys.has(entry.key)
        ? `通知の単位を「環境×ソースパッケージ」に変更しました。この検出は ${where(entry, target)}で追跡します。この Issue には今後、自動で書き込みません。`
        : isGrouped(entry)
          ? `通知の単位を「環境×ソースパッケージ」に変更しました。この検出は使える公式修正版だけが通知の理由のため、${where(entry, target)} で追跡します。この Issue には今後、自動で書き込みません。閉じるかどうかは対応の記録を確かめて判断してください。`
          : `通知の単位を「環境×ソースパッケージ」に変更しました。この検出は製品への影響の経路で「${decisionLabels[entry.decision]}」と判定され、環境ごとのまとめ #${target} に載せます。この Issue には今後、自動で書き込みません。閉じるかどうかは対応の記録を確かめて判断してください。`
    } else {
      const component = legacyComponent(issue)
      const resultId = component && componentResult(component, resultIds)
      const envId = resultId && (environmentFor(ledger, resultId)?.id ?? resultId)
      const envInfo = envId && classified.environments.get(envId)
      if (!envInfo?.complete) continue
      const target = summaries.get(envId)?.number
      text = `通知の単位を「環境×ソースパッケージ」に変更しました。最新の完全な検査で、この Issue の検出はありませんでした${target ? `（環境ごとのまとめ #${target}）` : ''}。この Issue には今後、自動で書き込みません。自動では閉じません。閉じるかどうかは対応の記録を確かめて判断してください。`
    }
    const marker = `<!-- ${prefix}:migrated:${scheme} -->`
    comments.push({ number: issue.number, marker, body: `${marker}\n\n${text}`, kind: 'migrated' })
  }
  // Open issues of the current scheme whose unit changed: an individual issue
  // whose only reason is now an official fix, or a binary issue merged into its
  // source package. Point to the new place once per target; never close them.
  const pointed = new Set()
  for (const entry of classified.entries) for (const key of [...(isGrouped(entry) ? [entry.key] : []), ...entry.formerKeys]) {
    const issue = byMarker(key)
    if (!issue || issue.state === 'closed' || pointed.has(issue.number) || !String(issue.body || '').includes(`${prefix}:scheme:${scheme}`)) continue
    const target = trackedAt(entry)
    if (!target) { result.pending++; continue }
    if (target === issue.number) continue
    pointed.add(issue.number)
    const marker = `<!-- ${prefix}:regrouped:${key}:${target} -->`
    const text = key === entry.key
      ? `通知の単位を見直しました。この検出は「使える公式修正版あり」だけが通知の理由のため、${where(entry, target)} で追跡します。通知の条件が変わったとき（High 以上が出たなど）は、この Issue で再び追跡します。`
      : `通知の単位を見直しました。同じソースパッケージ（${safe(entry.source)}）のバイナリを1件にまとめ、この検出は ${where(entry, target)} で追跡します。この Issue には今後、自動で書き込みません。`
    comments.push({ number: issue.number, marker, kind: 'regrouped',
      body: `${marker}\n\n${text}自動では閉じません。閉じるかどうかは対応の記録を確かめて判断してください。` })
  }
  for (const comment of comments) {
    if (remaining <= 0) { result.pending++; continue }
    if (await hasBotComment(api, comment.number, comment.marker)) continue
    await api('POST', `issues/${comment.number}/comments`, { body: comment.body })
    remaining--; result[comment.kind]++
  }
  // State is written after the notices it records; a lost write is repeated
  // safely because every notice is checked against existing Bot comments.
  for (const plan of writes) {
    if (plan.existing && plan.existing.state !== 'closed') {
      await api('PATCH', `issues/${plan.existing.number}`, { title: plan.view.title, body: plan.view.body })
      result.summariesUpdated++
    } else {
      await api('POST', 'issues', { title: plan.view.title, body: plan.view.body })
      result.summariesCreated++
    }
  }
  return result
}
