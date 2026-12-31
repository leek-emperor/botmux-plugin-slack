import type {
  SlackConfigPatchDto,
  SlackConfigPatchResultDto,
  SlackConfigViewDto,
  SlackConnectionAction,
  SlackConnectionDto,
  SlackLogsDto,
  SlackLogSource,
} from '../../im/slack/contract/dashboard-dto.js';
import type { SlackControllerActionResult } from '../../plugin/slack/controller-contract.js';

export type SlackServiceFetch = (path: string, init?: RequestInit) => Promise<Response>;

export interface SlackApi {
  list(): Promise<{ connections: SlackConnectionDto[] }>;
  config(id: string): Promise<SlackConfigViewDto>;
  patch(id: string, patch: SlackConfigPatchDto): Promise<SlackConfigPatchResultDto>;
  action(id: string, action: SlackConnectionAction): Promise<SlackControllerActionResult>;
  logs(id: string, source: SlackLogSource, lines: number): Promise<SlackLogsDto>;
}

export class SlackDashboardRequestError extends Error {
  constructor(readonly status: number, readonly body: unknown) {
    super('slack_request_failed');
    this.name = 'SlackDashboardRequestError';
  }
}

async function requestJson<T>(fetcher: SlackServiceFetch, path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try { response = await fetcher(path, { ...init, cache: 'no-store' }); }
  catch { throw new SlackDashboardRequestError(0, { error: 'slack_request_failed' }); }
  let body: unknown;
  try { body = await response.json(); }
  catch { throw new SlackDashboardRequestError(response.status, { error: 'slack_request_failed' }); }
  if (!response.ok) throw new SlackDashboardRequestError(response.status, body);
  return body as T;
}

export function createSlackApi(serviceFetch: SlackServiceFetch): SlackApi {
  const request = <T,>(path: string, init?: RequestInit) => requestJson<T>(serviceFetch, path, init);
  const base = (id: string) => `/connections/${encodeURIComponent(id)}`;
  return {
    list: () => request('/connections'),
    config: id => request(`${base(id)}/config`),
    patch: (id, patch) => request(`${base(id)}/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }),
    action: (id, action) => request(`${base(id)}/${action}`, { method: 'POST' }),
    logs: (id, source, lines) => request(`${base(id)}/logs?source=${source}&lines=${lines}`),
  };
}
