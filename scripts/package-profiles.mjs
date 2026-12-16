// Package profiles: for every binary package in a frozen build environment,
// record its source package, version and whether its installed files contain
// executable code. The pinned-input security monitor reads these records to
// decide whether a package carries no code (P4). The decision is mechanical:
// it is made from the package manager's own file list and the bytes of each
// listed file, never from a person's claim about the package.
//
// The data is read from the immutable registry objects named by the reviewed
// locks over HTTP. Nothing from the environment is executed, and no local
// container runtime is used.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { createGunzip } from 'node:zlib'

const root = fileURLToPath(new URL('..', import.meta.url))
export const profileDirectory = 'build/security/package-profiles'
// The file name is <environment>-<arch>.json. MSYS2 uses the pacman name of
// its only architecture.
export const profileTargets = [
  { file: 'ubuntu-amd64.json', environment: 'ubuntu', arch: 'amd64', lock: 'linux' },
  { file: 'ubuntu-arm64.json', environment: 'ubuntu', arch: 'arm64', lock: 'linux' },
  { file: 'msys2-x86_64.json', environment: 'msys2', arch: 'x86_64', lock: 'msys2' },
]
const registryHost = 'ghcr.io'
const digestPattern = /^sha256:[a-f0-9]{64}$/
const referencePattern = /^ghcr\.io\/(shiningwank0\/omni_money-build-(?:ubuntu|msys2))@(sha256:[a-f0-9]{64})$/

// ---------------------------------------------------------------------------
// Code detection

const magic = [
  [0x7f, 0x45, 0x4c, 0x46], // ELF executables, shared objects, objects, kernel modules
  [0x23, 0x21], // #! scripts
  [0x4d, 0x5a], // MZ: PE executables and DLLs (MSYS2)
  [...Buffer.from('!<arch>\n')], // static libraries and import libraries
  [0xca, 0xfe, 0xba, 0xbe], // Java classes and fat Mach-O
  [0x00, 0x61, 0x73, 0x6d], // WebAssembly
  [0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe], // Mach-O
]
// Interpreted code is code even when a module has no #! line or execute bit.
// Source files that are compiled into consumers (xtrans-dev ships .c files)
// and PostScript run by Ghostscript are code too. Headers are not: a header
// defect is raised by the CVE description rule in the monitor instead. The
// list only adds packages to "has code", so it errs on the notifying side.
const codeExtensions = new Set(['py', 'pyc', 'pyo', 'pl', 'pm', 'rb', 'js', 'mjs', 'cjs', 'sh', 'bash', 'tcl', 'tm',
  'lua', 'php', 'jar', 'class', 'exe', 'dll', 'so', 'a', 'o', 'ko', 'bat', 'cmd', 'ps1', 'vbs', 'awk', 'sed', 'el', 'elc', 'scm',
  'c', 'cc', 'cpp', 'cxx', 's', 'go', 'rs', 'ps'])
export const headBytes = 8

export function contentIsCode(head) {
  return magic.some(bytes => bytes.length <= head.length && bytes.every((value, index) => head[index] === value))
}

export function extensionIsCode(path) {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return false
  // Shared libraries are versioned after .so: libz.so.1.3
  if (/\.so(?:\.[0-9]+)*$/.test(name)) return true
  return codeExtensions.has(name.slice(dot + 1).toLowerCase())
}

// A regular file is code when its bytes identify an executable format or a
// script, when its name is that of interpreted or compiled code, or (where
// the archive keeps POSIX modes) when any execute bit is set.
export function fileIsCode(path, file, { useMode }) {
  return contentIsCode(file.head) || extensionIsCode(path) || (useMode && (file.mode & 0o111) !== 0)
}

// ---------------------------------------------------------------------------
// Layered file system model

function normalize(path) {
  const parts = []
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return parts.join('/')
}

export class FileSystem {
  constructor() { this.entries = new Map(); this.layerPaths = new Set() }

  startLayer() { this.layerPaths = new Set() }

