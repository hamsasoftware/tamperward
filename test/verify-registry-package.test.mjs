import { expect, it, vi } from 'vitest';
import { verifyRegistryPackage } from '../.github/scripts/verify-registry-package.mjs';

const VERSION = '2.60.0';
const SHA256 = '1'.repeat(64);

function fakeClock() {
  let time = 0;
  return {
    now: () => time,
    sleep: vi.fn(async (ms) => { time += ms; }),
  };
}

it('waits through a missing download and a stale stable tag before accepting the verified artifact', async () => {
  const clock = fakeClock();
  const pack = vi.fn()
    .mockImplementationOnce(() => { throw new Error('registry download returned HTTP 404'); })
    .mockReturnValueOnce({ version: '2.59.0', sha256: '2'.repeat(64) })
    .mockReturnValueOnce({ version: VERSION, sha256: SHA256 });

  await expect(verifyRegistryPackage(VERSION, SHA256, { ...clock, pack })).resolves.toEqual({ version: VERSION, sha256: SHA256 });
  expect(pack.mock.calls.map(([ref]) => ref)).toEqual(['latest', 'latest', 'latest']);
  expect(clock.sleep).toHaveBeenCalledTimes(2);
});

it('uses next for a fresh prerelease and the exact version for recovery', async () => {
  const version = `${VERSION}-rc.1`;
  const pack = vi.fn().mockReturnValue({ version, sha256: SHA256 });

  await verifyRegistryPackage(version, SHA256, { pack });
  await verifyRegistryPackage(version, undefined, { pack });

  expect(pack.mock.calls.map(([ref]) => ref)).toEqual(['next', version]);
});

it('rejects a download for the expected version if its bytes differ from the receipt', async () => {
  const pack = vi.fn().mockReturnValue({ version: VERSION, sha256: '2'.repeat(64) });
  const clock = fakeClock();

  await expect(verifyRegistryPackage(VERSION, SHA256, { ...clock, pack })).rejects.toThrow(/differs from the verified release artifact/);
  expect(pack).toHaveBeenCalledTimes(1);
  expect(clock.sleep).not.toHaveBeenCalled();
});

it('caps both waiting and the timeout passed to the final attempt', async () => {
  const clock = fakeClock();
  const pack = vi.fn(() => { throw new Error('download unavailable'); });

  await expect(verifyRegistryPackage(VERSION, undefined, { ...clock, pack, timeoutMs: 50_000 }))
    .rejects.toThrow(/not ready within 50s \(download unavailable\)/);
  expect(pack.mock.calls.map(([, timeout]) => timeout)).toEqual([20_000, 20_000, 20_000, 5_000]);
  expect(clock.now()).toBe(50_000);
});
