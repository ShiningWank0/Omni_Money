// Run `npm ci` so that npm's bundled tar 7 only ever parses tarballs that match
// the lockfile integrity and pass a strict structural check.
//
// npm 12.2.3 depends on tar ^7.5.22. The advisories against tar 7.5.24 (symlink
// escapes, PAX header forgery, framing differentials, extraction DoS) are fixed
// only in tar 8, whose stream API npm cannot use. pacote pipes a downloaded
// tarball into tar.x() while it is still computing the integrity, so a tarball
// that fails the lockfile integrity has already been parsed by the time npm
// notices. A matching digest alone does not make an archive benign either.
//
// This script downloads every lockfile tarball without tar, checks the sha512 of
// the whole file, and rejects any archive outside the plain shape `npm pack`
// produces: only regular files and directories, plus local PAX `path` records.
// No links, global or linkpath PAX records, GNU extensions, NUL/newline or `..`
// names, and bounded size, entry count and path depth. Only then is the file
// stored by digest in a fresh npm cache, and npm ci runs --offline against it.
// pacote reads tarballs from the cache by the lockfile digest. Anything missing
// fails with ENOTCACHED instead of reaching the network. npm configuration
// cannot widen this: npm_config_* variables are dropped, and install-links is
// forced off so local links are never packed and re-extracted.
//
// Out of scope: a process running as the same user that rewrites the private
// temporary cache while npm reads it. Such a process already controls the build.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { gunzipSync } from 'node:zlib'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const registryTarball = /^https:\/\/registry\.npmjs\.org\/((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)\/-\/[A-Za-z0-9._-]+\.tgz$/
const sha512Integrity = /^sha512-([A-Za-z0-9+/]{86}==)$/
const maxTarballBytes = 64 * 1024 * 1024
// The largest tarball in the current lockfile unpacks to 25 MB with 720 entries,
// paths of at most 82 bytes and 7 levels.
export const tarLimits = { unpackedBytes: 256 * 1024 * 1024, entries: 20000, pathBytes: 1024, pathDepth: 64 }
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

// Reads the body with a hard cap instead of trusting Content-Length.
async function download(url) {
  let failure
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, { redirect: 'error' })
      assert.equal(response.status, 200, 'registry returned ' + response.status)
      const chunks = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > maxTarballBytes) {
          await response.body.cancel().catch(() => {})
          throw new Error('tarball is too large')
        }
        chunks.push(chunk)
      }
      return Buffer.concat(chunks, size)
    } catch (error) {
      failure = error
    }
  }
  throw new Error('cannot download ' + url + ': ' + failure.message)
}

const field = (header, start, length) => header.subarray(start, start + length)
// A text field ends at its first NUL, and everything after that must be NUL too:
// tar 7 and other readers disagree on names with bytes after an embedded NUL.
function text(header, start, length, what) {
  const bytes = field(header, start, length)
  const end = bytes.indexOf(0)
  if (end >= 0) assert.ok(bytes.subarray(end).every(byte => byte === 0), what + ' has data after NUL')
  return bytes.subarray(0, end < 0 ? length : end).toString('utf8')
}
function octal(header, start, length, what) {
  const value = /^ *([0-7]+) *\0? *$/.exec(field(header, start, length).toString('latin1').replace(/\0+$/, ''))
  assert.ok(value, 'invalid ' + what)
  const number = Number.parseInt(value[1], 8)
  assert.ok(Number.isSafeInteger(number), 'invalid ' + what)
  return number
}
function checkPath(path, limits) {
  assert.ok(path && Buffer.byteLength(path) <= limits.pathBytes, 'entry path is empty or too long')
  assert.ok(!/[\0\n\r\\]/.test(path), 'entry path has NUL, newline or backslash')
  assert.ok(!path.startsWith('/') && !/^[A-Za-z]:/.test(path), 'entry path is absolute')
  const parts = path.split('/').filter(part => part !== '' && part !== '.')
  assert.ok(parts.length && parts.length <= limits.pathDepth, 'entry path depth is out of range')
  assert.ok(!parts.includes('..'), 'entry path leaves the package')
}
// Strict, length-delimited PAX records. Only `path` is accepted: tar uses
// linkpath, size and the rest to change framing or link targets.
function paxPath(body, limits) {
  let offset = 0
  let path
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset)
    assert.ok(space > offset && space - offset <= 8, 'invalid PAX record')
    const length = Number(body.subarray(offset, space).toString('latin1'))
    assert.ok(/^[1-9][0-9]*$/.test(body.subarray(offset, space).toString('latin1')) && offset + length <= body.length, 'invalid PAX record')
    const record = body.subarray(space + 1, offset + length)
    assert.equal(record.at(-1), 0x0a, 'invalid PAX record')
    const [key, ...rest] = record.subarray(0, -1).toString('utf8').split('=')
    assert.equal(key, 'path', 'unsupported PAX record ' + key)
    assert.equal(path, undefined, 'repeated PAX path')
    path = rest.join('=')
    offset += length
  }
  checkPath(path, limits)
  return path
}