  remove(path, { onlyLowerChildren = false } = {}) {
    const prefix = path ? `${path}/` : ''
    if (!onlyLowerChildren) {
      const entry = this.entries.get(path)
      this.entries.delete(path)
      // Only a directory has children; avoid scanning for every file whiteout.
      if (entry?.type !== 'directory') return
    }
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix) && !(onlyLowerChildren && this.layerPaths.has(key))) this.entries.delete(key)
    }
  }

  add(entry) {
    const path = normalize(entry.path)
    const slash = path.lastIndexOf('/')
    const name = path.slice(slash + 1), parent = slash < 0 ? '' : path.slice(0, slash)
    // OCI whiteouts delete lower-layer content.
    if (name === '.wh..wh..opq') return this.remove(parent, { onlyLowerChildren: true })
    if (name.startsWith('.wh.')) return this.remove(parent ? `${parent}/${name.slice(4)}` : name.slice(4))
    if (!path) return
    let record
    if (entry.type === 'hardlink') {
      const target = this.entries.get(normalize(entry.linkname))
      assert.ok(target, `${path}: hard link target ${entry.linkname} is missing`)
      record = { ...target }
    } else if (entry.type === 'directory') {
      record = { type: 'directory', mode: entry.mode }
    } else if (entry.type === 'symlink') {
      record = { type: 'symlink', mode: entry.mode, link: entry.linkname }
    } else if (entry.type === 'file') {
      record = { type: 'file', mode: entry.mode, head: entry.head }
      if (entry.content) record.content = entry.content
    } else return
    const previous = this.entries.get(path)
    if (previous && previous.type === 'directory' && record.type !== 'directory') this.remove(path)
    this.entries.set(path, record)
    this.layerPaths.add(path)
  }

  // Resolve every symbolic link along the path, as the kernel does.
  resolve(path) {
    const pending = normalize(path).split('/').filter(Boolean)
    const done = []
    let hops = 0
    while (pending.length) {
      const current = [...done, pending.shift()].join('/')
      const entry = this.entries.get(current)
      if (entry?.type === 'symlink') {
        if (++hops > 40) return undefined
        const target = entry.link.startsWith('/') ? normalize(entry.link) : normalize([...done, entry.link].join('/'))
        pending.unshift(...target.split('/').filter(Boolean))
        done.length = 0
        continue
      }
      // A missing intermediate entry is an implicit directory: archives need
      // not list parent directories. Only a file in the middle stops the walk.
      if (entry && entry.type !== 'directory' && pending.length) return undefined
      done.push(current.slice(current.lastIndexOf('/') + 1))
    }
    const path_ = done.join('/')
    const entry = this.entries.get(path_)
    return entry ? { path: path_, entry } : undefined
  }

  text(path) {
    const found = this.resolve(path)
    return found?.entry.content?.toString('utf8')
  }
}

// ---------------------------------------------------------------------------
// Streaming tar reader (ustar, pax and GNU long names)

class ByteReader {
  constructor(iterable) {
    this.iterator = (iterable[Symbol.asyncIterator] ?? iterable[Symbol.iterator]).call(iterable)
    this.chunks = []; this.length = 0
  }

  async fill(size) {
    while (this.length < size) {
      const { value, done } = await this.iterator.next()
      if (done) return false
      this.chunks.push(value); this.length += value.length
    }
    return true
  }

  async read(size) {
    if (!(await this.fill(size))) throw new Error('Unexpected end of tar archive')
    const joined = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks)
    this.chunks = joined.length > size ? [joined.subarray(size)] : []
    this.length = joined.length - size
    return joined.subarray(0, size)
  }

  async skip(size) {
    while (size > 0) {
      if (!this.length && !(await this.fill(1))) throw new Error('Unexpected end of tar archive')
      const chunk = this.chunks[0]
      if (chunk.length <= size) { this.chunks.shift(); this.length -= chunk.length; size -= chunk.length }
      else { this.chunks[0] = chunk.subarray(size); this.length -= size; size = 0 }
    }
  }

  async atEnd() { return !(await this.fill(1)) }

  async drain() {
    while (await this.fill(this.length + 1)) { this.chunks = []; this.length = 0 }
    this.chunks = []; this.length = 0
  }
}

function field(block, offset, size) {
  const value = block.subarray(offset, offset + size)
  const end = value.indexOf(0)
  return value.subarray(0, end < 0 ? size : end).toString('utf8')
}

