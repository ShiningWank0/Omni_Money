import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { bounded, privateAppEnvironment, watchExit } from './wails-dev-integration.mjs'
import { ownedBinary } from './wails-native-integration.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

export function requireMacCI(platform, env) {
  assert.equal(platform, 'darwin', 'macOS native startup only')
  assert.equal(env.GITHUB_ACTIONS, 'true', 'CI only; never launch against a developer profile')
  assert.ok(env.RUNNER_TEMP && env.DEVELOPER_DIR, 'The CI runner and fixed Xcode are required')
}

export function hasOwnedWindow(rows, pid) {
  assert.ok(Array.isArray(rows), 'Invalid native window inventory')
  assert.ok(rows.every(row => row.pid === pid && Number.isInteger(row.layer) &&
    Number.isFinite(row.width) && Number.isFinite(row.height)), 'Invalid owned window metadata')
  return rows.some(row => row.layer === 0 && row.width > 0 && row.height > 0)
}

// The release target, not the host CPU, decides the expected Go architecture.
// An x86_64 artifact built on Apple silicon is launched through Rosetta 2.
export function macStartupTarget(env, hostArch) {
  const target = { 'darwin/amd64': 'amd64', 'darwin/arm64': 'arm64' }[env.BUILD_PLATFORM]
  assert.ok(target, 'BUILD_PLATFORM must name a macOS release target')
  const host = { x64: 'amd64', arm64: 'arm64' }[hostArch]
  assert.ok(host, 'Unsupported macOS host CPU')
  assert.ok(target === host || (host === 'arm64' && target === 'amd64'), 'This host cannot run the release target')
  return { target, host, execution: target === host ? 'native' : 'rosetta2' }
}

export function verifyMacBuild(info, version, arch) {
  assert.doesNotMatch(info, /^\s*=>/m, 'Replaced native dependencies are not allowed')
  assert.equal([...info.matchAll(/^\s*dep\s+github\.com\/wailsapp\/wails\/v3\s+(\S+)/gm)].map(x => x[1]).join(','), version)
  const tags = new Set((info.match(/^\s*build\s+-tags=(.+)$/m)?.[1] || '').replace(/^"|"$/g, '').split(','))
  for (const tag of ['production', 'desktop', 'libsqlite3', 'sqlite_omit_load_extension']) assert.ok(tags.has(tag), `Missing ${tag} build tag`)
  for (const tag of ['dev', 'bindings', 'server', 'omni_wails_browser', 'purego']) assert.ok(!tags.has(tag), `Wrong ${tag} build tag`)
  for (const setting of ['CGO_ENABLED=1', 'GOOS=darwin', `GOARCH=${arch}`]) {
    assert.ok(info.split('\n').some(line => line.trim().replace(/^build\s+/, '') === setting), `Missing ${setting}`)
  }
}

export async function stopOwnedMacApplication(child, exited, timeout = 10_000) {
  if (!child?.pid) return null
  if (child.exitCode !== null || child.signalCode !== null) return await exited
  // macOS WebKit may leave system-managed XPC processes in the process group.
  // Signal only the ChildProcess we launched, and require its actual exit.
  child.kill('SIGTERM')
  try { return await bounded(exited, timeout, 'The owned macOS application did not stop') }
  catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await bounded(exited, 5000, 'The owned macOS application could not be reaped')
    throw error
  }
}

export function verifyMacTeardown(result) {
  assert.ok(result && ((result.code === 0 && result.signal === null) ||
    (result.code === null && result.signal === 'SIGTERM')), 'The native macOS application terminated abnormally')
}

