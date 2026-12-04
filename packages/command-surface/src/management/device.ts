import { PUBLIC_COMMANDS } from '@agent-device/command-registry/catalog';
import type { CommandSchemaOverride } from '@agent-device/command-registry/command-schema';
import type { CommandResultMap } from '@agent-device/command-registry/command-result';
import {
  BOOT_PICK_POLICIES,
  DEVICE_KINDS,
  DEVICE_TARGETS,
  PUBLIC_PLATFORMS,
} from '@agent-device/kernel/device';
import {
  booleanField,
  booleanSchema,
  integerField,
  enumField,
  enumSchema,
  looseObjectSchema,
  numberSchema,
  objectSchema,
  stringSchema,
  jsonSchemaField,
  requiredField,
} from '../command-input.ts';
import { AppError } from '@agent-device/kernel/errors';
import type {
  WearablePairingEndpoint,
  WearableSelector,
} from '@agent-device/contracts/wearable-pairing-runtime';
import type { JsonSchema } from '../command-contract.ts';
import { commonInputFromFlags, direct, request } from '../cli-grammar/common.ts';
import type { CliReader, DaemonWriter } from '../cli-grammar/types.ts';
import { defineCommandFacet } from '../family/types.ts';
import { defineFieldCommandMetadata } from '../field-command-contract.ts';

// boot / shutdown share the resolved-device header (packages/contracts/src/device.ts).
const deviceHeaderProperties: Record<string, JsonSchema> = {
  // Public leaf vocabulary (ios | macos | android | harmonyos | vega | linux | web): boot/shutdown
  // emit publicPlatformString, never the internal `apple` platform.
  platform: enumSchema(PUBLIC_PLATFORMS),
  target: enumSchema(DEVICE_TARGETS),
  device: stringSchema('Human-readable device name.'),
  id: stringSchema('Stable device id.'),
  kind: enumSchema(DEVICE_KINDS),
};
const deviceHeaderRequired = ['platform', 'target', 'device', 'id', 'kind'] as const;

// TargetShutdownResult (packages/contracts/src/target-shutdown-contract.ts).
const targetShutdownResultSchema: JsonSchema = objectSchema(
  {
    success: booleanSchema(),
    exitCode: numberSchema(),
    stdout: stringSchema(),
    stderr: stringSchema(),
    error: looseObjectSchema('Normalized error detail when shutdown failed.'),
  },
  ['success', 'exitCode', 'stdout', 'stderr'],
);

/**
 * This family's advertised MCP `outputSchema`s, keyed by daemon command name and projected into
 * the command map by `command-output-schemas.ts`. Non-strict like every other entry: no
 * `additionalProperties: false`, so additive response fields such as `cost` keep validating.
 * Neither command carries the post-action observation trait (#1652): both are device-runtime
 * commands, not interaction commands, so no settle graft applies here.
 */
export const DEVICE_MANAGEMENT_COMMAND_OUTPUT_SCHEMAS = {
  boot: objectSchema(
    {
      ...deviceHeaderProperties,
      booted: { type: 'boolean', const: true },
      selection: objectSchema(
        {
          reason: stringSchema('Why this device was chosen, such as newest-bootable-local.'),
          source: stringSchema('Where it came from: session, local, or provider.'),
          candidateCount: numberSchema(),
          bootOccurred: booleanSchema(),
        },
        ['reason', 'source', 'candidateCount', 'bootOccurred'],
      ),
    },
    [...deviceHeaderRequired, 'booted'],
  ),
  shutdown: objectSchema({ ...deviceHeaderProperties, shutdown: targetShutdownResultSchema }, [
    ...deviceHeaderRequired,
    'shutdown',
  ]),
  'pair-wearable': objectSchema(
    {
      pairId: stringSchema('CoreSimulator pair id, or the Android phone and Wear serial pair.'),
      phone: looseObjectSchema('Resolved phone device.'),
      wearable: looseObjectSchema('Resolved watchOS simulator or Wear OS device.'),
      status: enumSchema(['connected', 'paired', 'human-step-required'] as const),
      remainingHumanStep: stringSchema('Setup a person must still finish on the devices.'),
    },
    ['pairId', 'phone', 'wearable', 'status'],
  ),
} satisfies Pick<Record<keyof CommandResultMap, JsonSchema>, 'boot' | 'shutdown' | 'pair-wearable'>;

