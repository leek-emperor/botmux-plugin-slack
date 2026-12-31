import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import {
  extractSlackUserId,
  normalizeSlackEventPayload,
  slackCommandText,
  stripLeadingBotMentions,
} from '../src/im/slack/protocol/messages.js';
import { postSlackApi, verifySlackBotIdentity } from '../src/im/slack/protocol/http.js';
import { SlackOutbound, sanitizeSlackText, slackTextParts } from '../src/im/slack/protocol/outbound.js';
import { SlackStream, slackAck, slackSocketUrl } from '../src/im/slack/protocol/transport.js';
import { runSlackIdentityChallenge } from '../src/im/slack/protocol/identity-challenge.js';
import {
  SlackDeliveryUncertainError,
  SlackRequestRejectedError,
  SlackRetryableError,
} from '../src/im/slack/protocol/types.js';

const identity = { teamId: 'T0123TEAM', botUserId: 'U0123BOT', botId: 'B0123BOT' };

describe('Slack protocol normalization & mention parsing', () => {
  it('normalizes 1:1 DMs and threaded DMs without requiring @mention', () => {
    const dm = normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      event: {
        type: 'message',
        channel_type: 'im',
        channel: 'D0123DM',
        user: 'U0123ALICE',
        text: 'explain git bisect &lt;fast&gt; &amp; clean',
        ts: '1700000001.000100',
      },
    }, identity);
    expect(dm).toBeDefined();
    expect(dm?.text).toBe('explain git bisect <fast> & clean');
    expect(dm?.target.chatType).toBe('direct');
    expect(dm?.target.replyThreadTs).toBeUndefined();

    const threadedDm = normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      event: {
        type: 'message',
        channel_type: 'im',
        channel: 'D0123DM',
        user: 'U0123ALICE',
        text: 'follow up inside thread',
        ts: '1700000002.000200',
        thread_ts: '1700000001.000100',
      },
    }, identity);
    expect(threadedDm?.target.replyThreadTs).toBe('1700000001.000100');
  });

  it('requires bot mention in channels and anchors replyThreadTs to thread root or message ts', () => {
    const unmentioned = normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      event: {
        type: 'message',
        channel_type: 'channel',
        channel: 'C0123ENG',
        user: 'U0123ALICE',
        text: 'casual team chatter',
        ts: '1700000010.000100',
      },
    }, identity);
    expect(unmentioned).toBeUndefined();

    const topMention = normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      event: {
        type: 'app_mention',
        channel: 'C0123ENG',
        user: 'U0123ALICE',
        text: '<@U0123BOT|botmux>: fix flaky test',
        ts: '1700000011.000100',
      },
    }, identity);
    expect(topMention?.text).toBe('fix flaky test');
    expect(topMention?.target.chatType).toBe('channel');
    expect(topMention?.target.replyThreadTs).toBe('1700000011.000100');

    const threadReply = normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      event: {
        type: 'app_mention',
        channel: 'C0123ENG',
        user: 'U0123ALICE',
        text: '<@U0123BOT> also update changelog',
        ts: '1700000015.000200',
        thread_ts: '1700000011.000100',
      },
    }, identity);
    expect(threadReply?.target.replyThreadTs).toBe('1700000011.000100');
  });

  it('ignores bot messages, self messages, edits/deletes, and foreign teams, while surfacing empty file_share as unsupported', () => {
    expect(normalizeSlackEventPayload({
      team_id: 'T_OTHER',
      event: { type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', text: 'hi', ts: '1700000001.000100' },
    }, identity)).toBeUndefined();

    expect(normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      event: { type: 'message', channel_type: 'im', channel: 'D1', user: 'U1', bot_id: 'B999', text: 'bot', ts: '1700000001.000100' },
    }, identity)).toBeUndefined();

    expect(normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      event: { type: 'message', subtype: 'message_changed', channel_type: 'im', channel: 'D1', user: 'U1', text: 'edit', ts: '1700000001.000100' },
    }, identity)).toBeUndefined();

    const fileOnly = normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      event: { type: 'message', subtype: 'file_share', channel_type: 'im', channel: 'D1', user: 'U1', text: '', ts: '1700000001.000100' },
    }, identity);
    expect(fileOnly?.msgType).toBe('unsupported');

    const appScopedIdentity = { ...identity, appId: 'A0123APPB' };
    expect(normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      api_app_id: 'A0123APPA',
      event: { type: 'message', channel_type: 'im', channel: 'D_APPA', user: 'U1', text: 'wrong app dm', ts: '1700000003.000100' },
    }, appScopedIdentity)).toBeUndefined();
    expect(normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      event: { type: 'message', channel_type: 'im', channel: 'D_APPA', user: 'U1', text: 'missing api_app_id', ts: '1700000004.000100' },
    }, appScopedIdentity)).toBeUndefined();
    expect(normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      api_app_id: 'A0123APPB',
      event: { type: 'message', channel_type: 'im', channel: 'D_APPB', user: 'U1', text: 'same app dm', ts: '1700000005.000100' },
    }, appScopedIdentity)?.text).toBe('same app dm');
    expect(normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      authorizations: [{ team_id: 'T0123TEAM', user_id: 'U_OTHER_BOT', is_bot: true }],
      event: { type: 'message', channel_type: 'im', channel: 'D_APPA', user: 'U1', text: 'wrong authorization bot', ts: '1700000006.000100' },
    }, identity)).toBeUndefined();
  });

  it('parses Slack user mentions and command prefixes cleanly', () => {
    expect(extractSlackUserId('U0123ABC')).toBe('U0123ABC');
    expect(extractSlackUserId('<@U0123ABC>')).toBe('U0123ABC');
    expect(extractSlackUserId('<@U0123ABC|alice.dev>')).toBe('U0123ABC');
    expect(extractSlackUserId('*')).toBeUndefined();
    expect(stripLeadingBotMentions('<@U0123BOT>  hello', 'U0123BOT')).toBe('hello');

    const msg = normalizeSlackEventPayload({
      team_id: 'T0123TEAM',
      event: {
        type: 'app_mention',
        channel: 'C1',
        user: 'U1',
        text: '<@U0123BOT> /grant <@U0999BOB|bob>',
        ts: '1700000001.000100',
      },
    }, identity)!;
    expect(slackCommandText(msg, head => head === '/grant')).toBe('/grant <@U0999BOB|bob>');
  });
});

