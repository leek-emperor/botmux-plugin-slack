import { realpathSync } from 'node:fs';
import { NativeGatewayCoreClient } from '@botmux-ai/native-gateway-sdk';
import type { SlackManagedCoreSettings } from '../contract/runtime-config.js';
import type { SlackManagedCoreHandle } from './managed-core.js';

export interface SlackCoreProof {
  bootId: string;
  binding: string;
  client: NativeGatewayCoreClient;
}

export async function proveSlackCore(
  settings: SlackManagedCoreSettings,
  handle: SlackManagedCoreHandle,
  options: { client?: NativeGatewayCoreClient; signal?: AbortSignal } = {},
): Promise<SlackCoreProof> {
  const client = options.client ?? new NativeGatewayCoreClient({
    url: handle.url ?? `http://127.0.0.1:${settings.port}`,
    credential: handle.credential,
    expectedPid: handle.pid,
    expectedBotId: settings.botId,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const identity = await client.prove();
  return {
    bootId: identity.bootInstanceId,
    binding: JSON.stringify([settings.botId, realpathSync(settings.stateDir)]),
    client,
  };
}
