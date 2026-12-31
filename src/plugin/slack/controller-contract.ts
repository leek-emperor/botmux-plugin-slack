import type {
  SlackConfigPatchDto,
  SlackConfigPatchResultDto,
  SlackConfigViewDto,
  SlackConnectionAction,
  SlackConnectionDto,
  SlackLogsDto,
  SlackLogSource,
} from '../../im/slack/contract/dashboard-dto.js';

export const SLACK_PLUGIN_ID = 'slack';
export const SLACK_CONTROLLER_DEFAULT_PORT = 19_364;
export const SLACK_CONTROLLER_BODY_LIMIT = 64 * 1024;
export const SLACK_PLUGIN_TOKEN_ENV = 'BOTMUX_PLUGIN_CARD_ACTION_TOKEN';
export const SLACK_PLUGIN_ID_ENV = 'BOTMUX_PLUGIN_ID';
export const SLACK_CONTROLLER_PORT_ENV = 'BOTMUX_SLACK_CONTROLLER_PORT';
export const SLACK_CONTROLLER_MARKER_ENV = 'BOTMUX_SLACK_CONTROLLER';

export interface SlackLifecycleOutcome {
  ok: boolean;
  reason?: string;
  message: string;
}

export interface SlackControllerActionResult {
  connection: SlackConnectionDto;
  result: SlackLifecycleOutcome;
}

export type SlackDashboardSummaryStatus = 'online' | 'offline' | 'degraded' | 'unknown';
export interface SlackDashboardSummaryItem {
  id: string;
  label: string;
  status: SlackDashboardSummaryStatus;
  detail?: string;
  count?: number;
}
export interface SlackDashboardSummary {
  schemaVersion: 1;
  items: SlackDashboardSummaryItem[];
}

export interface SlackControllerHealth {
  ok: true;
  status: 'ready' | 'draining';
  connections: number;
  degraded: number;
}

export interface SlackControllerClient {
  health(): Promise<SlackControllerHealth>;
  list(): Promise<{ connections: SlackConnectionDto[] }>;
  config(id: string): Promise<SlackConfigViewDto>;
  patch(id: string, patch: SlackConfigPatchDto): Promise<SlackConfigPatchResultDto>;
  logs(id: string, source: SlackLogSource, lines: number): Promise<SlackLogsDto>;
  action(id: string, action: SlackConnectionAction): Promise<SlackControllerActionResult>;
  summary(): Promise<SlackDashboardSummary>;
}

export class SlackControllerRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly body: unknown,
  ) {
    super(code);
    this.name = 'SlackControllerRequestError';
  }
}

function checkedEndpoint(value: string): string {
  const url = new URL(value);
  const loopback = url.hostname === '127.0.0.1'
    || url.hostname === 'localhost'
    || url.hostname === '::1'
    || url.hostname === '[::1]';
  if (
    url.protocol !== 'http:'
    || !loopback
    || url.username
    || url.password
    || (url.pathname !== '/' && url.pathname !== '')
    || url.search
    || url.hash
  ) {
    throw new TypeError('slack_controller_loopback_required');
  }
  return url.origin;
}

export interface SlackControllerClientOptions {
  endpoint: string;
  token: string;
  pluginId?: string;
  fetch?: typeof fetch;
}

export function createSlackControllerClient(
  options: SlackControllerClientOptions,
): SlackControllerClient {
  const endpoint = checkedEndpoint(options.endpoint);
  const pluginId = options.pluginId ?? SLACK_PLUGIN_ID;
  if (pluginId !== SLACK_PLUGIN_ID || !/^[A-Za-z0-9_-]{43,256}$/.test(options.token)) {
    throw new TypeError('slack_controller_auth_invalid');
  }
  const request = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await (options.fetch ?? globalThis.fetch)(`${endpoint}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${options.token}`,
        'x-botmux-plugin-id': pluginId,
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
      cache: 'no-store',
      redirect: 'manual',
    });
    let body: unknown;
    try { body = await response.json(); }
    catch { throw new SlackControllerRequestError(response.status, 'slack_controller_response_invalid', undefined); }
    if (!response.ok) {
      const code = body
        && typeof body === 'object'
        && !Array.isArray(body)
        && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : 'slack_request_failed';
      throw new SlackControllerRequestError(response.status, code, body);
    }
    return body as T;
  };
  const connection = (id: string) => `/connections/${encodeURIComponent(id)}`;
  return {
    health: () => request('/health'),
    list: () => request('/connections'),
    config: id => request(`${connection(id)}/config`),
    patch: (id, patch) => request(`${connection(id)}/config`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
    logs: (id, source, lines) => request(`${connection(id)}/logs?source=${source}&lines=${lines}`),
    action: (id, action) => request(`${connection(id)}/${action}`, { method: 'POST' }),
    summary: () => request('/botmux/dashboard-summary'),
  };
}
