import { describe, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';

import path from 'node:path';
import type { CliFlags } from '@agent-device/contracts/command';
import { readInputFromCli, runCommand } from '@agent-device/command-surface';
import { parseArgs } from '../cli/parser/args.ts';
import { createAgentDeviceClient } from '@agent-device/client';
import type { DaemonRequest, DaemonResponse } from '@agent-device/kernel/contracts';
import { mkdtempForTestSync } from '@agent-device/test-kit';

function flags(overrides: Partial<CliFlags> = {}): CliFlags {
  return overrides as CliFlags;
}

function tempStateDir(): string {
  const dir = path.join(
    mkdtempForTestSync('agent-device-app-test'),
    `agent-device-app-test-${randomUUID()}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

function createOpenClient(params: { stateDir: string; session: string; sessionReused?: boolean }) {
  const calls: Array<Omit<DaemonRequest, 'token'>> = [];
  const client = createAgentDeviceClient(
    { session: params.session, stateDir: params.stateDir },
    {
      transport: async (req) => {
        calls.push(req);
        return {
          ok: true,
          data: { sessionReused: params.sessionReused ?? false },
        } satisfies DaemonResponse;
      },
    },
  );
  return { client, calls };
}

const readOpen = (positionals: string[], cliFlags: CliFlags) =>
  readInputFromCli('open', positionals, cliFlags) as { launchEnvironment?: Record<string, string> };

describe('open launch environment', () => {
  test('parses repeatable entries and preserves equals signs in values', () => {
    const parsed = parseArgs(
      [
        'open',
        'com.example.app',
        '--launch-env',
        '_XCAppClipURL=https://example.com/clip?id=42',
        '--launch-env',
        'MODE=test',
      ],
      { strictFlags: true },
    );

    expect(parsed.flags.launchEnvironmentEntries).toEqual([
      '_XCAppClipURL=https://example.com/clip?id=42',
      'MODE=test',
    ]);
    expect(readOpen(parsed.positionals, parsed.flags)).toMatchObject({
      launchEnvironment: {
        _XCAppClipURL: 'https://example.com/clip?id=42',
        MODE: 'test',
      },
    });
  });

  test.each([
    { entries: ['MISSING_SEPARATOR'], message: /KEY=VALUE/ },
    { entries: ['=value'], message: /non-empty/ },
    { entries: ['MODE=one', 'MODE=two'], message: /duplicate key MODE/ },
    { entries: ['SIMCTL_CHILD_MODE=test'], message: /omit the SIMCTL_CHILD_/ },
    { entries: ['MODE=bad\0value'], message: /cannot contain NUL/ },
  ])('rejects invalid CLI entries: $entries', ({ entries, message }) => {
    expect(() =>
      readOpen(['com.example.app'], flags({ launchEnvironmentEntries: entries })),
    ).toThrow(message);
  });

  test('projects launch environment onto the daemon request', async () => {
    const stateDir = tempStateDir();
    try {
      const { client, calls } = createOpenClient({ stateDir, session: 'launch-env' });
      await runCommand(client, 'open', {
        app: 'com.example.app',
        launchEnvironment: { _XCAppClipURL: 'https://example.com/clip' },
      });
      expect(calls[0]?.flags?.launchEnvironment).toEqual({
        _XCAppClipURL: 'https://example.com/clip',
      });
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test('rejects non-string typed values before sending the daemon request', async () => {
    const stateDir = tempStateDir();
    try {
      const { client, calls } = createOpenClient({ stateDir, session: 'launch-env-type' });
      await expect(
        runCommand(client, 'open', {
          app: 'com.example.app',
          launchEnvironment: { MODE: 42 } as unknown as Record<string, string>,
        }),
      ).rejects.toThrow(/value for MODE must be a string/);
      expect(calls).toHaveLength(0);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test('preserves __proto__ as an ordinary CLI environment variable name', () => {
    const fromCli = readOpen(
      ['com.example.app'],
      flags({ launchEnvironmentEntries: ['__proto__=safe'] }),
    );
    expect(Object.hasOwn(fromCli.launchEnvironment ?? {}, '__proto__')).toBe(true);
    expect(fromCli.launchEnvironment?.['__proto__']).toBe('safe');
  });

  test('rejects NUL-containing typed environment values', async () => {
    const stateDir = tempStateDir();
    try {
      const { client, calls } = createOpenClient({ stateDir, session: 'launch-env-nul' });
      await expect(
        runCommand(client, 'open', {
          app: 'com.example.app',
          launchEnvironment: { MODE: 'bad\0value' },
        }),
      ).rejects.toThrow(/cannot contain NUL/);
      expect(calls).toHaveLength(0);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