function numeric(block, offset, size) {
  if (block[offset] & 0x80) {
    let value = 0
    for (let index = offset + 1; index < offset + size; index++) value = value * 256 + block[index]
    return value
  }
  const text = field(block, offset, size).trim()
  return text ? parseInt(text, 8) : 0
}

function parsePax(buffer) {
  const values = {}
  let offset = 0
  while (offset < buffer.length) {
    const space = buffer.indexOf(0x20, offset)
    if (space < 0) break
    const length = Number(buffer.subarray(offset, space).toString())
    if (!length) break
    const record = buffer.subarray(space + 1, offset + length - 1).toString('utf8')
    const equals = record.indexOf('=')
    values[record.slice(0, equals)] = record.slice(equals + 1)
    offset += length
  }
  return values
}

const tarTypes = { '0': 'file', '\0': 'file', '': 'file', '7': 'file', '1': 'hardlink', '2': 'symlink', '5': 'directory' }

// Calls onEntry for each member. Members for which wantContent(path) is true
// carry their whole content; all other regular files carry their first bytes.
export async function readTar(iterable, onEntry, wantContent) {
  const reader = new ByteReader(iterable)
  let longName, longLink, pax = {}, globalPax = {}
  while (!(await reader.atEnd())) {
    const block = await reader.read(512)
    if (block.every(byte => byte === 0)) break
    const size = numeric(block, 124, 12)
    const typeflag = String.fromCharCode(block[156])
    const padded = Math.ceil(size / 512) * 512
    if (typeflag === 'L' || typeflag === 'K' || typeflag === 'x' || typeflag === 'g') {
      const data = (await reader.read(padded)).subarray(0, size)
      if (typeflag === 'L') longName = field(data, 0, data.length)
      else if (typeflag === 'K') longLink = field(data, 0, data.length)
      else if (typeflag === 'x') pax = parsePax(data)
      else globalPax = { ...globalPax, ...parsePax(data) }
      continue
    }
    const prefix = field(block, 345, 155)
    const name = field(block, 0, 100)
    const path = pax.path ?? globalPax.path ?? longName ?? (prefix ? `${prefix}/${name}` : name)
    const linkname = pax.linkpath ?? longLink ?? field(block, 157, 100)
    const type = tarTypes[typeflag] ?? 'other'
    const mode = numeric(block, 100, 8)
    const realSize = pax.size !== undefined ? Number(pax.size) : size
    const realPadded = Math.ceil(realSize / 512) * 512
    longName = longLink = undefined; pax = {}
    const entry = { path, type, mode, linkname }
    if (type === 'file') {
      if (wantContent(normalize(path))) {
        entry.content = Buffer.from((await reader.read(realPadded)).subarray(0, realSize))
        entry.head = entry.content.subarray(0, headBytes)
      } else {
        const take = Math.min(headBytes, realSize)
        entry.head = Buffer.from(await reader.read(take))
        await reader.skip(realPadded - take)
      }
    } else await reader.skip(realPadded)
    onEntry(entry)
  }
  // Consume the record padding after the end marker, so the caller can verify
  // the digest of the whole stream.
  await reader.drain()
}

// ---------------------------------------------------------------------------
// Package databases

function paragraphs(text) {
  return text.split(/\n\s*\n/).map(block => {
    const fields = {}
    let last
    for (const line of block.split('\n')) {
      if (!line) continue
      if (/^\s/.test(line)) { if (last) fields[last] += `\n${line.trim()}`; continue }
      const colon = line.indexOf(':')
      if (colon < 0) continue
      last = line.slice(0, colon)
      fields[last] = line.slice(colon + 1).trim()
    }
    return fields
  }).filter(fields => fields.Package)
}

export function parseDpkgStatus(text) {
  const packages = []
  for (const fields of paragraphs(text)) {
    const state = (fields.Status ?? '').split(/\s+/)
    if (state[2] !== 'installed') continue
    const source = (fields.Source ?? fields.Package).split(/\s+/)[0]
    packages.push({ name: fields.Package, arch: fields.Architecture, version: fields.Version, source })
  }
  return packages
}

