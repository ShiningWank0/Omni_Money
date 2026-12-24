import assert from 'node:assert/strict'
import { compareVersion } from './pinned-security-inventory.mjs'

const normalize = value => {
  assert.match(value, /^\d+(?:\.\d+){0,3}$/)
  return value.includes('.') ? value : value + '.0'
}

export function classifyCNA(record, source) {
  assert.equal(record.dataType, 'CVE_RECORD'); assert.ok(record.cveMetadata?.cveId)
  if (record.cveMetadata.state === 'REJECTED') return 'unaffected'
  const products = record.containers?.cna?.affected
  if (source.names && !Array.isArray(products)) return 'review'
  assert.ok(Array.isArray(products), 'CNA affected-version data missing')
  const nameOf = x => String(x.product || x.packageName || '').trim().toLowerCase()
  const affected = products.filter(x => source.names ? source.names.includes(nameOf(x)) : nameOf(x).includes(source.product))
  // For an exactly named product, a record that names only other products is
  // not about it. A record without a product name still needs human review.
  if (!affected.length && source.names && products.length && products.every(x => !['', 'n/a'].includes(nameOf(x)))) return 'unaffected'
  // A keyword mention is not sufficient to assert that this product/version
  // is affected, but is retained as an advisory needing human review.
  if (!affected.length) return 'review'
  let uncertain = false
  for (const product of affected) {
    let matched = false
    for (const version of product.versions || []) {
      try {
        assert.ok(!version.changes?.length, 'version transitions need review')
        assert.ok(!version.versionType || ['semver', 'custom'].includes(version.versionType))
        let applies
        if (version.version === '*') applies = true
        else {
          const start = normalize(version.version), installed = normalize(source.version)
          if (version.lessThan || version.lessThanOrEqual) {
            applies = compareVersion(installed, start) >= 0
            if (version.lessThan && version.lessThan !== '*') applies &&= compareVersion(installed, normalize(version.lessThan)) < 0
            if (version.lessThanOrEqual && version.lessThanOrEqual !== '*') applies &&= compareVersion(installed, normalize(version.lessThanOrEqual)) <= 0
          } else applies = compareVersion(installed, start) === 0
        }
        if (!applies) continue
        matched = true
        if (version.status === 'affected') return 'affected'
        if (version.status !== 'unaffected') uncertain = true
      } catch { uncertain = true }
    }
    if (!matched && product.defaultStatus !== 'unaffected') uncertain = true
  }
  return uncertain ? 'review' : 'unaffected'
}

// Product and version decision of NVD's own analysis. 'other': NVD names only
// other products. 'unanalyzed': NVD has not assigned any product yet.
export function classifyNVD(entry, source) {
  const matches = (entry.configurations || []).flatMap(x => x.nodes || []).flatMap(x => x.cpeMatch || []).filter(x => x.vulnerable)
  if (!matches.length) return 'unanalyzed'
  const own = matches.filter(x => String(x.criteria).startsWith(`cpe:2.3:a:${source.cpe}:`))
  if (!own.length) return 'other'
  let uncertain = false
  for (const match of own) {
    try {
      const version = match.criteria.split(':')[5], installed = normalize(source.version)
      const bounds = [['versionStartIncluding', x => x >= 0], ['versionStartExcluding', x => x > 0],
        ['versionEndIncluding', x => x <= 0], ['versionEndExcluding', x => x < 0]]
      const applies = version === '*' ? bounds.every(([key, ok]) => match[key] === undefined || ok(compareVersion(installed, normalize(match[key]))))
        : compareVersion(installed, normalize(version)) === 0
      if (applies) return 'affected'
    } catch { uncertain = true }
  }
  return uncertain ? 'review' : 'unaffected'
}

// NVD often has no CPE for a recent CVE, and old publisher records often have
// no usable version range. Either source saying "affected" is enough.
export function combineDecisions(nvd, cna) {
  if (nvd === 'affected' || cna === 'affected') return 'affected'
  return nvd === 'unanalyzed' ? cna : nvd === 'other' ? 'unaffected' : nvd
}

export function nvdSeverity(entry) {
  for (const key of ['cvssMetricV40', 'cvssMetricV31', 'cvssMetricV30', 'cvssMetricV2']) {
    const metrics = entry.metrics?.[key] || []
    const metric = metrics.find(x => x.type === 'Primary') || metrics[0]
    const severity = metric?.cvssData?.baseSeverity || metric?.baseSeverity
    if (severity) return severity
  }
  return 'UNKNOWN'
}

export function nvdPage(data, start) {
  assert.ok(Number.isInteger(data.totalResults) && data.totalResults >= 0 && data.totalResults <= 10000)
  assert.equal(data.startIndex, start); assert.ok(Array.isArray(data.vulnerabilities))
  assert.ok(data.totalResults === 0 || data.vulnerabilities.length > 0, 'NVD pagination stopped early')
  const ids = data.vulnerabilities.map(x => x.cve?.id)
  assert.ok(ids.every(x => /^CVE-\d{4}-\d+$/.test(x)), 'NVD advisory identity missing')
  return ids
}
