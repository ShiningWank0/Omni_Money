import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { govulncheckCommand } from './run-govulncheck.mjs';
import { auditPatchedPicomatch } from './verify-picomatch-patch.mjs';

// Required reports produced by the normal CI workflow. Development runtime
// diagnostics run manually while Issue #299 waits for the official Wails fix.
export const scans = ['npm', 'gosec-desktop', 'gosec-server', 'govulncheck-desktop', 'govulncheck-server', 'trivy', 'fuzz-csv', 'fuzz-json', 'fuzz-image', 'formal-ledger'];
export const developmentScans = ['govulncheck-dev'];
export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const requireValue = (condition, message) => { if (!condition) throw new Error(message); };
const high = value => ['HIGH', 'CRITICAL'].includes(String(value).toUpperCase());
const text = value => String(value ?? '').slice(0, 1000);

function finding(tool, id, component, severity, installed, fixed, summary, context) {
  requireValue(id && component, 'finding identity missing');
  return { tool, id: text(id), component: text(component), severity: text(severity),
    installed: text(installed), fixed: text(fixed), summary: text(summary), context: text(context) };
}

// govulncheck emits a stream of pretty-printed JSON objects, not JSONL.
export function jsonStream(input) {
  const values = [];
  let start = 0, depth = 0, quoted = false, escaped = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (depth === 0) {
      if (/\s/.test(c)) continue;
      requireValue(c === '{', 'invalid JSON stream');
      start = i;
    }
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
    if (depth === 0) values.push(JSON.parse(input.slice(start, i + 1)));
  }
  requireValue(depth === 0 && !quoted && values.length > 0, 'incomplete JSON stream');
  return values;
}

// Parts of the server image (Dockerfile) that the pinned input monitoring
// (scripts/pinned-security.mjs) already judges and notifies: the OS packages of
// the pinned runtime base image (images/alpine-runtime, or any other Dockerfile
// base image it adds) and the Go binaries built from the root go.mod with the
// go.mod toolchain (modules/go.mod and modules/Go-toolchain). Their findings
// keep failing this gate but are not reported again as CI issues. Anything
// else in the image stays reported here.
export const pinnedGoBinaries = ['app/omni_money_server', 'usr/local/libexec/omni-money/draft-image-worker'];
export function pinnedCoverage(result) {
  if (result.Class === 'os-pkgs' && result.Type === 'alpine') return 'images';
  if (result.Class === 'lang-pkgs' && result.Type === 'gobinary' && pinnedGoBinaries.includes(String(result.Target || '').replace(/^\/+/, ''))) return 'modules';
  return '';
}

