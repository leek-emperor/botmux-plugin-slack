import { createHash } from 'node:crypto';
import { lstatSync, opendirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { ALL_CLI_IDS } from '../../shared/cli-ids.js';
import { slackIdSchema } from '../../im/slack/config/config.js';
import {
  canonicalSlackPath,
  slackConfigId,
  slackPrivateDirectoryExists,
  slackRoot,
} from '../../im/slack/config/discovery.js';
import {
  commitSlackConfiguration,
  readSlackConfiguration,
  SlackConfigurationConflictError,
} from '../../im/slack/config/store.js';
import {
  slackRestartSettingsFingerprint,
  type SlackRuntimeConfig,
} from '../../im/slack/contract/runtime-config.js';
import type { SlackConfigViewDto } from '../../im/slack/contract/dashboard-dto.js';

export const SLACK_AVAILABLE_CLIS = ALL_CLI_IDS;

export class SlackDashboardError extends Error {
  constructor(readonly status: number, code: string) {
    super(code);
  }
}

export const slackError = (status: number, code: string): never => {
  throw new SlackDashboardError(status, code);
};

export interface RegisteredSlackConnection {
  id: string;
  file: string;
  botRoot: string;
}

export interface SlackRegistry {
  root: string;
  entries: RegisteredSlackConnection[];
}

export function slackRegistry(root?: string): SlackRegistry {
  try {
    root = canonicalSlackPath(root ?? slackRoot());
    const entries: RegisteredSlackConnection[] = [];
    if (!slackPrivateDirectoryExists(root)) return { root, entries };
    const directory = join(root, 'connections');
    if (!slackPrivateDirectoryExists(directory, root)) return { root, entries };
    const dir = opendirSync(directory);
    try {
      let visited = 0;
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (++visited > 10_000) throw new Error();
        if (!/^[a-f0-9]{64}$/.test(entry.name)) continue;
        const botRoot = join(directory, entry.name);
        if (!entry.isDirectory() || !slackPrivateDirectoryExists(botRoot, root)) throw new Error();
        const file = join(botRoot, 'config.json');
        try {
          lstatSync(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        }
        entries.push({ id: slackConfigId(file), file, botRoot });
      }
    } finally {
      dir.closeSync();
    }
    const names = new Set<string>();
    for (const entry of entries) {
      const name = entry.id.slice(0, 12);
      if (names.has(name)) throw new Error();
      names.add(name);
    }
    entries.sort((a, b) => a.id.localeCompare(b.id));
    return { root, entries };
  } catch {
    return slackError(409, 'slack_registry_unavailable');
  }
}

export function slackConnectionCount(root?: string): number {
  try {
    const candidate = root ?? resolve(process.env.BOTMUX_SLACK_ROOT ?? join(process.env.HOME ?? homedir(), '.botmux', 'slack'));
    try {
      lstatSync(candidate);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : 1;
    }
    return slackRegistry(candidate).entries.length;
  } catch {
    return 1;
  }
}

export function registeredSlackConnection(
  id: string,
  root?: string,
): RegisteredSlackConnection & { root: string } {
  if (!/^[a-f0-9]{64}$/.test(id)) return slackError(404, 'slack_connection_not_found');
  const registry = slackRegistry(root);
  const entry = registry.entries.find(candidate => candidate.id === id);
  if (!entry) return slackError(404, 'slack_connection_not_found');
  return { ...entry, root: registry.root };
}

const revision = (raw: string) => createHash('sha256').update(raw).digest('hex');
const hint = (id: string) => `…${id.slice(-6)}`;

export interface SlackDashboardConfigOptions {
  root?: string;
  read?: typeof readSlackConfiguration;
  commit?: typeof commitSlackConfiguration;
}

export class SlackDashboardConfig {
  constructor(private readonly options: SlackDashboardConfigOptions = {}) {}

  private snapshot(id: string) {
    const entry = registeredSlackConnection(id, this.options.root);
    try {
      return { ...entry, ...(this.options.read ?? readSlackConfiguration)(entry.file, entry.root) };
    } catch {
      return slackError(409, 'slack_configuration_unavailable');
    }
  }

  private view(id: string, config: SlackRuntimeConfig, raw: string): SlackConfigViewDto {
    const envSource = Boolean(config.appTokenEnv && config.botTokenEnv);
    return {
      id,
      revision: revision(raw),
      displayName: config.displayName ?? 'Slack',
      cli: config.managedCore.cli,
      backend: config.managedCore.backend,
      model: config.managedCore.model ?? '',
      workingDirectory: config.managedCore.workingDirectory,
      groupSessionMode: config.groupSessionMode,
      hideLocalAddresses: config.hideLocalAddresses !== false,
      allowedUsers: [...config.allowedUsers],
      admins: [...config.admins],
      teamIdHint: hint(config.teamId),
      botUserIdHint: hint(config.botUserId),
      managedCorePort: config.managedCore.port,
      credentialSource: envSource ? 'env' : 'file',
      ...(config.appTokenEnv ? { appTokenEnvName: config.appTokenEnv } : {}),
      ...(config.botTokenEnv ? { botTokenEnvName: config.botTokenEnv } : {}),
      availableClis: [...SLACK_AVAILABLE_CLIS],
      availableBackends: ['hc', 'pty', 'tmux'],
      requiresRestartFields: ['cli', 'backend', 'model', 'workingDirectory'],
    };
  }

  get(id: string): SlackConfigViewDto {
    const snapshot = this.snapshot(id);
    return this.view(id, snapshot.config, snapshot.raw);
  }

  async patch(id: string, input: unknown): Promise<SlackConfigViewDto & { restartFieldsChanged: boolean }> {
    const allowed = new Set([
      'revision', 'displayName', 'cli', 'backend', 'model',
      'workingDirectory', 'groupSessionMode', 'allowedUsers', 'hideLocalAddresses',
    ]);
    if (
      !input
      || typeof input !== 'object'
      || Array.isArray(input)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(input))
      || Object.keys(input).some(key => !allowed.has(key))
    ) {
      return slackError(400, 'slack_invalid_configuration');
    }
    const body = input as Record<string, unknown>;
    if (typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)) {
      return slackError(400, 'slack_invalid_configuration');
    }
    const before = this.snapshot(id);
    if (body.revision !== revision(before.raw)) return slackError(409, 'slack_configuration_changed');
    const next: SlackRuntimeConfig = { ...before.config, managedCore: { ...before.config.managedCore } };
    const text = (key: string, max: number): string => {
      const value = body[key];
      if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
        return slackError(400, 'slack_invalid_configuration');
      }
      return value.trim();
    };
    if (Object.hasOwn(body, 'displayName')) {
      const name = text('displayName', 256);
      if (!name) return slackError(400, 'slack_invalid_configuration');
      next.displayName = name;
    }
    if (Object.hasOwn(body, 'cli')) {
      const cli = text('cli', 64);
      if (!(SLACK_AVAILABLE_CLIS as readonly string[]).includes(cli)) {
        return slackError(400, 'slack_invalid_configuration');
      }
      next.managedCore.cli = cli;
    }
    if (Object.hasOwn(body, 'backend')) {
      if (body.backend !== 'hc' && body.backend !== 'pty' && body.backend !== 'tmux') {
        return slackError(400, 'slack_invalid_configuration');
      }
      next.managedCore.backend = body.backend;
    }
    if (Object.hasOwn(body, 'model')) {
      const model = text('model', 2048);
      if (model) next.managedCore.model = model;
      else delete next.managedCore.model;
    }
    if (Object.hasOwn(body, 'workingDirectory')) {
      try {
        if (
          typeof body.workingDirectory !== 'string'
          || !isAbsolute(body.workingDirectory)
          || body.workingDirectory.length > 8192
          || body.workingDirectory.includes('\0')
        ) {
          throw new Error();
        }
        const directory = realpathSync(resolve(body.workingDirectory));
        if (!statSync(directory).isDirectory()) throw new Error();
        next.managedCore.workingDirectory = directory;
      } catch {
        return slackError(400, 'slack_working_directory_unavailable');
      }
    }
    if (Object.hasOwn(body, 'groupSessionMode')) {
      if (
        body.groupSessionMode !== 'per_thread'
        && body.groupSessionMode !== 'per_user'
        && body.groupSessionMode !== 'shared'
      ) {
        return slackError(400, 'slack_invalid_configuration');
      }
      next.groupSessionMode = body.groupSessionMode;
    }
    if (Object.hasOwn(body, 'hideLocalAddresses')) {
      if (typeof body.hideLocalAddresses !== 'boolean') {
        return slackError(400, 'slack_invalid_configuration');
      }
      next.hideLocalAddresses = body.hideLocalAddresses;
    }
    if (Object.hasOwn(body, 'allowedUsers')) {
      if (
        !Array.isArray(body.allowedUsers)
        || body.allowedUsers.length > 500
        || body.allowedUsers.some(userId => typeof userId !== 'string' || /\s/u.test(userId) || !slackIdSchema.safeParse(userId).success)
      ) {
        return slackError(400, 'slack_invalid_configuration');
      }
      next.allowedUsers = [...new Set(body.allowedUsers as string[])];
      if (next.admins.some(admin => !next.allowedUsers.includes(admin))) {
        return slackError(400, 'slack_admins_required');
      }
    }
    const restartFieldsChanged = slackRestartSettingsFingerprint(before.config) !== slackRestartSettingsFingerprint(next);
    try {
      await (this.options.commit ?? commitSlackConfiguration)({
        file: before.file,
        root: before.root,
        expectedRaw: before.raw,
        value: next,
      });
    } catch (error) {
      if (error instanceof SlackConfigurationConflictError) {
        return slackError(409, 'slack_configuration_changed');
      }
      return slackError(409, 'slack_configuration_write_unconfirmed');
    }
    return { ...this.get(id), restartFieldsChanged };
  }
}
