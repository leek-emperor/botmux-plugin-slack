import {
  SLACK_CONTROLLER_DEFAULT_PORT,
  SLACK_CONTROLLER_PORT_ENV,
} from '../plugin/slack/controller-contract.js';

function declaredPort(): number {
  const raw = process.env[SLACK_CONTROLLER_PORT_ENV];
  if (raw === undefined || raw === '') return SLACK_CONTROLLER_DEFAULT_PORT;
  if (!/^\d+$/.test(raw)) throw new Error('slack_controller_port_invalid');
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('slack_controller_port_invalid');
  }
  return port;
}

const port = declaredPort();

export default {
  mode: 'auto' as const,
  port,
  pm2: {
    script: './service/runner.js',
    env: { PORT: String(port) },
    autorestart: true,
    killTimeoutMs: 30_000,
  },
  urls({ host, port: actualPort }: { host: string; port?: number }) {
    const base = `http://${host}:${actualPort ?? port}`;
    return { openUrl: `${base}/health`, healthUrl: `${base}/health` };
  },
};
