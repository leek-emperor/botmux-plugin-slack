import { createHash } from 'node:crypto';
import { opendirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { slackIdSchema, type SlackConfig } from '../config/config.js';
import { commitSlackConfiguration, readSlackConfiguration } from '../config/store.js';
import { slackConnectionConfig } from '../contract/runtime-config.js';
import {
  slackManagementIntentSchema,
  slackWorkspaceSchema,
  type SlackManagementIntent,
  type SlackWorkspace,
} from '../contract/state.js';
import { extractSlackUserId } from '../protocol/messages.js';

export interface SlackManagementOptions {
  configFile: string;
  workingRoot: string;
  storageRoot?: string;
}

export interface SlackManagementDependencies {
  readConfiguration?: typeof readSlackConfiguration;
  commitConfiguration?: typeof commitSlackConfiguration;
}

export class SlackManagementRefusedError extends Error {
  constructor() { super('slack_management_refused'); }
}

function refuse(): never {
  throw new SlackManagementRefusedError();
}

const coreHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const contained = (root: string, path: string) => {
  const name = relative(root, path);
  return !isAbsolute(name) && name !== '..' && !name.startsWith(`..${sep}`);
};

export function slackManagementCommand(head: string): 'grant' | 'revoke' | 'repo' | undefined {
  return head === '/grant' ? 'grant' : head === '/revoke' ? 'revoke' : head === '/repo' ? 'repo' : undefined;
}

export class SlackManagement {
  private readonly file: string;
  private readonly root: string;
  private readonly read: typeof readSlackConfiguration;
  private readonly commit: typeof commitSlackConfiguration;

  constructor(
    private readonly options: SlackManagementOptions,
    private readonly identity: SlackConfig,
    dependencies: SlackManagementDependencies = {},
  ) {
    if (!isAbsolute(options.configFile) || !isAbsolute(options.workingRoot)) refuse();
    this.file = resolve(options.configFile);
    this.read = dependencies.readConfiguration ?? readSlackConfiguration;
    this.commit = dependencies.commitConfiguration ?? commitSlackConfiguration;
    this.root = realpathSync(options.workingRoot);
    if (!statSync(this.root).isDirectory()) refuse();
    this.snapshot();
  }

  snapshot(): ReturnType<typeof readSlackConfiguration> {
    const snapshot = this.read(this.file, this.options.storageRoot);
    const config = snapshot.config;
    if (
      config.teamId !== this.identity.teamId
      || config.botUserId !== this.identity.botUserId
      || resolve(config.managedCore.workingDirectory) !== resolve(this.options.workingRoot)
    ) {
      refuse();
    }
    return snapshot;
  }

  policy(): SlackConfig {
    return slackConnectionConfig(this.snapshot().config);
  }

  freeze(selected?: SlackWorkspace): SlackWorkspace {
    const current: SlackWorkspace = {
      configFile: this.file,
      coreHash: coreHash(this.snapshot().config.managedCore),
      root: this.root,
      relative: selected?.relative ?? '.',
    };
    if (
      selected
      && (selected.configFile !== current.configFile
        || selected.coreHash !== current.coreHash
        || selected.root !== current.root)
    ) {
      refuse();
    }
    return slackWorkspaceSchema.parse(current);
  }

  directory(workspace: SlackWorkspace): string {
    const parsed = slackWorkspaceSchema.parse(workspace);
    const path = resolve(parsed.root, parsed.relative);
    if (!contained(parsed.root, path)) refuse();
    return path;
  }

  validateWorkspace(workspace: SlackWorkspace): void {
    const current = this.freeze(workspace);
    const path = this.directory(current);
    if (
      realpathSync(this.options.workingRoot) !== current.root
      || realpathSync(path) !== path
      || !statSync(path).isDirectory()
    ) {
      refuse();
    }
  }

  admit(
    command: 'grant' | 'revoke' | 'repo',
    argument: string,
    userId: string,
    shared: boolean,
    busy: boolean,
    selected?: SlackWorkspace,
  ): SlackManagementIntent {
    const snapshot = this.snapshot();
    if (
      !snapshot.config.allowedUsers.includes(userId)
      || ((command !== 'repo' || shared) && !snapshot.config.admins.includes(userId))
    ) {
      refuse();
    }
    if (command === 'repo') {
      if (busy) refuse();
      return slackManagementIntentSchema.parse({
        command,
        ...(argument ? { path: argument } : {}),
        configFile: this.file,
        expectedRaw: snapshot.raw,
        workspace: this.freeze(selected),
      });
    }
    const targetUserId = extractSlackUserId(argument);
    if (
      !targetUserId
      || !slackIdSchema.safeParse(targetUserId).success
      || (command === 'revoke' && snapshot.config.admins.includes(targetUserId))
    ) {
      refuse();
    }
    return { command, userId: targetUserId, configFile: this.file, expectedRaw: snapshot.raw };
  }

  check(
    intent: SlackManagementIntent,
    actor: string,
    shared: boolean,
  ): ReturnType<typeof readSlackConfiguration> {
    const snapshot = this.snapshot();
    if (
      intent.configFile !== this.file
      || snapshot.raw !== intent.expectedRaw
      || !snapshot.config.allowedUsers.includes(actor)
      || ((intent.command !== 'repo' || shared) && !snapshot.config.admins.includes(actor))
      || (intent.command === 'revoke' && snapshot.config.admins.includes(intent.userId))
    ) {
      refuse();
    }
    return snapshot;
  }

  async applyAcl(intent: SlackManagementIntent, actor: string): Promise<void> {
    if (intent.command === 'repo') refuse();
    const { config } = this.check(intent, actor, false);
    const allowed = new Set(config.allowedUsers);
    if (intent.command === 'grant') allowed.add(intent.userId);
    else allowed.delete(intent.userId);
    await this.commit({
      file: this.file,
      root: this.options.storageRoot,
      expectedRaw: intent.expectedRaw,
      value: { ...config, allowedUsers: [...allowed] },
    });
  }

  repo(
    intent: SlackManagementIntent,
    actor: string,
    shared: boolean,
  ): { text: string; selected?: SlackWorkspace } {
    if (intent.command !== 'repo') refuse();
    this.check(intent, actor, shared);
    this.validateWorkspace(intent.workspace);
    if (intent.path !== undefined) {
      const requested = resolve(this.root, intent.path);
      if (!contained(this.root, requested)) refuse();
      const path = realpathSync(requested);
      if (!contained(this.root, path) || !statSync(path).isDirectory()) refuse();
      const selected = { ...intent.workspace, relative: relative(this.root, path) || '.' };
      this.validateWorkspace(selected);
      return { text: `工作目录已切换：${selected.relative}。下一条消息将开始新会话。`, selected };
    }
    const names = new Set(['.']);
    const directory = opendirSync(this.root);
    try {
      for (let visited = 0; visited < 1000 && names.size <= 100; visited++) {
        const entry = directory.readSync();
        if (!entry) break;
        try {
          if (/[\u0000-\u001f\u007f]/.test(entry.name)) continue;
          const path = realpathSync(resolve(this.root, entry.name));
          if (contained(this.root, path) && statSync(path).isDirectory()) {
            names.add(slackWorkspaceSchema.parse({ ...intent.workspace, relative: relative(this.root, path) || '.' }).relative);
          }
        } catch { /* inaccessible or escaped entries are not selectable */ }
      }
    } finally {
      directory.closeSync();
    }
    return { text: `当前目录：${intent.workspace.relative}\n可选目录（最多 100 项）：\n${[...names].slice(0, 100).sort().join('\n')}` };
  }
}
