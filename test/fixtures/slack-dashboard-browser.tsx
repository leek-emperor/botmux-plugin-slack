import React from 'react';
import { createRoot } from 'react-dom/client';
import type {
  SlackConfigViewDto,
  SlackConnectionDto,
  SlackLogsDto,
} from '../../src/im/slack/contract/dashboard-dto.js';

const id = 'a'.repeat(64);
const connection: SlackConnectionDto = {
  id,
  label: 'Browser Slack',
  teamIdHint: '…T12345',
  botUserIdHint: '…U67890',
  allowedUserCount: 1,
  adminCount: 1,
  configuration: 'ready',
  gateway: 'running',
  connection: 'connected',
  ownership: 'fleet',
  canStart: false,
  canStop: true,
  canRestart: true,
  restartState: 'none',
};
const config: SlackConfigViewDto = {
  id,
  revision: 'b'.repeat(64),
  displayName: connection.label,
  cli: 'codex',
  backend: 'pty',
  model: '',
  workingDirectory: '/workspace/browser',
  groupSessionMode: 'per_thread',
  hideLocalAddresses: true,
  allowedUsers: ['U0123ADMIN'],
  admins: ['U0123ADMIN'],
  teamIdHint: connection.teamIdHint,
  botUserIdHint: connection.botUserIdHint,
  managedCorePort: 19230,
  credentialSource: 'env',
  appTokenEnvName: 'SLACK_BROWSER_APP_TOKEN',
  botTokenEnvName: 'SLACK_BROWSER_BOT_TOKEN',
  availableClis: ['codex'],
  availableBackends: ['pty', 'tmux'],
  requiresRestartFields: ['cli', 'backend', 'model', 'workingDirectory'],
};
const logs: SlackLogsDto = {
  id,
  source: 'gateway',
  lines: 100,
  sandboxHint: false,
  streams: {
    out: { status: 'ok', text: 'browser-log <unsafe> stays text', truncated: false },
    err: { status: 'missing', text: '', truncated: false },
  },
};

const serviceFetch = async (path: string, init?: RequestInit): Promise<Response> => {
  if (path === '/connections') return Response.json({ connections: [connection] });
  if (path === `/connections/${id}/config` && (!init?.method || init.method === 'GET')) return Response.json(config);
  if (path === `/connections/${id}/logs?source=gateway&lines=100`) return Response.json(logs);
  return Response.json({ error: 'unexpected_fixture_request' }, { status: 404 });
};

const errors: string[] = [];
const publishErrors = () => {
  document.documentElement.dataset.browserErrors = JSON.stringify(errors);
};
window.addEventListener('error', event => { errors.push(event.message); publishErrors(); });
window.addEventListener('unhandledrejection', event => {
  errors.push(`unhandled:${String(event.reason?.message ?? event.reason)}`);
  publishErrors();
});

async function boot() {
  try {
    const { default: PluginDashboard } = await import('/plugin.js');
    const container = document.getElementById('root')!;
    const observer = new MutationObserver(() => {
      const input = container.querySelector('input[name="displayName"]');
      const readLogs = container.querySelector<HTMLButtonElement>('[data-slack-read-logs]');
      if (input && readLogs && !document.documentElement.dataset.logsRequested) {
        document.documentElement.dataset.logsRequested = 'true';
        readLogs.click();
      }
      if (container.querySelector('pre')?.textContent?.includes('browser-log')) {
        document.documentElement.dataset.fixtureComplete = 'true';
        observer.disconnect();
      }
    });
    observer.observe(container, { childList: true, subtree: true });
    createRoot(container).render(React.createElement(PluginDashboard, {
      pluginId: 'slack',
      api: { react: React, serviceFetch },
      locale: 'en',
    }));
  } catch (error) {
    errors.push(`boot:${error instanceof Error ? error.message : String(error)}`);
    publishErrors();
  }
}
void boot();
