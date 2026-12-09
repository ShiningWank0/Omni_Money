import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { cacheContentPath, checkTarball, lockfileTarballs, npmEnvironment, offlineCiArguments, prepareVerifiedCache, tarLimits, validateTarball } from './npm-ci-verified.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

// Minimal ustar writer for fixtures, in the layout node-tar uses for npm pack.
function header(name, { type = '0', size = 0, prefix = '', linkname = '', magic = 'ustar\u000000', times = false, checksum } = {}) {
  const block = Buffer.alloc(512)
  block.write(name, 0, 'utf8')
  block.write('000644 \0', 100); block.write('000000 \0', 108); block.write('000000 \0', 116)
  block.write(size.toString(8).padStart(11, '0') + ' ', 124)
  block.write('00000000000 ', 136)
  block.write(type, 156, 'latin1')
  block.write(linkname, 157, 'utf8')
  block.write(magic, 257, 'latin1')
  block.write(prefix, 345, 'utf8')
  if (times) { block.write('15075543223\0', 476); block.write('15075543223\0', 488) }
  let sum = 0
  for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 0x20 : block[index]
  block.write((checksum ?? sum).toString(8).padStart(6, '0') + '\0 ', 148, 'latin1')
  return block
}
const padded = data => Buffer.concat([data, Buffer.alloc((512 - data.length % 512) % 512)])
const entry = (name, data = '', options = {}) => {
  const body = Buffer.from(data)
  return Buffer.concat([header(name, { ...options, size: options.type === '5' ? 0 : body.length }), padded(body)])
}
const pax = (records, type = 'x') => {
  const body = Buffer.from(records.map(([key, value]) => {
    const text = ` ${key}=${value}\n`
    let length = text.length + 1
    while (String(length).length + text.length !== length) length++
    return length + text
  }).join(''))
  return Buffer.concat([header('PaxHeader', { type, size: body.length }), padded(body)])
}
const archive = (...parts) => gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]))
const longPath = 'package/' + 'deep/'.repeat(30) + 'file.js'

test('the plain npm pack archive shape is accepted', () => {
  assert.equal(validateTarball(archive(entry('package/', '', { type: '5' }), entry('package/package.json', '{}'),
    entry('index.js', 'x', { prefix: 'package/lib' }), entry('package/README.md', 'r', { times: true }),
    pax([['path', longPath]]), entry('package/truncated', 'long'))), 5)
})

test('archives outside the npm pack shape never reach tar', () => {
  for (const [why, contents] of [
    ['symbolic link', archive(entry('package/link', '', { type: '2', linkname: '../../etc/passwd' }))],
    ['hard link', archive(entry('package/link', '', { type: '1', linkname: 'package/a' }))],
    ['global PAX header', archive(pax([['path', 'package/x']], 'g'), entry('package/a', 'a'))],
    ['PAX linkpath on a file', archive(pax([['linkpath', 'a/'.repeat(5000)]]), entry('package/a', 'a'))],
    ['PAX size override', archive(pax([['size', '0']]), entry('package/a', 'hidden'))],
    ['PAX path with newline record', archive(pax([['path', 'package/a\n9 path=x']]), entry('package/a', 'a'))],
    ['dangling PAX header', archive(pax([['path', 'package/a']]))],
    ['GNU long name', archive(entry('././@LongLink', 'package/a', { type: 'L' }), entry('package/a', 'a'))],
    ['link target on a file', archive(entry('package/a', 'a', { linkname: 'x' }))],
    ['parent path', archive(entry('package/../../outside', 'x'))],
    ['absolute path', archive(entry('/etc/cron.d/x', 'x'))],
    ['backslash path', archive(entry('package\\..\\..\\x', 'x'))],
    ['newline in name', archive(entry('package/a\nb', 'x'))],
    ['data after NUL in name', archive(Buffer.concat([(() => { const h = header('package/a\0hidden', { size: 1 }); return h })(), padded(Buffer.from('a'))]))],
    ['bad checksum', archive(Buffer.concat([header('package/a', { size: 1, checksum: 1 }), padded(Buffer.from('a'))]))],
    ['GNU magic', archive(entry('package/a', 'a', { magic: 'ustar  \0' }))],
    ['data after end', gzipSync(Buffer.concat([entry('package/a', 'a'), Buffer.alloc(1024), entry('package/b', 'b')]))],
    ['no end marker', gzipSync(entry('package/a', 'a'))],
    ['truncated entry', gzipSync(Buffer.concat([header('package/a', { size: 4096 }), Buffer.alloc(512)]))],
    ['not gzip', Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(1020)])],
  ]) assert.throws(() => validateTarball(contents), undefined, why)
  const small = { ...tarLimits, unpackedBytes: 4096, entries: 2, pathBytes: 20, pathDepth: 3 }
  assert.throws(() => validateTarball(archive(entry('package/a', 'x'.repeat(8192))), small), undefined, 'unpacked size')
  assert.throws(() => validateTarball(archive(entry('package/a'), entry('package/b'), entry('package/c')), small), undefined, 'entry count')
  assert.throws(() => validateTarball(archive(entry('package/' + 'x'.repeat(30))), small), undefined, 'path length')
  assert.throws(() => validateTarball(archive(entry('package/a/b/c')), small), undefined, 'path depth')
})