describe('Slack Web API HTTP classification & Outbound chunking', () => {
  it('classifies HTTP 429, auth errors, access errors, and ambiguous failures accurately', async () => {
    await expect(postSlackApi(
      (async () => new Response('{}', { status: 429 })) as unknown as typeof fetch,
      'chat.postMessage',
      {},
      'xoxb-test',
    )).rejects.toBeInstanceOf(SlackRetryableError);

    await expect(postSlackApi(
      (async () => Response.json({ ok: false, error: 'ratelimited' })) as unknown as typeof fetch,
      'chat.postMessage',
      {},
      'xoxb-test',
    )).rejects.toBeInstanceOf(SlackRetryableError);

    try {
      await postSlackApi(
        (async () => Response.json({ ok: false, error: 'not_in_channel' })) as unknown as typeof fetch,
        'chat.postMessage',
        {},
        'xoxb-test',
        undefined,
        'chat_post_message',
      );
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(SlackRequestRejectedError);
      expect((error as SlackRequestRejectedError).reasonCode).toBe('missing_scope_or_channel_access');
    }

    try {
      await postSlackApi(
        (async () => Response.json({ ok: false, error: 'token_revoked' })) as unknown as typeof fetch,
        'auth.test',
        undefined,
        'xoxb-test',
        undefined,
        'auth_test',
      );
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(SlackRequestRejectedError);
      expect((error as SlackRequestRejectedError).reasonCode).toBe('auth_rejected');
    }

    await expect(postSlackApi(
      (async () => Response.json({ ok: false, error: 'internal_error' })) as unknown as typeof fetch,
      'chat.postMessage',
      {},
      'xoxb-test',
    )).rejects.toBeInstanceOf(SlackDeliveryUncertainError);

    const authInfo = await verifySlackBotIdentity(
      (async () => Response.json({
        ok: true,
        team_id: 'T0123TEAM',
        user_id: 'U0123BOT',
        app_id: 'A0123APP',
        bot_id: 'B0123BOT',
        team: 'Acme Dev',
      })) as unknown as typeof fetch,
      'xoxb-valid',
    );
    expect(authInfo).toEqual({
      teamId: 'T0123TEAM',
      botUserId: 'U0123BOT',
      appId: 'A0123APP',
      botId: 'B0123BOT',
      teamName: 'Acme Dev',
    });

    await expect(verifySlackBotIdentity(
      (async () => Response.json({
        ok: true,
        team_id: 'T0123TEAM',
        user_id: 'U0123BOT',
        app_id: 'A0123APPA',
        api_app_id: 'A0123APPB',
      })) as unknown as typeof fetch,
      'xoxb-conflict',
    )).rejects.toBeInstanceOf(SlackRequestRejectedError);
  });

  it('redacts local URLs, splits UTF-8 safely, and requires server ts receipt on chat.postMessage', async () => {
    expect(sanitizeSlackText('Open http://127.0.0.1:3000/app and https://github.com/deepcoldy/botmux'))
      .toBe('Open [本机链接已隐藏] and https://github.com/deepcoldy/botmux');

    const emojiText = '😀'.repeat(10); // 40 UTF-8 bytes
    const parts = slackTextParts(emojiText, 12);
    expect(parts.length).toBe(4);
    expect(parts.join('')).toBe(emojiText);

    const sentPayloads: Record<string, unknown>[] = [];
    const outbound = new SlackOutbound({
      botToken: () => 'xoxb-valid-token',
      request: (async (_url: unknown, init?: RequestInit) => {
        sentPayloads.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true, ts: '1700000099.000100' });
      }) as unknown as typeof fetch,
    });
    await outbound.reply({
      chatType: 'channel',
      teamId: 'T0123TEAM',
      channelId: 'C0123ENG',
      senderUserId: 'U0123ALICE',
      botUserId: 'U0123BOT',
      replyThreadTs: '1700000011.000100',
    }, 'Done!');
    expect(sentPayloads[0]?.thread_ts).toBe('1700000011.000100');

    const missingTsOutbound = new SlackOutbound({
      botToken: () => 'xoxb-valid-token',
      request: (async () => Response.json({ ok: true })) as unknown as typeof fetch,
    });
    await expect(missingTsOutbound.reply({
      chatType: 'direct',
      teamId: 'T0123TEAM',
      channelId: 'D0123DM',
      senderUserId: 'U0123ALICE',
      botUserId: 'U0123BOT',
    }, 'Hello')).rejects.toBeInstanceOf(SlackDeliveryUncertainError);
  });
});

