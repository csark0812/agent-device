import { errorResponse, type DaemonResponse } from '@agent-device/kernel/contracts';
import { pairWearableUse } from '@agent-device/contracts/platform-runtime-operations';
import type {
  WearablePairingEndpoint,
  WearableSelector,
} from '@agent-device/contracts/wearable-pairing-runtime';
import { publicPlatformString, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import { resolveCommandDevice } from '../../resources/session-device-resolution.ts';
import {
  requireRuntimeBinding,
  requireRuntimeFacts,
  type RuntimeCommandHandlerParams,
} from '../../core/session-runtime-admission.ts';
import { resolveSortedAndroidSerialAllowlist } from '../../core/device-readiness-input.ts';

type PairWearableRequestInput = Readonly<{
  phone: WearablePairingEndpoint;
  wearable?: WearableSelector;
  boot: boolean;
}>;

/**
 * Pairs an explicit phone endpoint with a wearable: CoreSimulator pairing for an iPhone/iPad
 * Simulator, or Wear transport readiness for an Android phone. The phone is always the explicit
 * identity in the input, never the active session's device, so a session cannot redirect it.
 */
export async function handlePairWearableCommand(
  params: RuntimeCommandHandlerParams,
): Promise<DaemonResponse> {
  const input = readPairWearableInput(params.req.input);
  const flags = params.req.flags ?? {};
  // Preserve isolation flags from the admitted request while forcing the explicit phone
  // identity. The Apple family selector lets a watchOS UDID reach capability refusal.
  const phoneFlags =
    input.phone.platform === 'ios'
      ? { ...flags, platform: 'apple' as const, udid: input.phone.deviceId }
      : { ...flags, platform: 'android' as const, serial: input.phone.deviceId };
  const device = await resolveCommandDevice({
    req: { ...params.req, flags: phoneFlags },
    session: undefined,
    env: params.sessionStore.host.env,
    androidAvdSelection: 'include-stopped',
    platformServices: params.platformServices,
  });
  const facts = await requireRuntimeFacts(params.inspectFacts)(device);
  const fact = facts.operations.pairWearable;
  if (!fact.available) {
    return errorResponse(
      'UNSUPPORTED_OPERATION',
      'wearable pairing is supported only for iPhone/iPad Simulators and Android phone targets.',
      undefined,
      fact.hint ? { hint: fact.hint } : undefined,
    );
  }
  const runtime = await requireRuntimeBinding(params.bindDevice)(device, pairWearableUse);
  const result = await runtime.operations.pairWearable({
    ...(input.wearable ? { wearable: input.wearable } : {}),
    boot: input.boot,
    ...(input.phone.platform === 'android'
      ? {
          androidSerialAllowlist: resolveSortedAndroidSerialAllowlist(
            flags,
            params.sessionStore.host.env,
          ),
        }
      : {}),
  });
  return {
    ok: true,
    data: {
      pairId: result.pairId,
      phone: serializePairingDevice(result.phone),
      wearable: serializePairingDevice(result.wearable),
      status: result.status,
      ...(result.remainingHumanStep ? { remainingHumanStep: result.remainingHumanStep } : {}),
    },
  };
}

function readPairWearableInput(value: unknown): PairWearableRequestInput {
  const record = readRecord(value, 'pair-wearable requires an input object.');
  const phone = readRecord(
    record.phone,
    'pair-wearable requires phone.platform and phone.deviceId.',
  );
  const platform = phone.platform;
  const deviceId = typeof phone.deviceId === 'string' ? phone.deviceId.trim() : '';
  if ((platform !== 'ios' && platform !== 'android') || deviceId.length === 0) {
    throw new AppError(
      'INVALID_ARGS',
      'phone.platform must be ios or android and phone.deviceId must be non-empty.',
    );
  }
  if (typeof record.boot !== 'boolean') {
    throw new AppError('INVALID_ARGS', 'pair-wearable requires boolean boot.');
  }
  const wearable = readWearableSelector(record.wearable);
  return { phone: { platform, deviceId }, ...(wearable ? { wearable } : {}), boot: record.boot };
}

function readRecord(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('INVALID_ARGS', message);
  }
  return value as Record<string, unknown>;
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
  if (!(key in record)) return undefined;
  const value = record[key];
  if (typeof value !== 'string') {
    throw new AppError('INVALID_ARGS', `wearable.${key} must be a string when provided.`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readWearableSelector(value: unknown): WearableSelector | undefined {
  if (value === undefined) return undefined;
  const record = readRecord(value, 'wearable must be an object with deviceId or name.');
  const deviceId = readOptionalString(record, 'deviceId');
  const name = readOptionalString(record, 'name');
  if (deviceId) return { deviceId, ...(name ? { name } : {}) };
  if (name) return { name };
  throw new AppError('INVALID_ARGS', 'wearable must include a non-empty deviceId or name.');
}

function serializePairingDevice(device: DeviceInfo) {
  return {
    platform: publicPlatformString(device),
    ...(device.appleOs ? { appleOs: device.appleOs } : {}),
    id: device.id,
    name: device.name,
    kind: device.kind,
    target: device.target ?? 'mobile',
    ...(typeof device.booted === 'boolean' ? { booted: device.booted } : {}),
  };
}
