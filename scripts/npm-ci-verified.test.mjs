import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cacheContentPath, checkTarball, lockfileTarballs, offlineCiArguments, prepareVerifiedCache } from './npm-ci-verified.mjs'

const root = new URL('..', import.meta.url).pathname
const integrity = contents => 'sha512-' + createHash('sha512').update(contents).digest('base64')
const tarball = (name, file, contents) => ({ version: '1.0.0', resolved: `https://registry.npmjs.org/${name}/-/${file}`, integrity: integrity(contents) })
const lock = () => ({ lockfileVersion: 3, packages: { '': { name: 'frontend' },
  'node_modules/picomatch': { resolved: 'vendor/picomatch', link: true },
  'vendor/picomatch': { version: '4.0.7' },
  'node_modules/regular': tarball('regular', 'regular-1.0.0.tgz', 'regular'),
  'node_modules/@scope/pkg': tarball('@scope/pkg', 'pkg-1.0.0.tgz', 'scoped'),
  'node_modules/regular/node_modules/nested': tarball('nested', 'nested-1.0.0.tgz', 'nested'),
  'node_modules/regular/node_modules/inside': { version: '1.0.0', inBundle: true },
  'node_modules/alias': { ...tarball('real-name', 'real-name-1.0.0.tgz', 'alias'), name: 'real-name' },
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
    value => { value.packages['node_modules/again'] = tarball('again', 'again-1.0.0.tgz', 'regular') },
  ]) { const value = lock(); mutate(value); assert.throws(() => lockfileTarballs(value)) }
})

test('verified tarballs land where pacote reads them by digest, and nothing else is written', async () => {
  const cache = mkdtempSync(join(tmpdir(), 'omni-npm-verified-'))
  try {
    const value = lock()
    const lockPath = join(cache, 'package-lock.json')
    writeFileSync(lockPath, JSON.stringify(value))
    const contents = { regular: 'regular', 'pkg': 'scoped', nested: 'nested', 'real-name': 'alias' }
    const fetched = url => Promise.resolve(Buffer.from(contents[url.split('/-/')[0].split('/').pop()]))
    const npmCache = join(cache, 'npm')
    assert.equal(await prepareVerifiedCache(lockPath, npmCache, fetched), 4)
    const stored = cacheContentPath(npmCache, value.packages['node_modules/regular'].integrity)
    assert.ok(stored.startsWith(join(npmCache, '_cacache', 'content-v2', 'sha512') + '/'))
    assert.equal(readFileSync(stored, 'utf8'), 'regular')

    const tampered = join(cache, 'tampered')
    const swapped = url => url.includes('/nested/') ? Promise.resolve(Buffer.from('evil')) : fetched(url)
    await assert.rejects(prepareVerifiedCache(lockPath, tampered, swapped), /lockfile integrity/)
    assert.ok(!existsSync(cacheContentPath(tampered, value.packages['node_modules/regular/node_modules/nested'].integrity)))
  } finally { rmSync(cache, { recursive: true, force: true }) }
  assert.throws(() => checkTarball(Buffer.from('a'), integrity('b')))
})

test('npm ci only runs offline against the verified cache with reviewed arguments', () => {
  const args = offlineCiArguments('/cache', ['--include=dev', '--ignore-scripts'])
  assert.deepEqual(args.slice(0, 6), ['ci', '--offline', '--no-audit', '--no-fund', '--cache', '/cache'])
  assert.throws(() => offlineCiArguments('/cache', []))
  for (const bad of ['--prefer-online', '--offline=false', '--cache=/other', '--registry=https://example.com', '--foreground-scripts'])
    assert.throws(() => offlineCiArguments('/cache', ['--ignore-scripts', bad]))
})

test('every npm ci in workflows, the Dockerfile and build scripts goes through the verified install', () => {
  const files = [...readdirSync(join(root, '.github/workflows')).map(name => join('.github/workflows', name)), 'Dockerfile',
    ...readdirSync(join(root, 'scripts')).filter(name => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && name !== 'npm-ci-verified.mjs').map(name => join('scripts', name))]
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
