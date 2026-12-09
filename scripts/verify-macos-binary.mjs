import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The Intel artifact is cross-built on Apple silicon. Its CPU, minimum macOS
// and SDK are therefore verified from the Mach-O headers, not from the host.
export function expectedMacTarget(env) {
  const arch = { 'darwin/amd64': 'x86_64', 'darwin/arm64': 'arm64' }[env.BUILD_PLATFORM]
  assert.ok(arch, 'BUILD_PLATFORM must name a macOS release target')
  assert.equal(env.OMNI_TARGET_ARCH, arch, 'The fixed toolchain target differs from BUILD_PLATFORM')
  assert.match(env.MACOSX_DEPLOYMENT_TARGET || '', /^\d+\.\d+$/, 'MACOSX_DEPLOYMENT_TARGET is required')
  assert.match(env.OMNI_MACOS_SDK || '', /^\d+\.\d+$/, 'The locked macOS SDK is required')
  return { arch, minos: env.MACOSX_DEPLOYMENT_TARGET, sdk: env.OMNI_MACOS_SDK }
}

export function verifyArchitectures(output, expected) {
  assert.deepEqual(output.trim().split(/\s+/).filter(Boolean), [expected.arch], 'Unexpected Mach-O architectures')
}

export function buildVersions(loadCommands) {
  const versions = []
  for (const block of loadCommands.split(/^Load command \d+$/m).slice(1)) {
    if (!/^\s*cmd LC_BUILD_VERSION$/m.test(block)) continue
    const field = name => block.match(new RegExp(`^\\s*${name} (\\S+)$`, 'm'))?.[1]
    versions.push({ platform: field('platform'), minos: field('minos'), sdk: field('sdk') })
  }
  return versions
}

export function verifyBuildVersion(loadCommands, expected) {
  const versions = buildVersions(loadCommands)
  assert.equal(versions.length, 1, 'Exactly one LC_BUILD_VERSION is required')
  // Platform 1 is macOS. Older LC_VERSION_MIN_* commands are not accepted.
  assert.deepEqual(versions[0], { platform: '1', minos: expected.minos, sdk: expected.sdk }, 'Unexpected macOS deployment target or SDK')
  assert.doesNotMatch(loadCommands, /^\s*cmd LC_VERSION_MIN_MACOSX$/m, 'Legacy macOS version command is not allowed')
}

function tool(name, args) {
  const result = spawnSync('xcrun', [name, ...args], { encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 })
  assert.equal(result.status, 0, result.stderr || String(result.error || `${name} failed`))
  return result.stdout
}

export function verifyMacBinary(binary, env = process.env) {
  assert.equal(process.platform, 'darwin', 'macOS only')
  assert.ok(binary && lstatSync(binary).isFile() && !lstatSync(binary).isSymbolicLink(), 'Pass a regular Mach-O binary')
  const expected = expectedMacTarget(env)
  verifyArchitectures(tool('lipo', ['-archs', binary]), expected)
  verifyBuildVersion(tool('otool', ['-l', binary]), expected)
  return expected
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const expected = verifyMacBinary(process.argv[2])
    console.log(`Mach-O verified: ${expected.arch}, minimum macOS ${expected.minos}, SDK ${expected.sdk}`)
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