const integrity = contents => 'sha512-' + createHash('sha512').update(contents).digest('base64')
const tarballs = { regular: archive(entry('package/a', 'regular')), pkg: archive(entry('package/a', 'scoped')),
  nested: archive(entry('package/a', 'nested')), 'real-name': archive(entry('package/a', 'alias')) }
const tarball = (name, file, contents) => ({ version: '1.0.0', resolved: `https://registry.npmjs.org/${name}/-/${file}`, integrity: integrity(contents) })
const lock = () => ({ lockfileVersion: 3, packages: { '': { name: 'frontend' },
  'node_modules/picomatch': { resolved: 'vendor/picomatch', link: true },
  'vendor/picomatch': { version: '4.0.7' },
  'node_modules/regular': tarball('regular', 'regular-1.0.0.tgz', tarballs.regular),
  'node_modules/@scope/pkg': tarball('@scope/pkg', 'pkg-1.0.0.tgz', tarballs.pkg),
  'node_modules/regular/node_modules/nested': tarball('nested', 'nested-1.0.0.tgz', tarballs.nested),
  'node_modules/regular/node_modules/inside': { version: '1.0.0', inBundle: true },
  'node_modules/alias': { ...tarball('real-name', 'real-name-1.0.0.tgz', tarballs['real-name']), name: 'real-name' },
} })

test('lockfile tarballs are registry sources with a sha512 integrity, and links extract nothing', () => {
  assert.deepEqual(lockfileTarballs(lock()).map(item => item.path).sort(),
    ['node_modules/@scope/pkg', 'node_modules/alias', 'node_modules/regular', 'node_modules/regular/node_modules/nested'])
  const value = lock(); value.packages['node_modules/again'] = { ...value.packages['node_modules/regular'], name: 'regular' }
  assert.equal(lockfileTarballs(value).length, 4, 'one download per integrity')
})

test('every source npm would fetch or extract from elsewhere is rejected', () => {
  const sha1 = 'sha1-' + createHash('sha1').update('x').digest('base64')
  for (const mutate of [
    value => { value.lockfileVersion = 2 },
    value => { value.packages['node_modules/regular'].resolved = 'git+ssh://git@github.com/example/regular.git#0123456' },
    value => { value.packages['node_modules/regular'].resolved = 'file:regular-1.0.0.tgz' },
    value => { value.packages['node_modules/regular'].resolved = 'http://registry.npmjs.org/regular/-/regular-1.0.0.tgz' },
    value => { value.packages['node_modules/regular'].resolved = 'https://registry.example.com/regular/-/regular-1.0.0.tgz' },
    value => { value.packages['node_modules/regular'].resolved = 'https://registry.npmjs.org/other/-/other-1.0.0.tgz' },
    value => { value.packages['node_modules/regular'].resolved = 'https://registry.npmjs.org/regular/-/../../evil.tgz' },
    value => { delete value.packages['node_modules/regular'].resolved },
    value => { delete value.packages['node_modules/regular'].integrity },
    value => { value.packages['node_modules/regular'].integrity = sha1 },
    value => { value.packages['node_modules/regular'].integrity += ' ' + sha1 },
    value => { value.packages['node_modules/picomatch'].resolved = '../outside' },
    value => { value.packages['node_modules/picomatch'].resolved = 'missing/dir' },
    value => { value.packages['node_modules/regular/node_modules/inside'].resolved = 'https://registry.npmjs.org/inside/-/inside-1.0.0.tgz' },
    value => { value.packages['vendor/other'] = { version: '1.0.0', resolved: 'other-1.0.0.tgz' } },
    value => { value.packages['node_modules/again'] = tarball('again', 'again-1.0.0.tgz', tarballs.regular) },
  ]) { const value = lock(); mutate(value); assert.throws(() => lockfileTarballs(value)) }
})

