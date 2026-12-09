import assert from 'node:assert/strict'
import test from 'node:test'
import { buildVersions, expectedMacTarget, verifyArchitectures, verifyBuildVersion } from './verify-macos-binary.mjs'

const env = { BUILD_PLATFORM: 'darwin/amd64', OMNI_TARGET_ARCH: 'x86_64', MACOSX_DEPLOYMENT_TARGET: '13.0', OMNI_MACOS_SDK: '27.2' }
const commands = (minos = '13.0', sdk = '27.2', platform = '1') => `omni_money:
Load command 8
      cmd LC_LOAD_DYLINKER
Load command 9
      cmd LC_BUILD_VERSION
  cmdsize 32
 platform ${platform}
    minos ${minos}
      sdk ${sdk}
   ntools 1
Load command 10
      cmd LC_SOURCE_VERSION
`

test('the macOS target comes from BUILD_PLATFORM and must agree with the fixed toolchain', () => {
  assert.deepEqual(expectedMacTarget(env), { arch: 'x86_64', minos: '13.0', sdk: '27.2' })
  assert.equal(expectedMacTarget({ ...env, BUILD_PLATFORM: 'darwin/arm64', OMNI_TARGET_ARCH: 'arm64' }).arch, 'arm64')
  for (const bad of [{ BUILD_PLATFORM: 'linux/amd64' }, { OMNI_TARGET_ARCH: 'arm64' }, { OMNI_TARGET_ARCH: undefined },
    { MACOSX_DEPLOYMENT_TARGET: '' }, { OMNI_MACOS_SDK: 'latest' }]) {
    assert.throws(() => expectedMacTarget({ ...env, ...bad }))
  }
})

test('a universal, host-CPU or empty binary is rejected', () => {
  const expected = expectedMacTarget(env)
  verifyArchitectures('x86_64\n', expected)
  for (const bad of ['arm64\n', 'x86_64 arm64\n', '', 'x86_64h\n']) assert.throws(() => verifyArchitectures(bad, expected))
})

test('the deployment target and SDK must match exactly in a single macOS build version', () => {
  const expected = expectedMacTarget(env)
  assert.deepEqual(buildVersions(commands()), [{ platform: '1', minos: '13.0', sdk: '27.2' }])
  verifyBuildVersion(commands(), expected)
  for (const bad of [commands('12.0'), commands('13.0', '26.5'), commands('13.0', 'n/a'), commands('13.0', '27.2', '6'),
    commands() + commands(), 'omni_money:\nLoad command 1\n      cmd LC_VERSION_MIN_MACOSX\n', commands() + 'Load command 11\n      cmd LC_VERSION_MIN_MACOSX\n']) {
    assert.throws(() => verifyBuildVersion(bad, expected))
  }
})