const devicesCommandMetadata = defineFieldCommandMetadata(
  'devices',
  'List available devices and simulators that can be selected for automation. Results include the platform, device name, and available platform-specific identifiers for selection.',
  {},
);

const capabilitiesCommandMetadata = defineFieldCommandMetadata(
  'capabilities',
  'List the commands supported by the selected device or active session. Device-selection inputs support capability checks without an open session.',
  {},
);

const bootCommandMetadata = defineFieldCommandMetadata(
  'boot',
  'Boot or prepare the selected device or simulator so later commands can target it. The device is chosen through the device-selection inputs, not by naming it here. On Limrun, allocate or reuse an instance. Existing-instance credentials attach without creating one.',
  {
    headless: booleanField('Boot without showing simulator UI when supported.'),
    pick: enumField(
      BOOT_PICK_POLICIES,
      'When no device is named and several equally preferred devices match, all shut down, boot one instead of failing: newest picks mobile over TV, then the newest OS version, then the first name in name order (numbers compared by value; not device age), which alone decides for stopped Android AVDs because they report no OS version. Several booted matches still fail.',
    ),
    timeoutMs: integerField(
      'Startup budget in milliseconds. Bounds the boot wait, so a never-booted Simulator can finish its first-boot migration or a cold emulator its boot; omit for the default startup behavior.',
      { min: 1 },
    ),
  },
);

const shutdownCommandMetadata = defineFieldCommandMetadata(
  'shutdown',
  'Shutdown a selected simulator or emulator. On Limrun, delete a created instance or release an attachment. Apps and data on a deleted instance are lost. A Limrun connection without an instance fails with DEVICE_NOT_FOUND and details.reason provider_instance_unallocated and creates nothing.',
  {},
);

const pairWearableCommandMetadata = defineFieldCommandMetadata(
  'pair-wearable',
  'Pair an iPhone Simulator with a watchOS Simulator, or prepare Android phone and Wear OS transports and report any remaining human setup step.',
  {
    phone: requiredField(
      jsonSchemaField<WearablePairingEndpoint>({
        type: 'object',
        description: 'Phone endpoint containing platform and deviceId.',
        properties: {
          platform: { type: 'string', enum: ['ios', 'android'] },
          deviceId: { type: 'string' },
        },
        required: ['platform', 'deviceId'],
        additionalProperties: false,
      }),
    ),
    wearable: jsonSchemaField<WearableSelector>({
      type: 'object',
      description: 'Optional wearable, chosen by deviceId, name, or both.',
      properties: {
        deviceId: { type: 'string', pattern: '\\S' },
        name: { type: 'string', pattern: '\\S' },
      },
      oneOf: [
        { required: ['deviceId'], not: { required: ['name'] } },
        { required: ['name'], not: { required: ['deviceId'] } },
        { required: ['deviceId', 'name'] },
      ],
      additionalProperties: false,
    }),
    boot: requiredField(booleanField('Boot the selected wearable before pairing.')),
  },
);

const pairWearableCliSchema = {
  allowedFlags: ['boot'],
  positionalArgs: ['phone-device-id', 'wearable-device-id?'],
} as const satisfies CommandSchemaOverride;

const pairWearableCliReader: CliReader = (positionals, flags) => {
  if (flags.platform !== 'ios' && flags.platform !== 'android') {
    throw new AppError(
      'INVALID_ARGS',
      'pair-wearable requires --platform ios or --platform android.',
    );
  }
  const phoneId = positionals[0]?.trim();
  if (!phoneId) {
    throw new AppError('INVALID_ARGS', 'pair-wearable requires a phone device id.');
  }
  const wearableId = positionals[1]?.trim();
  return {
    ...commonInputFromFlags(flags),
    phone: { platform: flags.platform, deviceId: phoneId },
    ...(wearableId ? { wearable: { deviceId: wearableId } } : {}),
    boot: flags.boot === true,
  };
};

// The phone endpoint is also the request's device selector, so routing, device claims, and
// request-scoped tool providers address the phone rather than an unselected default.
const pairWearableDaemonWriter: DaemonWriter = (input) =>
  request(
    PUBLIC_COMMANDS.pairWearable,
    [],
    { ...input, ...phoneSelector(input.phone) },
    {
      phone: input.phone,
      ...(input.wearable ? { wearable: input.wearable } : {}),
      boot: input.boot,
    },
  );

