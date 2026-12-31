import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../../../shared/atomic-write.js';
import { withFileLock } from '../../../shared/file-lock.js';
import {
  parseSlackRuntimeConfig,
  slackRuntimeConfigPersistenceValue,
  type SlackRuntimeConfig,
} from '../contract/runtime-config.js';
import type { SlackCredentials } from '../protocol/types.js';
import { isValidSlackAppToken, isValidSlackBotToken } from './config.js';
import { withSlackCorePortAllocation } from './core-port-ranges.js';
import {
  canonicalSlackPath,
  ensureSlackPrivateDirectory,
  readSlackPrivateText,
  syncSlackDirectory,
} from './discovery.js';

export interface SlackConfigurationCommit {
  file: string;
  expectedRaw: string | undefined;
  value: unknown;
  credentials?: SlackCredentials;
  root?: string;
}

export class SlackConfigurationConflictError extends Error {
  readonly code = 'SLACK_CONFIG_CONFLICT';
  constructor() { super('slack_configuration_conflict'); }
}

export interface SlackConfigurationStoreDependencies {
  writeConfiguration?: (file: string, text: string) => void;
}

function writeConfiguration(file: string, text: string): void {
  atomicWriteFileSync(file, text, { mode: 0o600, durable: true, followTargetSymlink: false });
}

function writeSecretGeneration(file: string, credentials: SlackCredentials): void {
  const payload = `${JSON.stringify({ appToken: credentials.appToken, botToken: credentials.botToken })}\n`;
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, payload, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncSlackDirectory(dirname(file));
}

export function readSlackConfiguration(file: string, root?: string): { config: SlackRuntimeConfig; raw: string } {
  try {
    const raw = readSlackPrivateText(resolve(file), root);
    if (raw === undefined) throw new Error();
    return {
      config: withSlackCorePortAllocation(file, root, parseSlackRuntimeConfig(JSON.parse(raw))),
      raw,
    };
  } catch {
    throw new Error('slack_configuration_unavailable');
  }
}

export function createSlackConfigurationStore(dependencies: SlackConfigurationStoreDependencies = {}) {
  return {
    readSlackConfiguration,
    async commitSlackConfiguration(input: SlackConfigurationCommit): Promise<SlackRuntimeConfig> {
      try {
        const file = canonicalSlackPath(input.file);
        const { expectedRaw, credentials } = input;
        if (expectedRaw !== undefined && typeof expectedRaw !== 'string') throw new Error();
        let candidate = slackRuntimeConfigPersistenceValue(input.value);
        let secretFile: string | undefined;
        if (credentials !== undefined) {
          if (
            !credentials
            || !isValidSlackAppToken(credentials.appToken)
            || !isValidSlackBotToken(credentials.botToken)
          ) {
            throw new Error();
          }
          if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw new Error();
          secretFile = join(dirname(file), 'secrets', `${randomUUID()}.secret`);
          const { appTokenEnv: _appEnv, botTokenEnv: _botEnv, secretFile: _file, ...rest } = candidate as Record<string, unknown>;
          candidate = { ...rest, secretFile };
        }
        const config = parseSlackRuntimeConfig(candidate);
        const text = `${JSON.stringify(config, null, 2)}\n`;
        if (Buffer.byteLength(text) > 1024 * 1024) throw new Error();
        ensureSlackPrivateDirectory(dirname(resolve(input.file)), input.root);
        return await withFileLock(file, async () => {
          if (readSlackPrivateText(file, input.root) !== expectedRaw) {
            throw new SlackConfigurationConflictError();
          }
          const allocated = withSlackCorePortAllocation(file, input.root, config);
          if (secretFile !== undefined) {
            ensureSlackPrivateDirectory(dirname(secretFile), input.root);
            writeSecretGeneration(secretFile, credentials!);
          }
          if (readSlackPrivateText(file, input.root) !== expectedRaw) {
            throw new SlackConfigurationConflictError();
          }
          (dependencies.writeConfiguration ?? writeConfiguration)(file, text);
          return allocated;
        });
      } catch (error) {
        if (error instanceof SlackConfigurationConflictError) throw error;
        throw new Error('slack_configuration_write_failed');
      }
    },
  };
}

export const commitSlackConfiguration = createSlackConfigurationStore().commitSlackConfiguration;