// /var/lib/dpkg/diversions holds triples: original, diverted path, owner.
function parseDiversions(text = '') {
  const lines = text.split('\n')
  const diversions = new Map()
  for (let index = 0; index + 2 < lines.length; index += 3) diversions.set(lines[index], lines[index + 1])
  return diversions
}

export function profileFileList(fs, paths, options) {
  for (const path of paths) {
    const found = fs.resolve(path)
    if (found?.entry.type === 'file' && fileIsCode(found.path, found.entry, options)) return true
  }
  return false
}

export function wantDpkgContent(path) {
  return path === 'var/lib/dpkg/status' || path === 'var/lib/dpkg/diversions' ||
    (path.startsWith('var/lib/dpkg/info/') && path.endsWith('.list'))
}

export function dpkgProfiles(fs) {
  const status = fs.text('var/lib/dpkg/status')
  assert.ok(status, 'dpkg status database is missing')
  const diversions = parseDiversions(fs.text('var/lib/dpkg/diversions'))
  const packages = {}
  for (const item of parseDpkgStatus(status)) {
    const list = fs.text(`var/lib/dpkg/info/${item.name}:${item.arch}.list`) ?? fs.text(`var/lib/dpkg/info/${item.name}.list`)
    assert.ok(list !== undefined, `${item.name}: dpkg file list is missing`)
    const paths = list.split('\n').filter(Boolean)
    // A diverted file is installed under another name. Check both names, so a
    // diversion can only add code, never hide it.
    for (const path of [...paths]) if (diversions.has(path)) paths.push(diversions.get(path))
    const hasCode = profileFileList(fs, paths, { useMode: true })
    const previous = packages[item.name]
    if (previous) {
      assert.equal(previous.version, item.version, `${item.name}: architectures disagree on the installed version`)
      previous.hasCode ||= hasCode
    } else packages[item.name] = { source: item.source, version: item.version, hasCode }
  }
  return packages
}

function pacmanSections(text) {
  const sections = {}
  let current
  for (const line of text.split('\n')) {
    const header = line.match(/^%([A-Z0-9]+)%$/)
    if (header) { current = sections[header[1]] = []; continue }
    if (line && current) current.push(line)
  }
  return sections
}

export function wantPacmanContent(path) {
  return /^var\/lib\/pacman\/local\/[^/]+\/(?:desc|files)$/.test(path)
}

export function pacmanProfiles(fs, { useMode }) {
  const packages = {}
  const directories = new Set()
  for (const path of fs.entries.keys()) {
    const match = path.match(/^var\/lib\/pacman\/local\/([^/]+)\/desc$/)
    if (match) directories.add(match[1])
  }
  assert.ok(directories.size, 'pacman local database is missing')
  for (const directory of [...directories].sort()) {
    const desc = pacmanSections(fs.text(`var/lib/pacman/local/${directory}/desc`))
    const files = fs.text(`var/lib/pacman/local/${directory}/files`)
    assert.ok(files !== undefined, `${directory}: pacman file list is missing`)
    const [name] = desc.NAME ?? [], [version] = desc.VERSION ?? []
    assert.ok(name && version, `${directory}: pacman package description is incomplete`)
    assert.ok(!packages[name], `${name}: installed more than once`)
    const paths = (pacmanSections(files).FILES ?? []).filter(path => !path.endsWith('/'))
    packages[name] = { source: (desc.BASE ?? desc.NAME)[0], version, hasCode: profileFileList(fs, paths, { useMode }) }
  }
  return packages
}

export function sortPackages(packages) {
  return Object.fromEntries(Object.keys(packages).sort().map(name => [name, packages[name]]))
}

export function profileDocument({ environment, arch, image, packages }) {
  return { schema: 1, environment, arch, image, packages: sortPackages(packages) }
}

// ---------------------------------------------------------------------------
// Registry access (read-only, ghcr.io only, every object checked by digest)

function parseReference(reference) {
  const match = reference.match(referencePattern)
  assert.ok(match, `${reference}: expected a ${registryHost} build environment pinned by digest`)
  return { repository: match[1], digest: match[2] }
}

