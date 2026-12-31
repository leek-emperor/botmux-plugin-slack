import {
  SlackDeliveryUncertainError,
  SlackRequestRejectedError,
  SlackRetryableError,
  type SlackChannel,
} from './types.js';

const PERMANENT_AUTH_ERRORS = new Set([
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'org_login_required',
  'ekm_access_denied',
  'team_access_not_granted',
  'no_permission',
]);

const ACCESS_REJECT_ERRORS = new Set([
  'missing_scope',
  'not_in_channel',
  'channel_not_found',
  'is_archived',
  'restricted_action',
  'cannot_reply_to_message',
]);

/** Bounded streaming read: response.text() would allocate unbounded input first. */
export async function boundedJson(response: Response, limit = 1024 * 1024): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new SlackDeliveryUncertainError();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) throw new SlackDeliveryUncertainError();
      if (next.value.byteLength) chunks.push(next.value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    void reader.cancel().catch(() => {});
    throw new SlackDeliveryUncertainError();
  } finally {
    reader.releaseLock();
  }
}

function sanitizePlatformCode(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= 128 && /^[A-Za-z0-9._-]+$/.test(raw)
    ? raw
    : undefined;
}

/**
 * Call a Slack Web API method. Slack returns HTTP 200 with `{ ok: false, error }`
 * for business/auth rejections, HTTP 429 when rate-limited before execution, and
 * 5xx/network errors when execution is ambiguous.
 */
export async function postSlackApi(
  request: typeof fetch,
  method: 'apps.connections.open' | 'auth.test' | 'chat.postMessage',
  body: Record<string, unknown> | undefined,
  token: string,
  signal?: AbortSignal,
  channel?: SlackChannel,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await request(`https://slack.com/api/${method}`, {
      method: 'POST',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    throw new SlackDeliveryUncertainError();
  }

  if (response.status === 429) {
    await response.body?.cancel().catch(() => {});
    throw new SlackRetryableError();
  }
  if (response.status === 408) {
    await response.body?.cancel().catch(() => {});
    throw new SlackDeliveryUncertainError();
  }
  if (response.status >= 400 && response.status < 500) {
    let platformCode: string | undefined;
    try {
      const parsed = await boundedJson(response, 16 * 1024);
      platformCode = sanitizePlatformCode(parsed.error);
    } catch { /* keep HTTP status classification */ }
    throw new SlackRequestRejectedError(response.status, channel, platformCode);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new SlackDeliveryUncertainError();
  }

  const parsed = await boundedJson(response);
  if (parsed.ok === true) return parsed;
  if (parsed.ok === false) {
    const code = sanitizePlatformCode(parsed.error);
    if (code === 'ratelimited') throw new SlackRetryableError();
    if (code === 'internal_error' || code === 'service_unavailable' || code === 'request_timeout' || code === 'fatal_error') {
      throw new SlackDeliveryUncertainError();
    }
    if (code && PERMANENT_AUTH_ERRORS.has(code)) {
      throw new SlackRequestRejectedError(401, channel, code);
    }
    if (code && ACCESS_REJECT_ERRORS.has(code)) {
      throw new SlackRequestRejectedError(403, channel, code);
    }
    throw new SlackRequestRejectedError(400, channel, code ?? 'slack_api_error');
  }
  throw new SlackDeliveryUncertainError();
}

export interface SlackBotAuthInfo {
  teamId: string;
  botUserId: string;
  appId?: string;
  botId?: string;
  teamName?: string;
  botName?: string;
}

function validAuthId(value: unknown): value is string {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.trim().length <= 256
    && value.trim() !== '*'
    && !/[\s\u0000-\u001f\u007f]/.test(value.trim());
}

export async function verifySlackBotIdentity(
  request: typeof fetch,
  botToken: string,
  signal?: AbortSignal,
): Promise<SlackBotAuthInfo> {
  const result = await postSlackApi(request, 'auth.test', undefined, botToken, signal, 'auth_test');
  const teamId = typeof result.team_id === 'string' ? result.team_id.trim() : '';
  const botUserId = typeof result.user_id === 'string' ? result.user_id.trim() : '';
  const botId = typeof result.bot_id === 'string' && result.bot_id.trim() ? result.bot_id.trim() : undefined;
  if (
    (result.app_id !== undefined && !validAuthId(result.app_id))
    || (result.api_app_id !== undefined && !validAuthId(result.api_app_id))
    || (validAuthId(result.app_id) && validAuthId(result.api_app_id) && result.app_id.trim() !== result.api_app_id.trim())
  ) {
    throw new SlackRequestRejectedError(401, 'auth_test', 'invalid_auth_identity');
  }
  const rawAppId = validAuthId(result.app_id)
    ? result.app_id.trim()
    : validAuthId(result.api_app_id)
      ? result.api_app_id.trim()
      : undefined;
  if (!teamId || !botUserId || /[\s\u0000-\u001f\u007f]/.test(teamId) || /[\s\u0000-\u001f\u007f]/.test(botUserId)) {
    throw new SlackRequestRejectedError(401, 'auth_test', 'invalid_auth_identity');
  }
  return {
    teamId,
    botUserId,
    ...(rawAppId ? { appId: rawAppId } : {}),
    ...(botId && !/[\s\u0000-\u001f\u007f]/.test(botId) ? { botId } : {}),
    ...(typeof result.team === 'string' && result.team.trim() ? { teamName: result.team.trim().slice(0, 128) } : {}),
    ...(typeof result.user === 'string' && result.user.trim() ? { botName: result.user.trim().slice(0, 128) } : {}),
  };
}