export function parseReport(scan, input, root = process.cwd()) {
  if (scan.startsWith('govulncheck-')) {
    const messages = jsonStream(input);
    requireValue(messages[0].config?.protocol_version === 'v1.0.0' &&
      messages[0].config.scan_level === 'symbol' && messages.some(m => m.SBOM?.roots?.length), 'incomplete govulncheck report');
    const advisories = new Map(messages.filter(m => m.osv).map(m => [m.osv.id, m.osv]));
    for (const { finding: f } of messages.filter(m => m.finding)) {
      requireValue(f.osv && Array.isArray(f.trace) && f.trace[0]?.module, 'invalid Go finding');
    }
    return messages.filter(m => m.finding?.trace?.[0]?.function).map(({ finding: f }) => {
      const frame = f.trace[0];
      requireValue(advisories.has(f.osv), 'Go advisory missing');
      return finding('govulncheck', f.osv, frame.module, 'UNSPECIFIED', frame.version, f.fixed_version,
        advisories.get(f.osv).summary || '到達可能な脆弱性', scan);
    });
  }
  const data = JSON.parse(input);
  if (scan === 'npm') {
    requireValue(data.auditReportVersion === 2 && !data.error && data.vulnerabilities &&
      data.metadata?.vulnerabilities, 'invalid npm audit report');
    requireValue(Number.isInteger(data.metadata.vulnerabilities.high) && Number.isInteger(data.metadata.vulnerabilities.critical),
      'invalid npm vulnerability totals');
    const result = [];
    for (const [name, v] of Object.entries(data.vulnerabilities)) {
      if (!high(v.severity)) continue;
      requireValue(Array.isArray(v.via), 'invalid npm advisory list');
      for (const via of v.via) {
        // String entries point to another vulnerable package in this same report.
        if (typeof via === 'string') {
          requireValue(data.vulnerabilities[via], 'npm dependency advisory missing');
          continue;
        }
        if (!high(via.severity)) continue;
        const id = String(via.url || '').match(/GHSA-[\w-]+/)?.[0] || `npm-${via.source}`;
        requireValue(via.source || id.startsWith('GHSA-'), 'npm advisory identity missing');
        const fix = typeof v.fixAvailable === 'object'
          ? `${v.fixAvailable.name}@${v.fixAvailable.version}${v.fixAvailable.isSemVerMajor ? ' (major update)' : ''}`
          : v.fixAvailable === true ? '修正あり（npm auditを確認）' : '';
        result.push(finding('npm', id, name, via.severity.toUpperCase(), v.range, fix, via.title, 'frontend'));
      }
    }
    requireValue(result.length || !(data.metadata.vulnerabilities.high + data.metadata.vulnerabilities.critical),
      'npm reports vulnerabilities without usable advisories');
    return result;
  }
  if (scan.startsWith('gosec-')) {
    requireValue(data.Stats?.files > 0 && (data.Issues === null || Array.isArray(data.Issues)), 'incomplete gosec report');
    requireValue(!Object.values(data['Golang errors'] || {}).some(errors => errors?.length), 'gosec compilation errors');
    requireValue((data.Issues || []).every(v => ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(v.severity) &&
      v.rule_id && v.file && v.line), 'invalid gosec finding');
    return (data.Issues || []).filter(v => ['MEDIUM', 'HIGH', 'CRITICAL'].includes(v.severity)).map(v => {
      const file = relative(root, resolve(root, v.file)).replaceAll('\\', '/');
      return finding('gosec', v.rule_id, `${file}:${v.line}`, v.severity, '', '', v.details, scan);
    });
  }
  if (scan === 'trivy') {
    requireValue(data.SchemaVersion === 2 && data.ArtifactName && Array.isArray(data.Results) && data.Results.length,
      'incomplete Trivy report');
    return data.Results.flatMap(result => (result.Vulnerabilities || [])
      .filter(v => high(v.Severity) && v.FixedVersion)
      .map(v => ({ ...finding('trivy', v.VulnerabilityID, `${result.Type}:${v.PkgName}`, v.Severity,
        v.InstalledVersion, v.FixedVersion, v.Title || v.VulnerabilityID, result.Target),
      ...(pinnedCoverage(result) ? { pinned: pinnedCoverage(result) } : {}) })));
  }
  throw new Error('unknown scanner');
}

export function normalize(scan, input, exitCode, root) {
  const report = { schema: 1, scan, status: 'error', findings: [] };
  try {
    requireValue(scans.includes(scan) || developmentScans.includes(scan), 'unknown scanner');
    const findings = parseReport(scan, input, root);
    // JSON govulncheck and the Trivy action use exit 0 even for findings.
    const acceptable = scan.startsWith('govulncheck-') || scan === 'trivy'
      ? exitCode === 0 : exitCode === 0 || (exitCode === 1 && findings.length > 0);
    requireValue(acceptable, 'scanner execution failed');
    report.findings = findings;
    report.status = findings.length ? 'findings' : 'clean';
  } catch {
    // Raw stderr may contain registry URLs or environment details. Keep it in
    // the Actions log, never copy it into a public issue.
    report.error = '検査に失敗、または完全な検査結果を取得できませんでした。実行ログを確認してください。';
  }
  return report;
}