// Accepts only the archive shape `npm pack` writes. Every tarball in the current
// lockfile uses ustar regular files and directories with no PAX at all.
export function validateTarball(contents, limits = tarLimits) {
  const tar = gunzipSync(contents, { maxOutputLength: limits.unpackedBytes })
  assert.ok(tar.length % 512 === 0, 'tar stream is not block aligned')
  let offset = 0
  let entries = 0
  let pending
  while (offset < tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) {
      assert.ok(tar.subarray(offset).every(byte => byte === 0), 'data after the end of the archive')
      assert.equal(pending, undefined, 'PAX record without an entry')
      return entries
    }
    let sum = 0
    for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 0x20 : header[index]
    assert.equal(octal(header, 148, 8, 'checksum'), sum, 'header checksum mismatch')
    assert.equal(field(header, 257, 8).toString('latin1'), 'ustar\u000000', 'only POSIX ustar headers are allowed')
    const type = String.fromCharCode(header[156])
    const size = octal(header, 124, 12, 'size')
    const name = text(header, 0, 100, 'name')
    // Like tar 7, read the xstar layout when byte 475 is NUL: a 130-byte prefix
    // followed by atime and ctime, which node-tar itself writes.
    let prefix
    if (header[475] === 0) {
      prefix = text(header, 345, 130, 'prefix')
      for (const start of [476, 488]) if (field(header, start, 12).some(byte => byte !== 0)) octal(header, start, 12, 'time')
    } else {
      prefix = text(header, 345, 155, 'prefix')
    }
    assert.equal(text(header, 157, 100, 'linkname'), '', 'link target in a non-link entry')
    const body = tar.subarray(offset + 512, offset + 512 + size)
    assert.equal(body.length, size, 'truncated entry')
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === 'x') {
      assert.equal(pending, undefined, 'consecutive PAX records')
      pending = paxPath(body, limits)
      continue
    }
    assert.ok(type === '0' || type === '\0' || type === '5', 'only files and directories are allowed, got type ' + JSON.stringify(type))
    assert.ok(type !== '5' || size === 0, 'directory with data')
    const path = pending ?? (prefix ? prefix + '/' + name : name)
    pending = undefined
    checkPath(path, limits)
    assert.ok(++entries <= limits.entries, 'too many entries')
  }
  assert.fail('archive has no end marker')
}

// Downloads, verifies and stores every lockfile tarball. Nothing is written
// before its whole content matches the integrity, so the cache never holds
// bytes that npm would have to verify while extracting.
export async function prepareVerifiedCache(lockPath, cache, fetchTarball = download) {
  const tarballs = lockfileTarballs(JSON.parse(readFileSync(lockPath, 'utf8')))
  const queue = [...tarballs]
  let failed = false
  const worker = async () => {
    for (let item = queue.shift(); item && !failed; item = queue.shift()) {
      try {
        const contents = await fetchTarball(item.url)
        checkTarball(contents, item.integrity)
        validateTarball(contents)
        const target = cacheContentPath(cache, item.integrity)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, contents, { flag: 'wx' })
      } catch (error) {
        failed = true
        throw new Error(item.path + ': ' + error.message)
      }
    }
  }
  // Let every worker stop before the caller removes the cache.
  const results = await Promise.allSettled(Array.from({ length: 4 }, worker))
  const failure = results.find(result => result.status === 'rejected')
  if (failure) throw failure.reason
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
  return ['ci', '--offline', '--prefer-online=false', '--install-links=false', '--no-audit', '--no-fund', '--cache', cache, ...args]
}

// npm reads any npm_config_* variable as configuration. None is needed offline.
export function npmEnvironment(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^npm_config_/i.test(key)))
}

export async function verifiedCi(project, args) {
  const cache = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'omni-npm-cache-'))
  try {
    const count = await prepareVerifiedCache(join(project, 'package-lock.json'), cache)
    console.log(`Verified ${count} lockfile tarballs before extraction`)
    const result = spawnSync(process.execPath, [reviewedNpmCli(), ...offlineCiArguments(cache, args)],
      { cwd: project, stdio: 'inherit', shell: false, env: npmEnvironment() })
    assert.equal(result.status, 0, String(result.error || 'npm ci failed'))
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await verifiedCi(process.cwd(), process.argv.slice(2))
}
