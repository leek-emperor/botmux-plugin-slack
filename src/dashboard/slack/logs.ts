import { join } from 'node:path';
import { readSlackLogStreams } from '../../im/slack/config/logs.js';
import type { SlackLogsDto } from '../../im/slack/contract/dashboard-dto.js';
import { registeredSlackConnection, slackError } from './config.js';
import type { SlackSandboxContext } from './connection-state.js';

export function slackDashboardLogs(
  id: string,
  query: URLSearchParams,
  options: {
    root?: string;
    logDir?: string;
    sandbox?: () => SlackSandboxContext;
  } = {},
): SlackLogsDto {
  if (
    [...query.keys()].some(key => key !== 'source' && key !== 'lines')
    || query.getAll('source').length > 1
    || query.getAll('lines').length > 1
  ) {
    return slackError(400, 'slack_invalid_log_query');
  }
  const source = query.get('source') ?? 'gateway';
  const rawLines = query.get('lines') ?? '100';
  if ((source !== 'gateway' && source !== 'core') || !/^\d+$/.test(rawLines)) {
    return slackError(400, 'slack_invalid_log_query');
  }
  const lines = Number(rawLines);
  if (!Number.isInteger(lines) || lines < 1 || lines > 2000) {
    return slackError(400, 'slack_invalid_log_query');
  }
  const target = registeredSlackConnection(id, options.root);
  try {
    const streams = readSlackLogStreams({
      file: target.file,
      root: target.root,
      logDir: options.logDir ?? join(target.root, 'logs'),
      source,
      lines,
    });
    return {
      id,
      source,
      lines,
      streams,
      sandboxHint: options.sandbox?.().inSandbox ?? false,
    };
  } catch {
    return slackError(409, 'slack_log_target_invalid');
  }
}
