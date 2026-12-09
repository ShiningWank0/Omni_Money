// Run `npm ci` so that npm's bundled tar only ever parses bytes that match the
// lockfile integrity.
//
// npm 12.2.3 depends on tar ^7.5.22. The extraction advisories against tar 7.5.24
// (symlink escapes, PAX header forgery, extraction DoS) are fixed only in tar 8,
// whose stream API npm cannot use. pacote pipes a downloaded tarball into tar.x()
// while it is still computing the integrity, so a tarball that fails the lockfile
// integrity has already been parsed and extracted by the time npm notices.
//
// This script downloads every lockfile tarball without tar, checks the sha512 of
// the whole file against the lockfile, and stores it by digest in a fresh npm
// cache. npm ci then runs with --offline against that cache. pacote reads
// tarballs from the cache by the lockfile digest. Anything missing fails with
// ENOTCACHED instead of reaching the network, so tar sees no other input.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const registryTarball = /^https:\/\/registry\.npmjs\.org\/((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)\/-\/[A-Za-z0-9._-]+\.tgz$/
const sha512Integrity = /^sha512-([A-Za-z0-9+/]{86}==)$/
const maxTarballBytes = 128 * 1024 * 1024
const allowedArguments = new Set(['--ignore-scripts', '--include=dev'])

// Lists the registry tarballs that npm ci would extract for a lockfile v3. It
// rejects every source that npm would fetch from anywhere but the public
// registry, or without a sha512 integrity: git, file and remote URLs alike.
export function lockfileTarballs(lock) {
  assert.equal(lock?.lockfileVersion, 3, 'npm lockfile v3 is required')
  const packages = lock.packages
  assert.ok(packages && typeof packages === 'object', 'lockfile has no packages')
  const linkTargets = new Set()
  for (const [path, entry] of Object.entries(packages)) {
    if (!entry.link) continue
    assert.ok(path.startsWith('node_modules/'), 'unexpected link entry ' + path)
    assert.ok(typeof entry.resolved === 'string' && /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(entry.resolved) &&
      !entry.resolved.split('/').includes('..') && !entry.resolved.startsWith('node_modules/'),
    'link must point at a project directory: ' + path)
    assert.ok(packages[entry.resolved] && !packages[entry.resolved].link, 'link target is missing: ' + path)
    linkTargets.add(entry.resolved)
  }
  const tarballs = new Map()
  for (const [path, entry] of Object.entries(packages)) {
    // The root project, link records and the directories they point at are
    // used in place: npm creates a symlink and extracts nothing.
    if (path === '' || entry.link || linkTargets.has(path)) continue
    assert.ok(/^(?:.+\/)?node_modules\/(?:@[^/]+\/)?[^/]+$/.test(path), 'unexpected lockfile entry ' + path)
    // Bundled dependencies arrive inside their parent's verified tarball.
    if (entry.inBundle) {
      assert.equal(entry.resolved, undefined, 'bundled dependency has its own source: ' + path)
      continue
    }
    const source = registryTarball.exec(entry.resolved ?? '')
    assert.ok(source, 'only public registry tarballs are allowed: ' + path)
    const name = entry.name ?? path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)
    assert.equal(source[1], name, 'tarball does not belong to ' + path)
    assert.match(entry.integrity ?? '', sha512Integrity, 'a single sha512 integrity is required: ' + path)
    const known = tarballs.get(entry.integrity)
    assert.ok(!known || known.url === entry.resolved, 'one integrity for two tarballs: ' + path)
    tarballs.set(entry.integrity, { path, url: entry.resolved, integrity: entry.integrity })
  }
  return [...tarballs.values()]
}

// For `npm --cache <cache>`, cacache lives in <cache>/_cacache and stores
// content under content-v2/<algorithm>/<hex> split as aa/bb/rest. pacote looks
// tarballs up there by the lockfile integrity. If this layout ever changes, the
// offline install fails with ENOTCACHED instead of reading anything else.
export function cacheContentPath(cache, integrity) {
  const match = sha512Integrity.exec(integrity)
  assert.ok(match, 'not a sha512 integrity')
  const hex = Buffer.from(match[1], 'base64').toString('hex')
  return join(cache, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4))
}

export function checkTarball(contents, integrity) {
  const digest = 'sha512-' + createHash('sha512').update(contents).digest('base64')
  assert.equal(digest, integrity, 'tarball does not match the lockfile integrity')
}

async function download(url) {
  let failure
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, { redirect: 'error' })
      assert.equal(response.status, 200, 'registry returned ' + response.status)
      const length = Number(response.headers.get('content-length') ?? 0)
      assert.ok(length <= maxTarballBytes, 'tarball is too large')
      const contents = Buffer.from(await response.arrayBuffer())
      assert.ok(contents.length <= maxTarballBytes, 'tarball is too large')
      return contents
    } catch (error) {
      failure = error
    }
  }
  throw new Error('cannot download ' + url + ': ' + failure.message)
}

// Downloads, verifies and stores every lockfile tarball. Nothing is written
// before its whole content matches the integrity, so the cache never holds
// bytes that npm would have to verify while extracting.
export async function prepareVerifiedCache(lockPath, cache, fetchTarball = download) {
  const tarballs = lockfileTarballs(JSON.parse(readFileSync(lockPath, 'utf8')))
  const queue = [...tarballs]
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const contents = await fetchTarball(item.url)
      checkTarball(contents, item.integrity)
      const target = cacheContentPath(cache, item.integrity)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, contents, { flag: 'wx' })
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker))
  return tarballs.length
}

// The reviewed npm CLI: the one scripts/setup-ci-npm.mjs installs on CI runners,
// otherwise the npm installed beside this Node binary (the Docker builder).
export function reviewedNpmCli(env = process.env) {
  const cli = env.GITHUB_ACTIONS === 'true'
    ? join(env.RUNNER_TEMP, 'omni-ci-npm/npm/bin/npm-cli.js')
    : join(dirname(process.execPath), process.platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js')
  assert.ok(existsSync(cli), 'The reviewed npm CLI is required: ' + cli)
  return cli
}

export function offlineCiArguments(cache, args) {
  assert.ok(args.includes('--ignore-scripts'), 'npm ci must run with --ignore-scripts')
  for (const arg of args) assert.ok(allowedArguments.has(arg), 'unsupported npm ci argument ' + arg)
  return ['ci', '--offline', '--no-audit', '--no-fund', '--cache', cache, ...args]
}

export async function verifiedCi(project, args) {
  const cache = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'omni-npm-cache-'))
  try {
    const count = await prepareVerifiedCache(join(project, 'package-lock.json'), cache)
    console.log(`Verified ${count} lockfile tarballs before extraction`)
    const result = spawnSync(process.execPath, [reviewedNpmCli(), ...offlineCiArguments(cache, args)],
      { cwd: project, stdio: 'inherit', shell: false })
    assert.equal(result.status, 0, String(result.error || 'npm ci failed'))
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await verifiedCi(process.cwd(), process.argv.slice(2))
}