export async function runMacStartup(argument) {
  requireMacCI(process.platform, process.env)
  const binary = ownedBinary(argument, process.env.RUNNER_TEMP)
  const command = (program, args, env = process.env) => {
    const result = spawnSync(program, args, { env, cwd: root, encoding: 'utf8', timeout: 60_000, maxBuffer: 2 * 1024 * 1024 })
    assert.equal(result.status, 0, result.stderr || result.error?.message || `${program} failed`)
    return result.stdout
  }
  const version = command('go', ['list', '-mod=readonly', '-m', '-f', '{{.Version}}{{if .Replace}} replaced{{end}}', 'github.com/wailsapp/wails/v3']).trim()
  assert.match(version, /^v3\.\d+\.\d+$/)
  const info = command('go', ['version', '-m', binary])
  const platform = macStartupTarget(process.env, process.arch)
  verifyMacBuild(info, version, platform.target)
  const digest = () => createHash('sha256').update(readFileSync(binary)).digest('hex')
  const before = digest()
  const directory = mkdtempSync(join(process.env.RUNNER_TEMP, 'omni-wails-macos-'))
  const output = join(root, '.oss-cache/wails-macos-results')
  mkdirSync(output, { recursive: true, mode: 0o700 })
  const env = privateAppEnvironment(directory, process.env)
  env.HOME = join(directory, 'home')
  for (const key of ['HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'TMPDIR']) mkdirSync(env[key], { recursive: true, mode: 0o700 })
  let app, exited, failure, termination, windowCreated = false, stable = false, findingWindow = true, ownedWindowRemoved = false
  const log = openSync(join(output, 'startup.log'), 'w', 0o600)
  const inspector = join(directory, 'inspect-owned-windows')
  try {
    command('xcrun', ['swiftc', '-parse-as-library', join(root, 'scripts/wails-macos-windows.swift'), '-o', inspector])
    app = spawn(binary, [], { cwd: directory, env, detached: true, stdio: ['ignore', log, log] })
    exited = watchExit(app)
    exited.catch(() => {})
    const stopped = exited.then(result => { throw new Error(`Native app exited during startup: ${JSON.stringify(result)}`) })
    stopped.catch(() => {})
    await bounded(Promise.race([stopped, (async () => {
      while (findingWindow && app.exitCode === null && app.signalCode === null) {
        if (hasOwnedWindow(JSON.parse(command(inspector, [String(app.pid)])), app.pid)) return
        await delay(250)
      }
      throw new Error('Native window discovery stopped before a window was created')
    })()]), 45_000, 'The packaged macOS app did not create an owned native window')
    windowCreated = true
    await Promise.race([stopped, delay(5000)])
    stable = true
    assert.doesNotMatch(readFileSync(join(output, 'startup.log'), 'utf8'), /panic:|fatal error:|Terminating app due to uncaught exception/)
    assert.equal(digest(), before, 'The tested distribution binary changed')
  } catch (error) { failure = error }
  finally {
    findingWindow = false
    try {
      termination = await stopOwnedMacApplication(app, exited)
      if (app?.pid) verifyMacTeardown(termination)
      if (windowCreated) {
        await bounded((async () => {
          while (hasOwnedWindow(JSON.parse(command(inspector, [String(app.pid)])), app.pid)) await delay(100)
        })(), 5000, 'The owned macOS application window remained after process exit')
        ownedWindowRemoved = true
      }
    } catch (error) { failure ||= error }
    closeSync(log)
    if (!app?.pid || app.exitCode !== null || app.signalCode !== null) {
      try { rmSync(directory, { recursive: true, force: true }) } catch (error) { failure ||= error }
    } else failure ||= new Error('The owned application is still alive; its private data cannot be removed safely')
    writeFileSync(join(output, 'result.json'), JSON.stringify({ passed: !failure, wails: version, binarySHA256: before,
      windowCreated, stableAfterWindowCreation: stable, ownedProcessStopped: !!termination, ownedWindowRemoved,
      termination, isolatedDataRemoved: !existsSync(directory),
      target: platform.target, host: platform.host, execution: platform.execution,
      coverage: platform.execution === 'native'
        ? 'native startup smoke; full macOS UI interaction is not covered'
        : 'x86_64 startup smoke under Rosetta 2 on Apple silicon; Intel hardware and full macOS UI interaction are not covered',
      error: failure?.message || null }, null, 2) + '\n')
  }
  if (failure) throw failure
  console.log('Packaged macOS app created a native window and survived startup without a crash')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runMacStartup(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1 })
}