function phoneSelector(phone: unknown): Record<string, string> {
  if (!phone || typeof phone !== 'object') return {};
  const { platform, deviceId } = phone as { platform?: unknown; deviceId?: unknown };
  if (typeof deviceId !== 'string') return {};
  if (platform === 'ios') return { platform: 'ios', udid: deviceId };
  if (platform === 'android') return { platform: 'android', serial: deviceId };
  return {};
}

const bootCliSchema = {
  allowedFlags: ['headless', 'pick', 'timeoutMs'],
} as const satisfies CommandSchemaOverride;

const devicesCliSchema = {} as const satisfies CommandSchemaOverride;

const capabilitiesCliSchema = {} as const satisfies CommandSchemaOverride;

const shutdownCliSchema = {} as const satisfies CommandSchemaOverride;

const commonCliReader: CliReader = (_positionals, flags) => commonInputFromFlags(flags);

const bootCliReader: CliReader = (_positionals, flags) => ({
  ...commonInputFromFlags(flags),
  headless: flags.headless,
  pick: flags.pick,
  timeoutMs: flags.timeoutMs,
});

const devicesDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.devices);
const capabilitiesDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.capabilities);
const bootDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.boot);
const shutdownDaemonWriter: DaemonWriter = direct(PUBLIC_COMMANDS.shutdown);

const devicesCommandFacet = defineCommandFacet({
  name: 'devices',
  effect: 'read',
  text: {
    summary: 'List available devices and simulators',
    searchHint: 'emulators udid serial',
  },
  metadata: devicesCommandMetadata,
  run: (client, input) => client.devices.list(input),
  cliSchema: devicesCliSchema,
  cliReader: commonCliReader,
  daemonWriter: devicesDaemonWriter,
});

const capabilitiesCommandFacet = defineCommandFacet({
  name: 'capabilities',
  effect: 'read',
  text: {
    summary: 'List supported commands for the selected device',
    searchHint: 'features',
    cliDetail: 'Select an explicit target with --platform/--device/--udid/--serial.',
  },
  metadata: capabilitiesCommandMetadata,
  run: (client, input) => client.devices.capabilities(input),
  cliSchema: capabilitiesCliSchema,
  cliReader: commonCliReader,
  daemonWriter: capabilitiesDaemonWriter,
});

const bootCommandFacet = defineCommandFacet({
  name: 'boot',
  effect: 'write',
  text: {
    summary: 'Boot target device/simulator',
    searchHint: 'start emulator',
  },
  metadata: bootCommandMetadata,
  run: (client, input) => client.devices.boot(input),
  cliSchema: bootCliSchema,
  cliReader: bootCliReader,
  daemonWriter: bootDaemonWriter,
});

const shutdownCommandFacet = defineCommandFacet({
  name: 'shutdown',
  effect: 'destructive',
  text: {
    summary: 'Shutdown target simulator/emulator',
    searchHint: 'stop',
    cliDetail: 'For an active session, use close --shutdown.',
  },
  metadata: shutdownCommandMetadata,
  run: (client, input) => client.devices.shutdown(input),
  cliSchema: shutdownCliSchema,
  cliReader: commonCliReader,
  daemonWriter: shutdownDaemonWriter,
});

const pairWearableCommandFacet = defineCommandFacet({
  name: 'pair-wearable',
  effect: 'write',
  text: {
    summary: 'Pair a phone with a watchOS or Wear OS target',
    searchHint: 'watch companion simctl',
    cliDetail:
      'Usage: pair-wearable <phone-device-id> [wearable-device-id] --platform ios|android [--boot].',
  },
  metadata: pairWearableCommandMetadata,
  run: (client, input) => client.devices.pairWearable(input),
  cliSchema: pairWearableCliSchema,
  cliReader: pairWearableCliReader,
  daemonWriter: pairWearableDaemonWriter,
});

export const deviceManagementCommandFacets = [
  devicesCommandFacet,
  capabilitiesCommandFacet,
  bootCommandFacet,
  shutdownCommandFacet,
  pairWearableCommandFacet,
] as const;