test('only verified, well-formed tarballs land where pacote reads them by digest', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'omni-npm-verified-'))
  try {
    const value = lock()
    const lockPath = join(directory, 'package-lock.json')
    writeFileSync(lockPath, JSON.stringify(value))
    const fetched = url => Promise.resolve(tarballs[url.split('/-/')[0].split('/').pop()])
    const npmCache = join(directory, 'npm')
    assert.equal(await prepareVerifiedCache(lockPath, npmCache, fetched), 4)
    const stored = cacheContentPath(npmCache, value.packages['node_modules/regular'].integrity)
    assert.ok(stored.startsWith(join(npmCache, '_cacache', 'content-v2', 'sha512') + sep))
    assert.deepEqual(readFileSync(stored), tarballs.regular)

    const nestedIntegrity = value.packages['node_modules/regular/node_modules/nested'].integrity
    const tampered = join(directory, 'tampered')
    const swapped = url => url.includes('/nested/') ? Promise.resolve(Buffer.from('evil')) : fetched(url)
    await assert.rejects(prepareVerifiedCache(lockPath, tampered, swapped), /lockfile integrity/)
    assert.ok(!existsSync(cacheContentPath(tampered, nestedIntegrity)))

    const hostile = archive(entry('package/link', '', { type: '2', linkname: '../../x' }))
    value.packages['node_modules/regular/node_modules/nested'].integrity = integrity(hostile)
    writeFileSync(lockPath, JSON.stringify(value))
    const shaped = join(directory, 'shaped')
    const served = url => url.includes('/nested/') ? Promise.resolve(hostile) : fetched(url)
    await assert.rejects(prepareVerifiedCache(lockPath, shaped, served), /link target|only files and directories/)
    assert.ok(!existsSync(cacheContentPath(shaped, integrity(hostile))))
  } finally { rmSync(directory, { recursive: true, force: true }) }
  assert.throws(() => checkTarball(Buffer.from('a'), integrity(Buffer.from('b'))))
})

test('npm ci only runs offline against the verified cache, with links and configuration pinned', () => {
  const args = offlineCiArguments('/cache', ['--include=dev', '--ignore-scripts'])
  assert.deepEqual(args.slice(0, 8), ['ci', '--offline', '--prefer-online=false', '--install-links=false', '--no-audit', '--no-fund', '--cache', '/cache'])
  assert.throws(() => offlineCiArguments('/cache', []))
  for (const bad of ['--prefer-online', '--offline=false', '--cache=/other', '--registry=https://example.com', '--install-links', '--foreground-scripts'])
    assert.throws(() => offlineCiArguments('/cache', ['--ignore-scripts', bad]))
  assert.deepEqual(npmEnvironment({ PATH: '/bin', npm_config_install_links: 'true', NPM_CONFIG_PREFER_ONLINE: 'true', NPM_TOKEN: 't' }),
    { PATH: '/bin', NPM_TOKEN: 't' })
})

test('every npm ci in the repository goes through the verified install', () => {
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n')
    // Everything that runs or tells people and agents to run an install. Test
    // fixtures, vendored upstream docs and prose about the wrapper are excluded.
    .filter(file => /^(\.github\/(workflows|actions)\/.+\.ya?ml|Dockerfile|Taskfile\.yml|Agent\.md|scripts\/.+\.(mjs|sh|ps1)|frontend\/(?!vendor\/).+\.(sh|mjs|md)|frontend\/package\.json)$/.test(file) &&
      !file.endsWith('.test.mjs') && !file.startsWith('scripts/npm-ci-verified'))
  let verified = 0
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8')
    assert.ok(!/\bnpm (ci|install|i)\b/.test(text), file + ' runs npm ci without verified tarballs')
    assert.ok(!/\[[^\]]*\b(npm|npmCli|cli)\b[^\]]*,\s*'(ci|install)'/.test(text), file + ' runs npm ci without verified tarballs')
    verified += text.match(/npm-ci-verified\.mjs|verifiedCi\(/g)?.length ?? 0
  }
  assert.ok(verified >= 10, 'expected the verified install in the Dockerfile, workflows and desktop build')
  const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8')
  assert.match(dockerfile, /\nCOPY scripts\/npm-ci-verified\.mjs \/app\/scripts\/npm-ci-verified\.mjs\nRUN node \/app\/scripts\/npm-ci-verified\.mjs --include=dev --ignore-scripts\n/)
  assert.match(readFileSync(join(root, '.dockerignore'), 'utf8'), /\n!scripts\/npm-ci-verified\.mjs\n/)
})
