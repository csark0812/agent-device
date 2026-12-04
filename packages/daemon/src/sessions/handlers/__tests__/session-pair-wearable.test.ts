import { daemonPlatformServicesFixture } from '../../../__tests__/support/platform-services-fixture.ts';
import { test, expect, vi } from 'vitest';
import * as path from 'node:path';
import {
  mockResolveTargetDevice,
  makeSessionStore,
  noopInvoke,
} from '../../../__tests__/support/handlers/session-test-harness.ts';
import { handleSessionCommands } from '../../../__tests__/support/handlers/session-command-harness.ts';
import {
  type DeviceBinding,
  type RuntimeFacts,
  localRuntimeOwner,
  narrowDeviceBinding,
} from '@agent-device/contracts/platform-runtime';
import {
  pairWearableUse,
  type PlatformRuntimeOperations,
} from '@agent-device/contracts/platform-runtime-operations';
import type { PairWearableInput } from '@agent-device/contracts/wearable-pairing-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { DaemonRequest } from '../../../core/daemon-request.ts';
import {
  createTestHostEnvironment,
  createUnavailableRuntimeFactsForTest,
  mkdtempForTestSync,
} from '@agent-device/test-kit';
import { fakeCreateCommandSurface } from '../../../__tests__/support/command-surface-fake.ts';

const phone: DeviceInfo = {
  platform: 'apple',
  id: 'phone-1',
  name: 'iPhone 16',
  kind: 'simulator',
  target: 'mobile',
  appleOs: 'ios',
  booted: true,
};
const watch: DeviceInfo = {
  platform: 'apple',
  id: 'watch-1',
  name: 'Apple Watch',
  kind: 'simulator',
  target: 'mobile',
  appleOs: 'watchos',
  booted: true,
};

function pairingFacts(
  device: DeviceInfo,
  fact: RuntimeFacts<PlatformRuntimeOperations>['operations']['pairWearable'],
): RuntimeFacts<PlatformRuntimeOperations> {
  const facts = createUnavailableRuntimeFactsForTest(device, localRuntimeOwner('apple'));
  return { ...facts, operations: { ...facts.operations, pairWearable: fact } };
}

async function runPairWearable(
  input: unknown,
  overrides: {
    facts?: RuntimeFacts<PlatformRuntimeOperations>;
    pairWearable?: (
      input: PairWearableInput,
    ) => ReturnType<
      NonNullable<DeviceBinding<PlatformRuntimeOperations>['operations']['pairWearable']>
    >;
  } = {},
) {
  const facts = overrides.facts ?? pairingFacts(phone, { available: true });
  const pairWearable = vi.fn(
    overrides.pairWearable ??
      (async () => ({ pairId: 'pair-1', phone, wearable: watch, status: 'connected' as const })),
  );
  const bindDevice = vi.fn(async (device: DeviceInfo, use) => {
    const binding: DeviceBinding<PlatformRuntimeOperations> = {
      device,
      owner: localRuntimeOwner('apple'),
      facts,
      operations: { pairWearable },
      [Symbol.asyncDispose]: async () => undefined,
    };
    return narrowDeviceBinding(binding, use);
  });
  const req: DaemonRequest = {
    token: 't',
    session: 'default',
    command: 'pair-wearable',
    positionals: [],
    input: input as DaemonRequest['input'],
  };
  const response = await handleSessionCommands({
    host: createTestHostEnvironment(),
    createCommandSurface: fakeCreateCommandSurface,
    platformServices: daemonPlatformServicesFixture(),
    req,
    sessionName: 'default',
    logPath: path.join(mkdtempForTestSync('daemon'), 'daemon.log'),
    sessionStore: makeSessionStore(),
    invoke: noopInvoke,
    inspectFacts: async () => facts,
    bindDevice,
  });
  return { response, pairWearable, bindDevice };
}

test('pair-wearable returns both devices and the exact pairing status', async () => {
  mockResolveTargetDevice.mockResolvedValue(phone);

  const { response, pairWearable, bindDevice } = await runPairWearable({
    phone: { platform: 'ios', deviceId: ' phone-1 ' },
    wearable: { deviceId: 'watch-1' },
    boot: true,
  });

  expect(bindDevice).toHaveBeenCalledWith(phone, pairWearableUse);
  expect(pairWearable).toHaveBeenCalledWith({ wearable: { deviceId: 'watch-1' }, boot: true });
  const resolveFlags = mockResolveTargetDevice.mock.calls.at(-1)?.[0];
  expect(resolveFlags).toMatchObject({ platform: 'apple', udid: 'phone-1' });
  expect(response).toEqual({
    ok: true,
    data: {
      pairId: 'pair-1',
      phone: {
        platform: 'ios',
        appleOs: 'ios',
        id: 'phone-1',
        name: 'iPhone 16',
        kind: 'simulator',
        target: 'mobile',
        booted: true,
      },
      wearable: {
        platform: 'ios',
        appleOs: 'watchos',
        id: 'watch-1',
        name: 'Apple Watch',
        kind: 'simulator',
        target: 'mobile',
        booted: true,
      },
      status: 'connected',
    },
  });
});

test('pair-wearable rejects unsupported Apple phone OS leaves', async () => {
  const tv: DeviceInfo = { ...phone, id: 'tv-1', name: 'Apple TV', target: 'tv', appleOs: 'tvos' };
  mockResolveTargetDevice.mockResolvedValue(tv);

  const { response, bindDevice } = await runPairWearable(
    { phone: { platform: 'ios', deviceId: 'tv-1' }, boot: false },
    {
      facts: pairingFacts(tv, {
        available: false,
        reason: 'unsupported-platform-leaf',
        hint: 'Apple wearable pairing is supported only from an iOS or iPadOS Simulator.',
      }),
    },
  );

  expect(bindDevice).not.toHaveBeenCalled();
  expect(response?.ok).toBe(false);
  if (response && !response.ok) {
    expect(response.error.code).toBe('UNSUPPORTED_OPERATION');
    expect(response.error.hint).toMatch(/iOS or iPadOS Simulator/);
  }
});

test('pair-wearable rejects non-Apple phone platforms at input validation', async () => {
  await expect(
    runPairWearable({ phone: { platform: 'web', deviceId: 'page-1' }, boot: false }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  await expect(
    runPairWearable({ phone: { platform: 'ios', deviceId: 'phone-1' }, wearable: {}, boot: false }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  await expect(
    runPairWearable({ phone: { platform: 'ios', deviceId: 'phone-1' } }),
  ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
});