function save(report) {
  mkdirSync('security-reports', { recursive: true });
  writeFileSync(`security-reports/${report.scan}.json`, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
  return report.status !== 'clean';
}

// Fixed target selection keeps workflow matrix data out of shell commands.
export const fuzzTargets = {
  'fuzz-csv': ['./backend/core', 'FuzzCSVFieldLimitReader'],
  'fuzz-json': ['./backend/api', 'FuzzStrictServerJSONKeys'],
  'fuzz-image': ['./backend/core', 'FuzzImageContainer'],
};

export function fuzzReport(scan, exitCode, output = '') {
  requireValue(Object.hasOwn(fuzzTargets, scan), 'unknown fuzz target');
  let completed = false;
  try {
    const [pkg, target] = fuzzTargets[scan];
    const packageName = `omni_money/${pkg.slice(2)}`;
    const events = output.trim().split('\n').map(line => JSON.parse(line));
    const matches = event => event.Package === packageName && event.Test === target;
    const run = events.findIndex(event => matches(event) && event.Action === 'run');
    const pass = events.findIndex(event => matches(event) && event.Action === 'pass');
    const packagePass = events.findIndex(event => event.Package === packageName && !event.Test && event.Action === 'pass');
    completed = run >= 0 && pass > run && packagePass > pass &&
      !events.some(event => event.Action === 'fail' || event.Action === 'skip') &&
      events.some(event => matches(event) && event.Action === 'output' &&
        /fuzz: elapsed: .*execs: [1-9][0-9]* /.test(event.Output));
  } catch { /* Missing, malformed or truncated events must fail closed. */ }
  const clean = exitCode === 0 && completed;
  return { schema: 1, scan, status: clean ? 'clean' : 'error', findings: [],
    ...(clean ? {} : { error: 'Fuzz試験が失敗、または完了しませんでした。再現corpusと実行ログを確認してください。' }) };
}

async function run(tool) {
  if (Object.hasOwn(fuzzTargets, tool)) {
    const [pkg, target] = fuzzTargets[tool];
    const result = spawnSync('go', ['test', '-json', '-run=^$', `-fuzz=^${target}$`, '-fuzztime=120s', '-fuzzminimizetime=10s', '-parallel=1', '-timeout=4m', pkg], {
      encoding: 'utf8', timeout: 6 * 60 * 1000, maxBuffer: 4 * 1024 * 1024, shell: false,
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    return save(fuzzReport(tool, result.error ? null : result.status, result.stdout || ''));
  }
  if (tool === 'trivy') {
    let raw = '';
    try { raw = readFileSync('trivy-report.json', 'utf8'); } catch { /* recorded as an error */ }
    return save(normalize('trivy', raw, process.env.TRIVY_OUTCOME === 'success' ? 0 : 1));
  }
  requireValue(['npm', 'gosec', 'govulncheck', 'govulncheck-dev'].includes(tool), 'unknown scanner');
  let failed = false;
  const selected = tool === 'govulncheck-dev' ? developmentScans : scans.filter(name => name === tool || name.startsWith(`${tool}-`));
  for (const scan of selected) {
    const server = scan === 'govulncheck-dev' ? ['-tags', 'server,omni_wails_browser,dev,desktop,gtk3,libsqlite3,sqlite_omit_load_extension']
      : scan.endsWith('-server') ? ['-tags', 'server']
        : tool === 'npm' ? [] : ['-tags', 'production,desktop,gtk3,libsqlite3,sqlite_omit_load_extension'];
    const command = tool === 'npm' ? ['npm', 'audit', '--json', '--audit-level=high']
      : tool === 'gosec' ? ['go', 'run', '-mod=readonly', `-modfile=${fileURLToPath(new URL('./securitytools/gosec/go.mod', import.meta.url))}`,
        'github.com/securego/gosec/v2/cmd/gosec', '-terse', '-fmt=json', '-severity=medium', ...server, './...']
        : govulncheckCommand('-json', ...server, './...');
    const result = spawnSync(command[0], command.slice(1), {
      cwd: tool === 'npm' ? resolve('frontend') : process.cwd(), encoding: 'utf8',
      timeout: 20 * 60 * 1000, maxBuffer: 32 * 1024 * 1024, shell: false,
    });
    if (result.stderr) process.stderr.write(result.stderr);
    const report = normalize(scan, result.stdout || '', result.error ? null : result.status);
    if (tool === 'npm') {
      mkdirSync('security-reports', { recursive: true });
      writeFileSync('security-reports/npm-audit-raw.json', result.stdout || '');
      try {
        const checked = await auditPatchedPicomatch();
        writeFileSync('security-reports/npm-local-upstream-raw.json', JSON.stringify(checked.upstream, null, 2) + '\n');
        if (report.status !== 'error') {
          report.findings = report.findings.filter(f => !(f.component === 'picomatch' && checked.remediations.some(r => r.id === f.id)));
          report.findings.push(...checked.findings);
          report.remediations = checked.remediations;
          report.upstreamCandidates = checked.candidates;
          report.status = report.findings.length ? 'findings' : 'clean';
        }
      } catch {
        report.status = 'error';
        report.error = '一時修正版のsource・実依存先・元の版のadvisoryを完全に検証できませんでした。';
      }
    }
    failed = save(report) || failed;
  }
  return failed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await run(process.argv[2]) ? 1 : 0;
}
