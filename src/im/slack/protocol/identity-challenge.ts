import { randomBytes } from 'node:crypto';
import { verifySlackBotIdentity } from './http.js';
import { isSlackId, isSlackTs } from './messages.js';
import { SlackStream, type SlackStreamOptions } from './transport.js';

export interface SlackVerifiedIdentity {
  adminUserId: string;
  teamId: string;
  botUserId: string;
  botId?: string;
  teamName?: string;
  verifiedAt: string;
}

export type SlackIdentityStream = Pick<SlackStream, 'start' | 'stop'>;

export interface SlackIdentityChallengeOptions {
  appToken: () => string;
  botToken: () => string;
  expectedTeamId?: string;
  expectedBotUserId?: string;
  onChallenge: (code: string, botInfo: { teamId: string; botUserId: string; teamName?: string; botName?: string }) => void;
  timeoutMs?: number;
  signal?: AbortSignal;
  request?: typeof fetch;
  createStream?: (options: SlackStreamOptions) => SlackIdentityStream;
}

/**
 * Memory-only pairing challenge. Verifies the Bot token via `auth.test`, opens a
 * Socket Mode connection with the App-level token, displays a one-time random code,
 * and accepts only an exact 1:1 DM (`im`) from a human user in the same workspace.
 */
export async function runSlackIdentityChallenge(
  options: SlackIdentityChallengeOptions,
): Promise<SlackVerifiedIdentity> {
  const { appToken, botToken, expectedTeamId, expectedBotUserId, onChallenge, signal, createStream } = options;
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120_000) {
    throw new Error('slack_identify_invalid_timeout');
  }
  if (
    (expectedTeamId !== undefined && !isSlackId(expectedTeamId))
    || (expectedBotUserId !== undefined && !isSlackId(expectedBotUserId))
  ) {
    throw new Error('slack_identify_invalid_identity');
  }
  if (signal?.aborted) throw new Error('slack_identify_cancelled');

  const deadline = performance.now() + timeoutMs;
  let failure: Error | undefined;
  let rejectFailure!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => { rejectFailure = reject; });
  void failed.catch(() => {});

  const fail = (code: string) => {
    if (!failure) {
      failure = new Error(code);
      rejectFailure(failure);
    }
  };
  const checkActive = () => {
    if (signal?.aborted) fail('slack_identify_cancelled');
    if (performance.now() >= deadline) fail('slack_identify_timeout');
    if (failure) throw failure;
  };

  let markConnected!: () => void;
  const connected = new Promise<void>(resolve => { markConnected = resolve; });
  let match!: (identity: SlackVerifiedIdentity) => void;
  const matched = new Promise<SlackVerifiedIdentity>(resolve => { match = resolve; });

  let started = false;
  let stopping = false;
  let challenge: string | undefined;
  let stream: SlackIdentityStream | undefined;
  let lifetime: Promise<void> | undefined;
  let result: SlackVerifiedIdentity | undefined;

  const abort = () => fail('slack_identify_cancelled');
  const timer = setTimeout(() => fail('slack_identify_timeout'), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });

  try {
    checkActive();
    let botAuth;
    try {
      botAuth = await verifySlackBotIdentity(options.request ?? fetch, botToken(), signal);
    } catch {
      fail('slack_identify_connection_failed');
      throw failure!;
    }
    if (
      (expectedTeamId !== undefined && botAuth.teamId !== expectedTeamId)
      || (expectedBotUserId !== undefined && botAuth.botUserId !== expectedBotUserId)
    ) {
      fail('slack_identify_invalid_identity');
      throw failure!;
    }
    checkActive();

    stream = (createStream ?? (settings => new SlackStream({ ...settings, request: options.request })))({
      appToken,
      onState: state => {
        if (!started) return;
        if (state === 'connected' && !stopping) markConnected();
        if (state === 'halted' || (!stopping && (state === 'backoff' || state === 'stopped'))) {
          fail('slack_identify_connection_failed');
        }
      },
      onMessage: payload => {
        if (!challenge || stopping || failure) return;
        try { checkActive(); } catch { return; }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
        const outer = payload as Record<string, unknown>;
        if (outer.team_id !== undefined && outer.team_id !== botAuth.teamId) return;
        const ev = outer.event;
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return;
        const m = ev as Record<string, unknown>;
        if (m.type !== 'message' || m.subtype !== undefined || m.hidden === true) return;
        if (m.bot_id !== undefined && m.bot_id !== null && m.bot_id !== '') return;
        const channelId = m.channel;
        const userId = m.user;
        if (!isSlackId(userId) || userId === botAuth.botUserId || !isSlackId(channelId) || !isSlackTs(m.ts)) return;
        if (m.channel_type !== 'im' && !(m.channel_type === undefined && channelId.startsWith('D'))) return;
        if (typeof m.text !== 'string' || m.text.length > 64 * 1024 || m.text.trim() !== challenge) return;
        challenge = undefined;
        match({
          adminUserId: userId,
          teamId: botAuth.teamId,
          botUserId: botAuth.botUserId,
          ...(botAuth.botId ? { botId: botAuth.botId } : {}),
          ...(botAuth.teamName ? { teamName: botAuth.teamName } : {}),
          verifiedAt: new Date().toISOString(),
        });
      },
    });

    checkActive();
    started = true;
    lifetime = stream.start().then(
      () => { if (!stopping) fail('slack_identify_connection_failed'); },
      () => fail('slack_identify_connection_failed'),
    );
    await Promise.race([connected, failed]);
    checkActive();
    const code = `BOTMUX-ID-${randomBytes(16).toString('hex')}`;
    challenge = code;
    await Promise.race([
      Promise.resolve(onChallenge(code, {
        teamId: botAuth.teamId,
        botUserId: botAuth.botUserId,
        ...(botAuth.teamName ? { teamName: botAuth.teamName } : {}),
        ...(botAuth.botName ? { botName: botAuth.botName } : {}),
      })),
      failed,
    ]);
    checkActive();
    result = await Promise.race([matched, failed]);
    checkActive();
  } catch {
    fail('slack_identify_failed');
  } finally {
    challenge = undefined;
    stopping = true;
    try { await stream?.stop(); }
    catch { fail('slack_identify_cleanup_failed'); }
    await lifetime;
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
  checkActive();
  if (!result) throw failure ?? new Error('slack_identify_failed');
  return result;
}
