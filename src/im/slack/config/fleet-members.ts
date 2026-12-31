import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { slackFleetMemberName } from '../contract/fleet-member.js';
import {
  canonicalSlackPath,
  slackConfigId,
  slackPrivateDirectoryExists,
  slackRoot,
  readSlackPrivateText,
} from './discovery.js';
import { readSlackDesiredStates, type SlackDesiredState } from './fleet-desired-state.js';

export { isSlackFleetMemberName } from '../contract/fleet-member.js';

export type SlackConnectionFile =
  | { presence: 'present'; text: string }
  | { presence: 'missing' }
  | { presence: 'unreadable'; reason: string };

export interface SlackFleetConnection {
  configId: string;
  file: string;
  memberName: string;
  desired: SlackDesiredState | 'unrecorded';
  config: SlackConnectionFile;
}

function readConnection(file: string, root: string): SlackConnectionFile {
  try {
    const text = readSlackPrivateText(file, root);
    return text === undefined ? { presence: 'missing' } : { presence: 'present', text };
  } catch {
    return { presence: 'unreadable', reason: 'slack_configuration_unreadable' };
  }
}

export function listSlackFleetConnections(root = slackRoot()): SlackFleetConnection[] {
  try {
    root = canonicalSlackPath(root);
    if (!slackPrivateDirectoryExists(root)) return [];
    const desired = readSlackDesiredStates(root);
    const directory = join(root, 'connections');
    if (!slackPrivateDirectoryExists(directory, root)) return [];
    const members: SlackFleetConnection[] = [];
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!/^[0-9a-f]{64}$/.test(entry.name)) continue;
      if (!entry.isDirectory() || !slackPrivateDirectoryExists(join(directory, entry.name), root)) {
        throw new Error();
      }
      const file = join(directory, entry.name, 'config.json');
      const configId = slackConfigId(file);
      members.push({
        configId,
        file,
        memberName: slackFleetMemberName(configId),
        desired: desired[configId]?.desired ?? 'unrecorded',
        config: readConnection(file, root),
      });
    }
    return members;
  } catch {
    throw new Error('slack_fleet_unavailable');
  }
}

export function slackFleetConfigHash(configText: string): string {
  return createHash('sha256').update(configText).digest('hex');
}
