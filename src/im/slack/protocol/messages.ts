import type { SlackIdentity, SlackInboundMessage } from './types.js';

const validId = (value: unknown): value is string =>
  typeof value === 'string'
  && value.length > 0
  && value.length <= 256
  && value !== '*'
  && !/[\s\u0000-\u001f\u007f]/u.test(value);

export const isSlackId = validId;

export function isSlackTs(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && /^\d+\.\d+$/.test(value);
}

/** Parse either a raw Slack user ID (`U0123ABC`) or a mention (`<@U0123ABC|name>`). */
export function extractSlackUserId(raw: string): string | undefined {
  const trimmed = raw.trim();
  const mention = /^<@([A-Za-z0-9]+)(?:\|[^>]*)?>$/.exec(trimmed);
  const candidate = mention ? mention[1]! : trimmed;
  return validId(candidate) ? candidate : undefined;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hasSlackBotMention(text: string, botUserId: string): boolean {
  const pattern = new RegExp(`<@${escapeRegExp(botUserId)}(?:\\|[^>]*)?>`);
  return pattern.test(text);
}

export function stripLeadingBotMentions(text: string, botUserId: string): string {
  const pattern = new RegExp(`^(?:\\s*<@${escapeRegExp(botUserId)}(?:\\|[^>]*)?>[\\s:\\uff1a,，]*)+`, 'u');
  const stripped = text.replace(pattern, '');
  return stripped.trim() ? stripped : text.trim();
}

/** Decode Slack's three basic entity escapes in user text (`&amp;`, `&lt;`, `&gt;`)
 * while preserving user/channel mentions for downstream context. */
export function unescapeSlackText(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/**
 * Verify that an outer Socket Mode `events_api` envelope belongs to the expected
 * workspace AND Slack App installation (`api_app_id` and `authorizations`),
 * preventing cross-app token confusion within the same workspace.
 */
export function doesSlackEnvelopeMatchIdentity(
  envelope: Record<string, unknown>,
  identity: SlackIdentity,
): boolean {
  const outerTeamId = envelope.team_id;
  if (outerTeamId !== undefined && outerTeamId !== identity.teamId) return false;

  const outerAppId = envelope.api_app_id;
  if (outerAppId !== undefined && !validId(outerAppId)) return false;
  if (identity.appId !== undefined && outerAppId !== identity.appId) return false;

  const authorizations = envelope.authorizations;
  if (authorizations !== undefined) {
    if (!Array.isArray(authorizations)) return false;
    const entriesWithUser = authorizations.filter(
      (entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) && (entry as Record<string, unknown>).user_id !== undefined),
    );
    if (entriesWithUser.length > 0) {
      const matchesBot = entriesWithUser.some(
        entry =>
          entry.user_id === identity.botUserId
          && (entry.team_id === undefined || entry.team_id === identity.teamId),
      );
      if (!matchesBot) return false;
    }
  }
  return true;
}

/**
 * Normalize an authenticated Socket Mode `events_api` payload.
 *
 * Returns undefined for self/bot messages, message edits/deletes, channel join/leave
 * notices, foreign-team or foreign-app payloads, and unmentioned channel messages.
 */
export function normalizeSlackEventPayload(
  payload: unknown,
  identity: SlackIdentity,
): SlackInboundMessage | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const envelope = payload as Record<string, unknown>;
  if (!doesSlackEnvelopeMatchIdentity(envelope, identity)) return undefined;

  const rawEvent = envelope.event;
  if (!rawEvent || typeof rawEvent !== 'object' || Array.isArray(rawEvent)) return undefined;
  const event = rawEvent as Record<string, unknown>;

  if (event.type !== 'message' && event.type !== 'app_mention') return undefined;
  if (event.hidden === true) return undefined;
  if (event.bot_id !== undefined && event.bot_id !== null && event.bot_id !== '') return undefined;
  if (event.team !== undefined && event.team !== identity.teamId) return undefined;

  const subtype = event.subtype;
  if (subtype !== undefined && subtype !== 'file_share') return undefined;

  const userId = event.user;
  const channelId = event.channel;
  const messageTs = event.ts;
  if (!validId(userId) || userId === identity.botUserId) return undefined;
  if (!validId(channelId) || !isSlackTs(messageTs)) return undefined;

  const rawThreadTs = event.thread_ts;
  if (rawThreadTs !== undefined && !isSlackTs(rawThreadTs)) return undefined;
  const threadTs = rawThreadTs;

  const channelType = typeof event.channel_type === 'string' ? event.channel_type : undefined;
  let chatType: 'direct' | 'channel' | undefined;
  if (channelType === 'im' || (channelType === undefined && event.type === 'message' && channelId.startsWith('D'))) {
    chatType = 'direct';
  } else if (
    (channelType !== undefined && ['channel', 'group', 'mpim'].includes(channelType))
    || event.type === 'app_mention'
    || (channelType === undefined && /^[CG]/.test(channelId))
  ) {
    chatType = 'channel';
  }
  if (!chatType) return undefined;

  const rawText = typeof event.text === 'string' ? event.text : '';
  if (Buffer.byteLength(rawText, 'utf8') > 64 * 1024) return undefined;

  if (chatType === 'channel' && !hasSlackBotMention(rawText, identity.botUserId)) {
    return undefined;
  }

  const cleaned = chatType === 'channel'
    ? stripLeadingBotMentions(rawText, identity.botUserId)
    : rawText;

  if (subtype === 'file_share' && !cleaned.trim()) {
    return {
      messageTs,
      channelId,
      userId,
      msgType: 'unsupported',
      text: '',
      ...(threadTs ? { threadTs } : {}),
      target: {
        chatType,
        teamId: identity.teamId,
        channelId,
        senderUserId: userId,
        botUserId: identity.botUserId,
        ...(chatType === 'channel'
          ? { replyThreadTs: threadTs ?? messageTs }
          : threadTs ? { replyThreadTs: threadTs } : {}),
      },
    };
  }

  const text = unescapeSlackText(cleaned);
  if (!text.trim()) return undefined;

  return {
    messageTs,
    channelId,
    userId,
    msgType: 'text',
    text,
    ...(threadTs ? { threadTs } : {}),
    target: {
      chatType,
      teamId: identity.teamId,
      channelId,
      senderUserId: userId,
      botUserId: identity.botUserId,
      ...(chatType === 'channel'
        ? { replyThreadTs: threadTs ?? messageTs }
        : threadTs ? { replyThreadTs: threadTs } : {}),
    },
  };
}

/** Strip leading Slack `<@U...>` or `@name` mentions only when the remainder is a gateway command. */
export function slackCommandText(
  message: SlackInboundMessage,
  handles: (head: string) => boolean,
): string {
  const original = message.text;
  const trimmed = original.trim();
  const candidate = trimmed
    .replace(/^(?:<@[A-Za-z0-9]+(?:\|[^>]*)?>[\s:\uff1a,，]*)+/u, '')
    .trimStart();
  const head = candidate.split(/\s/, 1)[0]!.toLowerCase();
  return /^\/[a-z][\w-]*$/i.test(head) && handles(head) ? candidate : original;
}
