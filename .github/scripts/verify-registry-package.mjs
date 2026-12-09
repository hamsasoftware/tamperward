import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const PACKAGE = 'tamperward';
const REGISTRY = 'https://registry.npmjs.org/';
const TIMEOUT_MS = 7 * 60_000;
const ATTEMPT_MS = 20_000;
const RETRY_MS = 15_000;
const SHA256 = /^[a-f0-9]{64}$/;

function packFromRegistry(ref, timeout) {
  const dir = mkdtempSync(join(tmpdir(), 'tw-public-package-'));
  try {
    const result = spawnSync('npm', [
      'pack', `${PACKAGE}@${ref}`, '--json', '--ignore-scripts', '--prefer-online',
      `--registry=${REGISTRY}`, '--fetch-retries=0', `--cache=${join(dir, 'cache')}`,
      `--userconfig=${join(dir, 'user.npmrc')}`, `--globalconfig=${join(dir, 'global.npmrc')}`,
    ], { cwd: dir, encoding: 'utf8', timeout, killSignal: 'SIGKILL' });
    if (result.status !== 0) {
      throw result.error ?? new Error(`npm pack exited ${result.status}`);
    }
    const [packed] = JSON.parse(result.stdout);
    const filename = `${PACKAGE}-${packed?.version}.tgz`;
    if (packed?.name !== PACKAGE || packed.filename !== filename || !/^[\w.+-]+\.tgz$/.test(filename)) {
      throw new Error('npm pack returned unexpected package metadata');
    }
    const sha256 = createHash('sha256').update(readFileSync(join(dir, filename))).digest('hex');
    return { version: packed.version, sha256 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function verifyRegistryPackage(version, expectedSha256, {
  pack = packFromRegistry,
  now = () => performance.now(),
  sleep = setTimeout,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version)) {
    throw new Error('expected a release version');
  }
  if (expectedSha256 !== undefined && !SHA256.test(expectedSha256)) {
    throw new Error('the release receipt is missing a valid tarball SHA-256');
  }

  const tag = version.split('+')[0].includes('-') ? 'next' : 'latest';
  // A fresh publish checks the same tag readers will use. Recovery may run after
  // that tag has advanced, so it checks the recorded release version directly.
  const ref = expectedSha256 === undefined ? version : tag;
  const deadline = now() + timeoutMs;
  let reason = 'no download attempt completed';
  let remaining;
  while ((remaining = deadline - now()) > 0) {
    let packed;
    try {
      packed = pack(ref, Math.max(1, Math.floor(Math.min(remaining, ATTEMPT_MS))));
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    if (packed?.version === version) {
      if (expectedSha256 !== undefined && packed.sha256 !== expectedSha256) {
        throw new Error(`the registry tarball for ${PACKAGE}@${version} differs from the verified release artifact`);
      }
      return packed;
    }
    if (packed) reason = `${PACKAGE}@${ref} resolved to ${packed.version}`;
    remaining = deadline - now();
    if (remaining > 0) await sleep(Math.min(remaining, RETRY_MS));
  }
  throw new Error(`public npm download for ${PACKAGE}@${version} was not ready within ${Math.ceil(timeoutMs / 1000)}s (${reason})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { EXPECTED_VERSION, ARTIFACT_RECEIPT, PUBLISHED_THIS_RUN } = process.env;
    let expectedSha256;
    if (PUBLISHED_THIS_RUN === 'true') {
      if (!ARTIFACT_RECEIPT) throw new Error('a fresh publish requires the verified artifact receipt');
      const receipt = JSON.parse(readFileSync(ARTIFACT_RECEIPT, 'utf8'));
      if (receipt.version !== EXPECTED_VERSION || !SHA256.test(receipt.sha256)) {
        throw new Error('the artifact receipt does not match the planned version and tarball');
      }
      expectedSha256 = receipt.sha256;
    }
    console.log(`Waiting for the public npm download of ${PACKAGE}@${EXPECTED_VERSION}.`);
    const { sha256 } = await verifyRegistryPackage(EXPECTED_VERSION, expectedSha256);
    console.log(`Verified public npm download for ${PACKAGE}@${EXPECTED_VERSION} (SHA-256 ${sha256}).`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
