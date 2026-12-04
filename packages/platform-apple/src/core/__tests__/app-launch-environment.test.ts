import { beforeEach, test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { mkdtempForTest } from '../../__tests__/tmp-dir.ts';

vi.mock('@agent-device/host-kit/command', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent-device/host-kit/command')>();
  return { ...actual, runCmd: vi.fn(actual.runCmd) };
});
// Keyboard intro preparation has its own coverage in ios-simulator-keyboard.test.ts.
vi.mock('../ios-simulator-keyboard.ts', () => ({ prepareIosSimulatorKeyboardIntros: vi.fn() }));
vi.mock('../simulator.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../simulator.ts')>();
  return { ...actual, ensureBootedSimulator: vi.fn(actual.ensureBootedSimulator) };
});

const execActual = await vi.importActual<typeof import('@agent-device/host-kit/command')>(
  '@agent-device/host-kit/command',
);
const simulatorActual = await vi.importActual<typeof import('../simulator.ts')>('../simulator.ts');

import { openIosApp } from '../app-launch.ts';
import { ensureBootedSimulator } from '../simulator.ts';
import { runCmd } from '@agent-device/host-kit/command';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { assertRejectsAppError } from '../../__tests__/app-error.ts';
import {
  IOS_TEST_DEVICE,
  IOS_TEST_SIMULATOR,
  MACOS_TEST_DEVICE,
} from './apple-core-stub-helpers.ts';

const mockRunCmd = vi.mocked(runCmd);
const mockEnsureBootedSimulator = vi.mocked(ensureBootedSimulator);

beforeEach(() => {
  vi.resetAllMocks();
  mockRunCmd.mockImplementation(execActual.runCmd);
  mockEnsureBootedSimulator.mockImplementation(simulatorActual.ensureBootedSimulator);
});

const IPADOS_TEST_SIMULATOR: DeviceInfo = {
  ...IOS_TEST_SIMULATOR,
  id: 'ipad-sim-1',
  name: 'iPad Pro',
  appleOs: 'ipados',
};

function launchCalls() {
  return mockRunCmd.mock.calls.filter(([, args]) => args?.[1] === 'launch');
}

test('openIosApp translates launch environment keys for the iOS simulator child process', async () => {
  mockEnsureBootedSimulator.mockResolvedValue();
  mockRunCmd.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

  await openIosApp(IOS_TEST_SIMULATOR, 'MyApp', {
    appBundleId: 'com.example.app',
    launchArgs: ['-FeatureFlag', 'YES'],
    launchEnvironment: {
      _XCAppClipURL: 'https://example.com/clip?id=42',
      MODE: 'test',
    },
  });

  const calls = launchCalls();
  assert.equal(calls.length, 1);
  const [command, args, options] = calls[0] ?? [];
  assert.equal(command, 'xcrun');
  assert.deepEqual(args, ['simctl', 'launch', 'sim-1', 'com.example.app', '-FeatureFlag', 'YES']);
  assert.equal(options?.envOverrides?.SIMCTL_CHILD__XCAppClipURL, 'https://example.com/clip?id=42');
  assert.equal(options?.envOverrides?.SIMCTL_CHILD_MODE, 'test');
  assert.equal(options?.envOverrides?._XCAppClipURL, undefined);
});

test('openIosApp translates launch environment keys for an iPadOS simulator', async () => {
  mockEnsureBootedSimulator.mockResolvedValue();
  mockRunCmd.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

  await openIosApp(IPADOS_TEST_SIMULATOR, 'MyApp', {
    appBundleId: 'com.example.app',
    launchEnvironment: { MODE: 'ipad-test' },
  });

  const [, , options] = launchCalls()[0] ?? [];
  assert.equal(options?.envOverrides?.SIMCTL_CHILD_MODE, 'ipad-test');
});

test('openIosApp captures launch console output when launch environment is set', async () => {
  const tmpDir = await mkdtempForTest('agent-device-ios-console-env-test-');
  const launchConsolePath = path.join(tmpDir, 'console.log');
  mockEnsureBootedSimulator.mockResolvedValue();
  mockRunCmd.mockResolvedValue({ stdout: 'started', stderr: '', exitCode: 0 });

  await openIosApp(IOS_TEST_SIMULATOR, 'MyApp', {
    appBundleId: 'com.example.app',
    launchConsole: launchConsolePath,
    launchEnvironment: { MODE: 'private-mode' },
  });

  const [, , options] = launchCalls()[0] ?? [];
  assert.equal(options?.envOverrides?.SIMCTL_CHILD_MODE, 'private-mode');
  assert.equal(await fs.readFile(launchConsolePath, 'utf8'), 'started');
});

test('openIosApp applies launch environment before opening custom-scheme URL', async () => {
  mockEnsureBootedSimulator.mockResolvedValue();
  mockRunCmd.mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });

  await openIosApp(IOS_TEST_SIMULATOR, 'MyApp', {
    appBundleId: 'com.example.app',
    url: 'myapp://item/42',
    launchEnvironment: { MODE: 'test' },
  });

  const xcrunArgs = mockRunCmd.mock.calls.map(([, args]) => args?.[1]);
  const launchIndex = xcrunArgs.indexOf('launch');
  const openUrlIndex = xcrunArgs.indexOf('openurl');
  assert.ok(launchIndex >= 0 && openUrlIndex > launchIndex, 'expected launch before openurl');
  assert.equal(mockRunCmd.mock.calls[launchIndex]?.[2]?.envOverrides?.SIMCTL_CHILD_MODE, 'test');
  assert.equal(mockRunCmd.mock.calls[openUrlIndex]?.[2]?.envOverrides, undefined);
});

test('openIosApp rejects launchEnvironment combined with bare URL deep link', async () => {
  mockEnsureBootedSimulator.mockResolvedValue();
  await assertRejectsAppError(
    () =>
      openIosApp(IOS_TEST_SIMULATOR, 'myapp://item/42', {
        launchEnvironment: { MODE: 'test' },
      }),
    { code: 'INVALID_ARGS', message: /simctl openurl/ },
  );
});

test('openIosApp rejects launchEnvironment on a physical iOS device', async () => {
  await assertRejectsAppError(
    () => openIosApp(IOS_TEST_DEVICE, 'MyApp', { launchEnvironment: { MODE: 'test' } }),
    { code: 'UNSUPPORTED_OPERATION', message: /iOS Simulator/ },
  );
});

test('openIosApp rejects launchEnvironment on macOS', async () => {
  await assertRejectsAppError(
    () => openIosApp(MACOS_TEST_DEVICE, 'TextEdit', { launchEnvironment: { MODE: 'test' } }),
    { code: 'UNSUPPORTED_OPERATION', message: /iOS Simulator/ },
  );
});
