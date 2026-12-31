import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { isSlackId } from '../protocol/messages.js';
import type { SlackCredentials } from '../protocol/types.js';

export const slackIdSchema = z.string().refine(isSlackId);
export const slackGroupSessionModeSchema = z.enum(['per_thread', 'per_user', 'shared']);

export function slackConnectionKey(teamId: string, botUserId: string): string {
  if (!isSlackId(teamId) || !isSlackId(botUserId)) throw new Error('slack_invalid_identity');
  return `${teamId}:${botUserId}`;
}

export const slackConfigSchema = z.object({
  version: z.literal(1),
  teamId: slackIdSchema,
  botUserId: slackIdSchema,
  appId: slackIdSchema.optional(),
  botId: slackIdSchema.optional(),
  allowedUsers: z.array(slackIdSchema),
  admins: z.array(slackIdSchema),
  groupSessionMode: slackGroupSessionModeSchema.default('per_thread'),
  hideLocalAddresses: z.boolean().optional(),
  secretFile: z.string().refine(isAbsolute).optional(),
  appTokenEnv: z.string().regex(/^SLACK_[A-Z0-9_]+$/).optional(),
  botTokenEnv: z.string().regex(/^SLACK_[A-Z0-9_]+$/).optional(),
}).strict().superRefine((config, context) => {
  const hasFile = Boolean(config.secretFile);
  const hasAnyEnv = Boolean(config.appTokenEnv) || Boolean(config.botTokenEnv);
  const hasBothEnv = Boolean(config.appTokenEnv) && Boolean(config.botTokenEnv);
  if (hasFile === hasAnyEnv || (!hasFile && !hasBothEnv)) {
    context.addIssue({ code: 'custom', message: 'exactly one credential reference mode is required' });
  }
  if (config.appTokenEnv && config.botTokenEnv && config.appTokenEnv === config.botTokenEnv) {
    context.addIssue({ code: 'custom', message: 'appTokenEnv and botTokenEnv must be distinct' });
  }
  if (config.admins.some(user => !config.allowedUsers.includes(user))) {
    context.addIssue({ code: 'custom', message: 'administrators must be allowed' });
  }
});

export type SlackConfig = z.infer<typeof slackConfigSchema>;

export function parseSlackConfig(value: unknown): SlackConfig {
  const result = slackConfigSchema.safeParse(value);
  if (!result.success) throw new Error('slack_invalid_configuration');
  return result.data;
}

export function isValidSlackAppToken(token: unknown): token is string {
  return typeof token === 'string'
    && token.startsWith('xapp-')
    && token.length >= 10
    && Buffer.byteLength(token, 'utf8') <= 4096
    && !/[\s\u0000-\u001f\u007f]/u.test(token);
}

export function isValidSlackBotToken(token: unknown): token is string {
  return typeof token === 'string'
    && token.startsWith('xoxb-')
    && token.length >= 10
    && Buffer.byteLength(token, 'utf8') <= 4096
    && !/[\s\u0000-\u001f\u007f]/u.test(token);
}

/**
 * Read only the open descriptor (`O_NOFOLLOW`, `0600`, current uid) or the
 * named environment variables; never store plaintext tokens in `config.json`.
 */
export function readSlackCredentials(
  config: Pick<SlackConfig, 'secretFile' | 'appTokenEnv' | 'botTokenEnv'>,
  env: NodeJS.ProcessEnv = process.env,
): SlackCredentials {
  try {
    let appToken: unknown;
    let botToken: unknown;
    if (config.appTokenEnv && config.botTokenEnv && !config.secretFile) {
      appToken = env[config.appTokenEnv];
      botToken = env[config.botTokenEnv];
    } else if (config.secretFile && !config.appTokenEnv && !config.botTokenEnv) {
      const fd = openSync(config.secretFile, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = fstatSync(fd);
        if (
          !stat.isFile()
          || stat.size > 16_384
          || (stat.mode & 0o777) !== 0o600
          || (process.getuid && stat.uid !== process.getuid())
        ) {
          throw new Error();
        }
        const buffer = Buffer.alloc(16_385);
        const length = readSync(fd, buffer, 0, buffer.length, 0);
        if (length > 16_384) throw new Error();
        const parsed: unknown = JSON.parse(buffer.subarray(0, length).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        appToken = (parsed as Record<string, unknown>).appToken;
        botToken = (parsed as Record<string, unknown>).botToken;
      } finally {
        closeSync(fd);
      }
    } else {
      throw new Error();
    }
    if (!isValidSlackAppToken(appToken) || !isValidSlackBotToken(botToken)) {
      throw new Error();
    }
    return { appToken, botToken };
  } catch {
    throw new Error('slack_credential_unavailable');
  }
}
