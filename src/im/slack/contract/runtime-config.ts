import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { parseSlackConfig, type SlackConfig } from '../config/config.js';

export const managedCoreSchema = z.object({
  botId: z.string().regex(/^local_[a-zA-Z0-9._-]+$/),
  cli: z.string().regex(/^[a-z][a-z0-9-]*$/),
  backend: z.enum(['hc', 'pty', 'tmux']),
  workingDirectory: z.string().refine(isAbsolute),
  stateDir: z.string().refine(isAbsolute),
  port: z.number().int().min(1024).max(65535),
  model: z.string().min(1).max(2048).optional(),
}).strict();

export type SlackManagedCoreSettings = z.infer<typeof managedCoreSchema>;
export type SlackRuntimeManagedCoreSettings = SlackManagedCoreSettings & {
  /** Derived from the registered topology; never accepted by the disk schema. */
  webProxyBasePort?: number;
};
export type SlackNativeCoreSettings = SlackManagedCoreSettings & {
  webProxyBasePort: number;
};
export interface SlackRuntimeConfig extends SlackConfig {
  displayName?: string;
  managedCore: SlackRuntimeManagedCoreSettings;
}

export function parseSlackRuntimeConfig(input: unknown): SlackRuntimeConfig {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
    const { managedCore, displayName, ...connection } = input as Record<string, unknown>;
    if (displayName !== undefined && (typeof displayName !== 'string' || !displayName.trim() || displayName.length > 256)) {
      throw new Error();
    }
    const settings = managedCoreSchema.parse(managedCore);
    return {
      ...parseSlackConfig(connection),
      ...(displayName === undefined ? {} : { displayName: displayName as string }),
      managedCore: {
        ...settings,
        workingDirectory: resolve(settings.workingDirectory),
        stateDir: resolve(settings.stateDir),
      },
    };
  } catch {
    throw new Error('slack_invalid_runtime_configuration');
  }
}

export function slackConnectionConfig(config: SlackRuntimeConfig): SlackConfig {
  const { managedCore: _core, displayName: _name, ...connection } = config;
  return parseSlackConfig(connection);
}

export function slackRestartSettingsFingerprint(config: SlackRuntimeConfig): string {
  const core = config.managedCore;
  return createHash('sha256').update(JSON.stringify({
    teamId: config.teamId,
    botUserId: config.botUserId,
    appId: config.appId,
    botId: config.botId,
    secretFile: config.secretFile,
    appTokenEnv: config.appTokenEnv,
    botTokenEnv: config.botTokenEnv,
    managedCore: {
      botId: core.botId,
      cli: core.cli,
      backend: core.backend,
      workingDirectory: resolve(core.workingDirectory),
      stateDir: resolve(core.stateDir),
      port: core.port,
      model: core.model,
      webProxyBasePort: core.webProxyBasePort,
    },
  })).digest('hex');
}

export function slackRuntimeConfigPersistenceValue(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  const core = record.managedCore;
  if (!core || typeof core !== 'object' || Array.isArray(core) || !Object.hasOwn(core, 'webProxyBasePort')) {
    return input;
  }
  const persistedCore = { ...(core as Record<string, unknown>) };
  delete persistedCore.webProxyBasePort;
  return { ...record, managedCore: persistedCore };
}