async function registryToken(repository) {
  const headers = {}
  if (process.env.REGISTRY_TOKEN) {
    const user = process.env.REGISTRY_USER || 'token'
    headers.Authorization = `Basic ${Buffer.from(`${user}:${process.env.REGISTRY_TOKEN}`).toString('base64')}`
  }
  const response = await fetch(`https://${registryHost}/token?scope=repository:${repository}:pull&service=${registryHost}`, { headers })
  assert.ok(response.ok, `${repository}: registry token request failed with ${response.status}`)
  return (await response.json()).token
}

async function registryGet(repository, token, path, accept) {
  const headers = { Authorization: `Bearer ${token}` }
  if (accept) headers.Accept = accept
  const response = await fetch(`https://${registryHost}/v2/${repository}/${path}`, { headers, redirect: 'follow' })
  assert.ok(response.ok, `${repository}/${path}: registry request failed with ${response.status}`)
  return response
}

const manifestTypes = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'].join(', ')

async function manifest(repository, token, digest) {
  assert.match(digest, digestPattern)
  const bytes = Buffer.from(await (await registryGet(repository, token, `manifests/${digest}`, manifestTypes)).arrayBuffer())
  assert.equal(`sha256:${createHash('sha256').update(bytes).digest('hex')}`, digest, `${repository}: manifest differs from its digest`)
  return JSON.parse(bytes)
}

// Stream a blob, verify its digest and feed the decompressed tar to readTar.
async function readBlobTar(repository, token, descriptor, onEntry, wantContent) {
  assert.match(descriptor.digest, digestPattern)
  const response = await registryGet(repository, token, `blobs/${descriptor.digest}`)
  const hash = createHash('sha256')
  let size = 0
  const verify = new Transform({
    transform(chunk, _, callback) { hash.update(chunk); size += chunk.length; callback(null, chunk) },
    flush(callback) {
      const actual = `sha256:${hash.digest('hex')}`
      callback(actual === descriptor.digest && size === descriptor.size ? null
        : new Error(`${repository}: blob ${descriptor.digest} differs from its descriptor`))
    },
  })
  const gunzip = createGunzip()
  const transfer = pipeline(Readable.fromWeb(response.body), verify, gunzip)
  try {
    await Promise.all([transfer, readTar(gunzip, onEntry, wantContent)])
  } catch (error) {
    gunzip.destroy()
    await transfer.catch(() => {})
    throw error
  }
}

export async function ubuntuProfiles(image, { log = () => {} } = {}) {
  const { repository, digest } = parseReference(image)
  const token = await registryToken(repository)
  const index = await manifest(repository, token, digest)
  assert.ok(Array.isArray(index.manifests), `${image}: expected a multi-architecture index`)
  const documents = []
  for (const arch of ['amd64', 'arm64']) {
    const matches = index.manifests.filter(item => item.platform?.os === 'linux' && item.platform?.architecture === arch)
    assert.equal(matches.length, 1, `${image}: expected one linux/${arch} image`)
    const platform = await manifest(repository, token, matches[0].digest)
    const fs = new FileSystem()
    for (const layer of platform.layers) {
      assert.match(layer.mediaType, /tar\+gzip|tar\.gzip/, `${layer.digest}: unsupported layer media type`)
      log(`${arch}: reading layer ${layer.digest} (${layer.size} bytes)`)
      fs.startLayer()
      await readBlobTar(repository, token, layer, entry => fs.add(entry), wantDpkgContent)
    }
    documents.push(profileDocument({ environment: 'ubuntu', arch, image, packages: dpkgProfiles(fs) }))
  }
  return documents
}

// MSYS2 is stored as an OCI artifact holding the gzip archive of the whole root.
// Windows has no POSIX execute bit, so MSYS2 code is detected from bytes and names.
export async function msys2Profiles(image, { log = () => {} } = {}) {
  const { repository, digest } = parseReference(image)
  const token = await registryToken(repository)
  const artifact = await manifest(repository, token, digest)
  const archives = (artifact.layers ?? []).filter(layer => layer.annotations?.['org.opencontainers.image.title'] === 'msys64.tar.gz')
  assert.equal(archives.length, 1, `${image}: expected one msys64.tar.gz layer`)
  log(`x86_64: reading ${archives[0].digest} (${archives[0].size} bytes)`)
  const fs = new FileSystem()
  await readBlobTar(repository, token, archives[0], entry => fs.add(entry), wantPacmanContent)
  return [profileDocument({ environment: 'msys2', arch: 'x86_64', image, packages: pacmanProfiles(fs, { useMode: false }) })]
}

