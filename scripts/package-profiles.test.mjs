import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  FileSystem, checkPackageProfiles, contentIsCode, dpkgProfiles, extensionIsCode, pacmanProfiles, parseDpkgStatus,
  profileDirectory, profileTargets, readTar, wantDpkgContent, wantPacmanContent,
} from './package-profiles.mjs'

// Minimal ustar writer for fixtures. Long names use a pax header.
function header(name, { type = '0', mode = 0o644, size = 0, linkname = '' }) {
  const block = Buffer.alloc(512)
  block.write(name.slice(0, 100), 0)
  block.write(`${mode.toString(8).padStart(7, '0')}\0`, 100)
  block.write('0000000\0', 108); block.write('0000000\0', 116)
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124)
  block.write('00000000000\0', 136)
  block.write(type, 156)
  block.write(linkname, 157)
  block.write('ustar\0', 257); block.write('00', 263)
  block.fill(0x20, 148, 156)
  let sum = 0
  for (const byte of block) sum += byte
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  return block
}
const pad = buffer => Buffer.concat([buffer, Buffer.alloc((512 - buffer.length % 512) % 512)])
function tar(entries) {
  const blocks = []
  for (const { path, content = '', ...options } of entries) {
    const body = Buffer.from(content)
    if (path.length > 100) {
      const record = ` path=${path}\n`
      let length = record.length
      length += String(length + String(length).length).length
      const pax = Buffer.from(`${length}${record}`)
      blocks.push(header('PaxHeader', { type: 'x', size: pax.length }), pad(pax))
    }
    blocks.push(header(path, { ...options, size: options.type && options.type !== '0' ? 0 : body.length }))
    if (!options.type || options.type === '0') blocks.push(pad(body))
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}
async function load(fs, layers, want) {
  for (const entries of layers) {
    fs.startLayer()
    // Split the archive into odd chunks to exercise buffering.
    const bytes = tar(entries), chunks = []
    for (let offset = 0; offset < bytes.length; offset += 333) chunks.push(bytes.subarray(offset, offset + 333))
    await readTar(chunks, entry => fs.add(entry), want)
  }
  return fs
}

const elf = '\x7fELF\x02\x01\x01'
const status = (name, source, extra = '') => `Package: ${name}\nStatus: install ok installed\nArchitecture: amd64\n` +
  `${source ? `Source: ${source}\n` : ''}Version: 1.0-1\n${extra}Description: fixture\n multi-line description\n`

test('executable formats, scripts and code file names are code; headers, documents and data are not', () => {
  for (const head of [elf, '#!/bin/sh', 'MZ\x90\0', '!<arch>\n', '\xca\xfe\xba\xbe']) assert.ok(contentIsCode(Buffer.from(head, 'latin1')), head)
  for (const head of ['/* SPDX', '<?xml', 'PK\x03\x04', '\x1f\x8b', '']) assert.ok(!contentIsCode(Buffer.from(head, 'latin1')), head)
  for (const path of ['usr/lib/python3/dist-packages/debian/deb822.py', 'usr/lib/libz.so.1.3', 'ucrt64/lib/libssl.a', 'ucrt64/bin/x.DLL',
    'usr/include/X11/Xtrans/Xtrans.c', 'usr/share/ghostscript/10.02.1/Resource/Init/gs_init.ps'])
    assert.ok(extensionIsCode(path), path)
  for (const path of ['usr/include/linux/bpf.h', 'usr/share/doc/gcc-13-base/copyright', 'usr/share/fonts/a.ttf', 'usr/lib/pkgconfig/z.pc', '.bashrc'])
    assert.ok(!extensionIsCode(path), path)
})

test('dpkg status keeps installed packages and their source names', () => {
  const packages = parseDpkgStatus(`${status('libc6', 'glibc (2.39-0ubuntu8.6)')}\n${status('curl', '')}\n` +
    'Package: gone\nStatus: deinstall ok config-files\nArchitecture: amd64\nVersion: 1\n')
  assert.deepEqual(packages.map(item => [item.name, item.source]), [['libc6', 'glibc'], ['curl', 'curl']])
})

test('dpkg file lists decide hasCode through layers, merged /usr, links, whiteouts and diversions', async () => {
  const dpkgStatus = [
    status('linux-libc-dev', 'linux'), status('gcc-13-base', 'gcc-13'), status('fonts-data', ''),
    status('gcc-13', ''), status('curl', ''), status('python3-debian', 'python-debian'), status('helper', ''),
    status('docs-link', ''), status('gcc', 'gcc-defaults (1.214ubuntu1)'), status('removed', ''), status('diverter', ''),
  ].join('\n')
  const list = (name, paths) => ({ path: `var/lib/dpkg/info/${name}.list`, content: `/.\n${paths.join('\n')}\n` })
  const fs = await load(new FileSystem(), [
    [
      { path: 'usr/', type: '5', mode: 0o755 }, { path: 'usr/lib/', type: '5', mode: 0o755 },
      { path: 'lib', type: '2', linkname: 'usr/lib', mode: 0o777 },
      { path: 'usr/lib/removed.so', content: elf, mode: 0o755 },
      { path: 'usr/bin/helper', content: 'plain text but executable', mode: 0o755 },
    ],
    [
      { path: 'var/lib/dpkg/status', content: dpkgStatus },
      { path: 'var/lib/dpkg/diversions', content: '/usr/bin/original\n/usr/bin/original.distrib\ndiverter\n' },
      list('linux-libc-dev', ['/usr/include', '/usr/include/linux/bpf.h', '/usr/include/asm-generic/unistd.h']),
      list('gcc-13-base', ['/usr/share/doc/gcc-13-base', '/usr/share/doc/gcc-13-base/copyright', '/usr/share/doc/gcc-13-base/changelog.gz']),
      list('fonts-data', ['/usr/share/fonts/truetype/a.ttf', '/etc/fonts/conf.d/10-a.conf']),
      list('gcc-13', ['/usr/lib/gcc/x86_64-linux-gnu/13/cc1', '/usr/share/man/man1/gcc-13.1.gz']),
      list('curl', ['/usr/bin/curl']),
      list('python3-debian', ['/usr/lib/python3/dist-packages/debian/deb822.py']),
      list('helper', ['/usr/bin/helper']),
      list('docs-link', ['/usr/share/doc/docs-link']),
      list('gcc', ['/usr/bin/gcc']),
      list('removed', ['/lib/removed.so']),
      list('diverter', ['/usr/bin/original']),
      { path: 'usr/include/linux/bpf.h', content: '/* SPDX */' },
      { path: 'usr/include/asm-generic/unistd.h', content: '#ifndef X' },
      { path: 'usr/share/doc/gcc-13-base/copyright', content: 'Copyright' },
      { path: 'usr/share/doc/gcc-13-base/changelog.gz', content: '\x1f\x8b' },
      { path: 'usr/share/fonts/truetype/a.ttf', content: '\0\x01\0\0' },
      { path: 'etc/fonts/conf.d/10-a.conf', content: '<?xml' },
      { path: 'usr/lib/gcc/x86_64-linux-gnu/13/cc1', content: elf, mode: 0o755 },
      { path: 'usr/share/man/man1/gcc-13.1.gz', content: '\x1f\x8b' },
      { path: 'usr/bin/x86_64-linux-gnu-gcc-13', content: elf, mode: 0o755 },
      { path: 'usr/bin/curl', type: '1', linkname: 'usr/bin/x86_64-linux-gnu-gcc-13' },
      { path: 'usr/lib/python3/dist-packages/debian/deb822.py', content: 'import os' },
      { path: 'usr/share/doc/docs-link', type: '2', linkname: 'gcc-13-base', mode: 0o777 },
      { path: 'usr/bin/gcc', type: '2', linkname: '/usr/bin/x86_64-linux-gnu-gcc-13', mode: 0o777 },
      { path: 'usr/bin/original.distrib', content: '#!/bin/sh' },
    ],
    // A later layer deletes the library through a whiteout.
    [{ path: 'usr/lib/.wh.removed.so', content: '' }],
  ], wantDpkgContent)
  const packages = dpkgProfiles(fs)
  const code = Object.fromEntries(Object.entries(packages).map(([name, item]) => [name, item.hasCode]))
  assert.deepEqual(code, {
    'linux-libc-dev': false, 'gcc-13-base': false, 'fonts-data': false, 'docs-link': false, removed: false,
    'gcc-13': true, curl: true, 'python3-debian': true, helper: true, gcc: true, diverter: true,
  })
  assert.deepEqual(packages['linux-libc-dev'], { source: 'linux', version: '1.0-1', hasCode: false })
  assert.equal(packages.gcc.source, 'gcc-defaults')
})

test('an opaque directory hides lower layers but keeps the same layer', async () => {
  const fs = await load(new FileSystem(), [
    [{ path: 'opt/a/old', content: elf }],
    [{ path: 'opt/a/new', content: 'x' }, { path: 'opt/a/.wh..wh..opq', content: '' }],
  ], () => false)
  assert.deepEqual([...fs.entries.keys()].filter(path => path.startsWith('opt/a/')), ['opt/a/new'])
})

test('long tar names survive through pax headers', async () => {
  const long = `var/lib/dpkg/info/${'x'.repeat(120)}.list`
  const fs = await load(new FileSystem(), [[{ path: long, content: '/usr/bin/x\n' }]], wantDpkgContent)
  assert.equal(fs.text(long), '/usr/bin/x\n')
})

test('a missing dpkg file list fails instead of guessing', async () => {
  const fs = await load(new FileSystem(), [[{ path: 'var/lib/dpkg/status', content: status('curl', '') }]], wantDpkgContent)
  assert.throws(() => dpkgProfiles(fs), /curl: dpkg file list is missing/)
})

test('pacman local database decides MSYS2 hasCode from bytes and names', async () => {
  const desc = (name, base) => `%NAME%\n${name}\n\n%VERSION%\n1.0-1\n\n${base ? `%BASE%\n${base}\n\n` : ''}%ARCH%\nany\n`
  const files = paths => `%FILES%\n${paths.join('\n')}\n\n%BACKUP%\n`
  const db = (name, base, paths) => [
    { path: `./var/lib/pacman/local/${name}-1.0-1/desc`, content: desc(name, base) },
    { path: `./var/lib/pacman/local/${name}-1.0-1/files`, content: files(paths) },
  ]
  const fs = await load(new FileSystem(), [[
    ...db('mingw-w64-ucrt-x86_64-headers-git', 'mingw-w64-headers-git', ['ucrt64/', 'ucrt64/include/', 'ucrt64/include/stdio.h']),
    ...db('mingw-w64-ucrt-x86_64-gcc-libs', 'mingw-w64-gcc', ['ucrt64/bin/libgcc_s_seh-1.dll']),
    ...db('ca-certificates', '', ['usr/share/pki/ca-trust-source/a.p11-kit']),
    ...db('bash', '', ['usr/bin/bashbug']),
    { path: './ucrt64/include/stdio.h', content: '/**', mode: 0o755 },
    { path: './ucrt64/bin/libgcc_s_seh-1.dll', content: 'MZ\x90\0' },
    { path: './usr/share/pki/ca-trust-source/a.p11-kit', content: '[p11-kit-object-v1]', mode: 0o755 },
    { path: './usr/bin/bashbug', content: '#!/bin/sh' },
  ]], wantPacmanContent)
  const packages = pacmanProfiles(fs, { useMode: false })
  assert.deepEqual(packages['mingw-w64-ucrt-x86_64-headers-git'], { source: 'mingw-w64-headers-git', version: '1.0-1', hasCode: false })
  assert.equal(packages['mingw-w64-ucrt-x86_64-gcc-libs'].hasCode, true)
  assert.equal(packages['ca-certificates'].hasCode, false)
  assert.equal(packages['ca-certificates'].source, 'ca-certificates')
  assert.equal(packages.bash.hasCode, true)
})

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'omni-package-profiles-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const path of ['build/locks/linux-environments.json', 'build/locks/msys2.json', ...profileTargets.map(item => join(profileDirectory, item.file))]) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), readFileSync(new URL(`../${path}`, import.meta.url)))
  }
  return root
}