describe('Slack Socket Mode transport & Identity challenge', () => {
  it('validates WSS endpoints, waits for hello before connected, and ACKs only after durable admission', async () => {
    expect(slackSocketUrl('wss://wss-primary.slack.com/link/?ticket=abc')).toContain('wss://wss-primary.slack.com/');
    expect(() => slackSocketUrl('ws://wss-primary.slack.com/link')).toThrow();
    expect(() => slackSocketUrl('wss://evil.example.com/link')).toThrow();

    const states: string[] = [];
    const acks: string[] = [];
    const admitted: unknown[] = [];

    class MockSocket extends EventEmitter {
      readyState = 1;
      send(data: string) { acks.push(data); }
      terminate() {
        this.readyState = 3;
        this.emit('close');
      }
    }
    let currentSocket!: MockSocket;
    const stream = new SlackStream({
      appToken: () => 'xapp-1-VALID-123456',
      request: (async () => Response.json({
        ok: true,
        url: 'wss://wss-primary.slack.com/link/?ticket=1',
      })) as unknown as typeof fetch,
      socketFactory: () => {
        currentSocket = new MockSocket();
        queueMicrotask(() => currentSocket.emit('open'));
        return currentSocket as never;
      },
      onState: state => states.push(state),
      onMessage: async payload => {
        admitted.push(payload);
      },
    });

    const running = stream.start();
    await new Promise(r => setTimeout(r, 20));
    expect(states).toEqual(['connecting']);
    currentSocket.emit('message', Buffer.from(JSON.stringify({ type: 'hello' })));
    await new Promise(r => setTimeout(r, 10));
    expect(states).toEqual(['connecting', 'connected']);

    currentSocket.emit('message', Buffer.from(JSON.stringify({
      envelope_id: 'env-123',
      type: 'events_api',
      payload: { event: { text: 'hi' } },
    })));
    await new Promise(r => setTimeout(r, 20));
    expect(admitted.length).toBe(1);
    expect(acks).toEqual([slackAck('env-123')]);
    await stream.stop();
    await running;
    expect(states.at(-1)).toBe('stopped');
  });

  it('completes memory-only DM pairing challenge and rejects channel messages or bots', async () => {
    let capturedCode = '';
    let streamCallbacks!: Parameters<NonNullable<Parameters<typeof runSlackIdentityChallenge>[0]['createStream']>>[0];

    const verified = await runSlackIdentityChallenge({
      appToken: () => 'xapp-1-TEST-1234567890',
      botToken: () => 'xoxb-TEST-1234567890',
      request: (async () => Response.json({
        ok: true,
        team_id: 'T0123TEAM',
        user_id: 'U0123BOT',
        bot_id: 'B0123BOT',
        team: 'Acme',
      })) as unknown as typeof fetch,
      onChallenge: code => {
        capturedCode = code;
        queueMicrotask(async () => {
          // Channel message with exact code must be ignored!
          await streamCallbacks.onMessage({
            team_id: 'T0123TEAM',
            event: { type: 'message', channel_type: 'channel', channel: 'C1', user: 'U_INTRUDER', text: code, ts: '1700000001.000100' },
          });
          // Real 1:1 DM from admin succeeds!
          await streamCallbacks.onMessage({
            team_id: 'T0123TEAM',
            event: { type: 'message', channel_type: 'im', channel: 'D1', user: 'U0123ADMIN', text: `  ${code} `, ts: '1700000002.000100' },
          });
        });
      },
      createStream: opts => {
        streamCallbacks = opts;
        let resolveLoop!: () => void;
        return {
          start: () => {
            queueMicrotask(() => opts.onState?.('connected'));
            return new Promise<void>(r => { resolveLoop = r; });
          },
          stop: async () => { resolveLoop?.(); },
        };
      },
    });

    expect(capturedCode.startsWith('BOTMUX-ID-')).toBe(true);
    expect(verified.adminUserId).toBe('U0123ADMIN');
    expect(verified.teamId).toBe('T0123TEAM');
    expect(verified.botUserId).toBe('U0123BOT');
  });

  it('rejects cross-app token pairing within the same Slack workspace (mismatched api_app_id, hello app_id, or authorizations)', async () => {
    // 1. Bot auth.test returns app_id A_APP_B, while App-A Socket Mode delivers DM envelope for A_APP_A
    let cb1!: Parameters<NonNullable<Parameters<typeof runSlackIdentityChallenge>[0]['createStream']>>[0];
    await expect(runSlackIdentityChallenge({
      appToken: () => 'xapp-1-APPA-1234567890',
      botToken: () => 'xoxb-BOTB-1234567890',
      request: (async () => Response.json({
        ok: true,
        team_id: 'T0123TEAM',
        user_id: 'U_BOT_B',
        bot_id: 'B_BOT_B',
        app_id: 'A_APP_B',
      })) as unknown as typeof fetch,
      onChallenge: code => {
        queueMicrotask(async () => {
          await cb1.onMessage({
            team_id: 'T0123TEAM',
            api_app_id: 'A_APP_A',
            event: { type: 'message', channel_type: 'im', channel: 'D_APPA', user: 'U_HUMAN', text: code, ts: '1700000002.000100' },
          });
        });
      },
      createStream: opts => {
        cb1 = opts;
        let resolveLoop!: () => void;
        return {
          start: () => {
            queueMicrotask(() => opts.onState?.('connected'));
            return new Promise<void>(r => { resolveLoop = r; });
          },
          stop: async () => { resolveLoop?.(); },
        };
      },
    })).rejects.toThrow('slack_identify_invalid_identity');

    // 2. Socket Mode hello announces connection_info.app_id = A_APP_A while Bot auth.test has A_APP_B
    await expect(runSlackIdentityChallenge({
      appToken: () => 'xapp-1-APPA-1234567890',
      botToken: () => 'xoxb-BOTB-1234567890',
      request: (async () => Response.json({
        ok: true,
        team_id: 'T0123TEAM',
        user_id: 'U_BOT_B',
        app_id: 'A_APP_B',
      })) as unknown as typeof fetch,
      onChallenge: () => {},
      createStream: opts => {
        let resolveLoop!: () => void;
        return {
          start: () => {
            queueMicrotask(() => opts.onHello?.({ appId: 'A_APP_A' }));
            return new Promise<void>(r => { resolveLoop = r; });
          },
          stop: async () => { resolveLoop?.(); },
        };
      },
    })).rejects.toThrow('slack_identify_invalid_identity');

    // 3. Even when Bot auth.test omits app_id, mismatched authorizations[].user_id (U_BOT_A !== U_BOT_B) is rejected
    let cb3!: Parameters<NonNullable<Parameters<typeof runSlackIdentityChallenge>[0]['createStream']>>[0];
    await expect(runSlackIdentityChallenge({
      appToken: () => 'xapp-1-APPA-1234567890',
      botToken: () => 'xoxb-BOTB-1234567890',
      request: (async () => Response.json({
        ok: true,
        team_id: 'T0123TEAM',
        user_id: 'U_BOT_B',
        bot_id: 'B_BOT_B',
      })) as unknown as typeof fetch,
      onChallenge: code => {
        queueMicrotask(async () => {
          await cb3.onMessage({
            team_id: 'T0123TEAM',
            api_app_id: 'A_APP_A',
            authorizations: [{ team_id: 'T0123TEAM', user_id: 'U_BOT_A', is_bot: true }],
            event: { type: 'message', channel_type: 'im', channel: 'D_APPA', user: 'U_HUMAN', text: code, ts: '1700000003.000100' },
          });
        });
      },
      createStream: opts => {
        cb3 = opts;
        let resolveLoop!: () => void;
        return {
          start: () => {
            queueMicrotask(() => opts.onState?.('connected'));
            return new Promise<void>(r => { resolveLoop = r; });
          },
          stop: async () => { resolveLoop?.(); },
        };
      },
    })).rejects.toThrow('slack_identify_invalid_identity');
  });
});