// ---------------------------------------------------------------------------
// Locks and the CI check

export function lockedImages(directory = root) {
  const linux = JSON.parse(readFileSync(join(directory, 'build/locks/linux-environments.json'), 'utf8'))
  const msys2 = JSON.parse(readFileSync(join(directory, 'build/locks/msys2.json'), 'utf8'))
  return { linux: linux.environments.ubuntu.image, msys2: msys2.artifact }
}

// Every profile must exist and describe exactly the reviewed lock. A digest
// update without regenerated profiles fails here, so the two always change
// together.
export function checkPackageProfiles(directory = root) {
  const images = lockedImages(directory)
  for (const target of profileTargets) {
    const path = join(profileDirectory, target.file)
    let document
    try { document = JSON.parse(readFileSync(join(directory, path), 'utf8')) }
    catch (error) {
      throw new Error(`${path}: package profile is missing or unreadable; regenerate it with node scripts/package-profiles.mjs generate (${error.code ?? error.message})`)
    }
    assert.equal(document.schema, 1, `${path}: unsupported schema`)
    assert.equal(document.environment, target.environment, `${path}: wrong environment`)
    assert.equal(document.arch, target.arch, `${path}: wrong architecture`)
    assert.equal(document.image, images[target.lock],
      `${path}: profile describes ${document.image}, not the locked ${images[target.lock]}; regenerate it with node scripts/package-profiles.mjs generate`)
    const names = Object.keys(document.packages ?? {})
    assert.ok(names.length, `${path}: no packages recorded`)
    for (const name of names) {
      const item = document.packages[name]
      assert.deepEqual(Object.keys(item).sort(), ['hasCode', 'source', 'version'], `${path}: ${name} has unexpected fields`)
      assert.ok(typeof item.source === 'string' && item.source, `${path}: ${name} has no source package`)
      assert.ok(typeof item.version === 'string' && item.version, `${path}: ${name} has no version`)
      assert.equal(typeof item.hasCode, 'boolean', `${path}: ${name} hasCode must be a boolean`)
    }
  }
}

function writeDocuments(directory, documents) {
  mkdirSync(directory, { recursive: true })
  for (const document of documents) {
    const target = profileTargets.find(item => item.environment === document.environment && item.arch === document.arch)
    const path = join(directory, target.file)
    writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`)
    const count = Object.values(document.packages).length
    const code = Object.values(document.packages).filter(item => item.hasCode).length
    console.log(`${path}: ${count} packages, ${code} with code, ${count - code} without code`)
  }
}

function options(args) {
  const parsed = { environments: [] }
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--image') parsed.image = args[++index]
    else if (args[index] === '--output') parsed.output = args[++index]
    else if (['ubuntu', 'msys2'].includes(args[index])) parsed.environments.push(args[index])
    else throw new Error(`Unknown argument ${args[index]}`)
  }
  if (!parsed.environments.length) parsed.environments = ['ubuntu', 'msys2']
  if (parsed.image && parsed.environments.length !== 1) throw new Error('--image needs exactly one environment')
  return parsed
}

async function main([command, ...args]) {
  if (command === 'check') {
    checkPackageProfiles()
    console.log('Package profiles describe the locked build environments')
    return
  }
  if (command !== 'generate') throw new Error('Usage: package-profiles.mjs check | generate [ubuntu|msys2] [--image REF] [--output DIR]')
  const parsed = options(args)
  const images = lockedImages()
  const output = parsed.output ? resolve(parsed.output) : join(root, profileDirectory)
  const log = message => console.error(message)
  for (const environment of parsed.environments) {
    const image = parsed.image ?? images[environment === 'ubuntu' ? 'linux' : 'msys2']
    writeDocuments(output, environment === 'ubuntu' ? await ubuntuProfiles(image, { log }) : await msys2Profiles(image, { log }))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1 })
}