test('committed profiles describe the locked environments', () => checkPackageProfiles())

test('a lock update without regenerated profiles fails CI', t => {
  for (const lock of ['build/locks/linux-environments.json', 'build/locks/msys2.json']) {
    const root = fixture(t), path = join(root, lock)
    writeFileSync(path, readFileSync(path, 'utf8').replace(/(omni_money-build-(?:ubuntu|msys2)@sha256:)[a-f0-9]{64}/, `$1${'f'.repeat(64)}`))
    assert.throws(() => checkPackageProfiles(root), /not the locked/)
  }
})

test('a missing or malformed profile fails CI', t => {
  for (const target of profileTargets) {
    const root = fixture(t)
    rmSync(join(root, profileDirectory, target.file))
    assert.throws(() => checkPackageProfiles(root), /package profile is missing/)
  }
  const root = fixture(t), path = join(root, profileDirectory, profileTargets[0].file)
  const document = JSON.parse(readFileSync(path, 'utf8'))
  document.packages[Object.keys(document.packages)[0]].hasCode = 'no'
  writeFileSync(path, JSON.stringify(document))
  assert.throws(() => checkPackageProfiles(root), /hasCode must be a boolean/)
})

test('the profiles record the expected judgments for representative packages', () => {
  const read = file => JSON.parse(readFileSync(new URL(`../${profileDirectory}/${file}`, import.meta.url), 'utf8')).packages
  for (const file of ['ubuntu-amd64.json', 'ubuntu-arm64.json']) {
    const packages = read(file)
    for (const name of ['linux-libc-dev', 'gcc-13-base', 'fonts-noto-color-emoji', 'tzdata-legacy'])
      if (packages[name]) assert.equal(packages[name].hasCode, false, `${file}: ${name}`)
    for (const name of ['linux-libc-dev', 'gcc-13-base']) assert.ok(packages[name], `${file}: ${name} missing`)
    for (const name of ['gcc-13', 'curl', 'libc6', 'git', 'python3.12']) assert.equal(packages[name]?.hasCode, true, `${file}: ${name}`)
    assert.equal(packages['linux-libc-dev'].source, 'linux')
  }
  const msys = read('msys2-x86_64.json')
  for (const name of ['curl', 'mingw-w64-ucrt-x86_64-gcc']) assert.equal(msys[name]?.hasCode, true, name)
})
