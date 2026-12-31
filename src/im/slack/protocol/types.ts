/** Native Slack identities. Never substitute a Lark or other IM identity. */
export interface SlackReplyTarget {
  chatType: 'direct' | 'channel';
  teamId: string;
  channelId: string;
  senderUserId: string;
  botUserId: string;
  replyThreadTs?: string;
}

export interface SlackInboundMessage {
  messageTs: string;
  channelId: string;
  userId: string;
  text: string;
  msgType: 'text' | 'unsupported';
  threadTs?: string;
  target: SlackReplyTarget;
}

export interface SlackIdentity {
  teamId: string;
  botUserId: string;
  appId?: string;
  botId?: string;
}

export interface SlackCredentials {
  appToken: string;
  botToken: string;
}

/** Messages intentionally omit URLs, response bodies, tokens and raw causes. */
export class SlackHaltedError extends Error {
  constructor() { super('slack_state_unavailable'); }
}
export class SlackDeliveryUncertainError extends Error {
  constructor() { super('slack_delivery_unconfirmed'); }
}
export type SlackChannel = 'socket_open' | 'auth_test' | 'chat_post_message';
export type SlackFailureReason = 'missing_scope_or_channel_access' | 'auth_rejected' | 'delivery_rejected';

const ACCESS_ERROR_CODES = new Set([
  'missing_scope', 'not_in_channel', 'channel_not_found', 'is_archived',
  'restricted_action', 'cannot_reply_to_message',
]);

export class SlackRequestRejectedError extends Error {
  readonly reasonCode: SlackFailureReason;
  constructor(
    readonly status: number,
    readonly channel?: SlackChannel,
    readonly platformCode?: string,
  ) {
    super('slack_request_rejected');
    this.reasonCode = status === 401
      ? 'auth_rejected'
      : (platformCode && ACCESS_ERROR_CODES.has(platformCode)) || status === 403
        ? 'missing_scope_or_channel_access'
        : 'delivery_rejected';
  }
}

/** Rate-limited or preparatory rejection before any message was posted. */
export class SlackRetryableError extends Error {
  constructor() { super('slack_retryable'); }
}
