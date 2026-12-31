import { postSlackApi } from './http.js';
import {
  SlackDeliveryUncertainError,
  SlackRequestRejectedError,
  type SlackReplyTarget,
} from './types.js';

/** Do not disclose local execution/terminal URLs through a remote IM. */
export function sanitizeSlackText(text: string): string {
  return text.replace(/https?:\/\/[^\s<>"'`|]+/gi, raw => {
    try {
      const host = new URL(raw).hostname.toLowerCase();
      if (
        host === 'localhost'
        || host.endsWith('.localhost')
        || host.startsWith('127.')
        || host === '[::1]'
        || host === '0.0.0.0'
        || host.startsWith('[::ffff:7f')
      ) {
        return '[本机链接已隐藏]';
      }
    } catch { /* malformed non-URL text */ }
    return raw;
  });
}

/** Code-point iteration: no split surrogate pair and no UTF-8 overrun. */
export function slackTextParts(
  text: string,
  budget = 3000,
  { sanitize = sanitizeSlackText }: { sanitize?: (text: string) => string } = {},
): string[] {
  if (!Number.isInteger(budget) || budget < 4) throw new Error('invalid_text_budget');
  const content = sanitize(text).trimEnd();
  if (!content.trim()) return [];
  const result: string[] = [];
  let part = '';
  let bytes = 0;
  for (const point of content) {
    const size = Buffer.byteLength(point, 'utf8');
    if (bytes + size > budget) {
      result.push(part);
      part = '';
      bytes = 0;
    }
    part += point;
    bytes += size;
  }
  if (part) result.push(part);
  return result.filter(chunk => chunk.trim().length > 0);
}

export interface SlackOutboundOptions {
  botToken: () => string;
  request?: typeof fetch;
  signal?: AbortSignal;
  sanitize?: (text: string) => string;
}

/**
 * Send one journaled part via Slack `chat.postMessage`.
 * Requires a server-issued message `ts` receipt before confirming delivery;
 * never automatically resends after an ambiguous network/5xx response.
 */
export class SlackOutbound {
  private readonly request: typeof fetch;

  constructor(private readonly options: SlackOutboundOptions) {
    this.request = options.request ?? fetch;
  }

  async reply(target: SlackReplyTarget, raw: string): Promise<void> {
    const text = (this.options.sanitize ?? sanitizeSlackText)(raw);
    if (!text || Buffer.byteLength(text, 'utf8') > 3500) {
      throw new SlackRequestRejectedError(400, 'chat_post_message', 'invalid_text_length');
    }
    let token: string;
    try {
      token = this.options.botToken();
      if (!token) throw new Error();
    } catch {
      throw new SlackRequestRejectedError(401, 'chat_post_message', 'missing_bot_token');
    }

    const response = await postSlackApi(
      this.request,
      'chat.postMessage',
      {
        channel: target.channelId,
        text,
        ...(target.replyThreadTs ? { thread_ts: target.replyThreadTs } : {}),
        mrkdwn: true,
        unfurl_links: false,
        unfurl_media: false,
      },
      token,
      this.options.signal,
      'chat_post_message',
    );

    if (typeof response.ts !== 'string' || !response.ts.trim()) {
      throw new SlackDeliveryUncertainError();
    }
  }
}
