import { join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../../../shared/atomic-write.js';
import { withFileLock } from '../../../shared/file-lock.js';
import { canonicalSlackPath, slackRoot, ensureSlackPrivateDirectory, readSlackPrivateText } from './discovery.js';

export type SlackDesiredState = 'running' | 'stopped';
export interface SlackDesiredRecord {
  desired: SlackDesiredState;
  updatedAt: string;
}
export type SlackDesiredStates = Record<string, SlackDesiredRecord>;

export function slackDesiredStatePath(root = slackRoot()): string {
  return join(canonicalSlackPath(root), 'fleet-desired.json');
}

function parseStates(raw: string | undefined): SlackDesiredStates {
  if (raw === undefined) return {};
  const value = JSON.parse(raw);
  if (
    !value || typeof value !== 'object' || Array.isArray(value)
    || value.version !== 1
    || Object.keys(value).some(key => key !== 'version' && key !== 'connections')
    || !value.connections || typeof value.connections !== 'object' || Array.isArray(value.connections)
  ) {
    throw new Error();
  }
  const records: SlackDesiredStates = {};
  for (const [id, entry] of Object.entries(value.connections)) {
    const record = entry as SlackDesiredRecord;
    if (
      !/^[0-9a-f]{64}$/.test(id)
      || !record || typeof record !== 'object' || Array.isArray(record)
      || Object.keys(record).some(key => key !== 'desired' && key !== 'updatedAt')
      || (record.desired !== 'running' && record.desired !== 'stopped')
      || typeof record.updatedAt !== 'string'
      || !Number.isFinite(Date.parse(record.updatedAt))
      || new Date(record.updatedAt).toISOString() !== record.updatedAt
    ) {
      throw new Error();
    }
    records[id] = { desired: record.desired, updatedAt: record.updatedAt };
  }
  return records;
}

export function readSlackDesiredStates(root = slackRoot()): SlackDesiredStates {
  try { return parseStates(readSlackPrivateText(slackDesiredStatePath(root), root)); }
  catch { throw new Error('slack_desired_state_unavailable'); }
}

export async function setSlackDesiredState(
  configId: string,
  desired: SlackDesiredState,
  root = slackRoot(),
): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(configId) || (desired !== 'running' && desired !== 'stopped')) {
    throw new Error('slack_invalid_desired_state');
  }
  const file = slackDesiredStatePath(root);
  try {
    ensureSlackPrivateDirectory(resolve(root));
    await withFileLock(file, async () => {
      const expectedRaw = readSlackPrivateText(file, root);
      const connections = parseStates(expectedRaw);
      connections[configId] = { desired, updatedAt: new Date().toISOString() };
      const text = `${JSON.stringify({ version: 1, connections }, null, 2)}\n`;
      if (Buffer.byteLength(text) > 1024 * 1024) throw new Error();
      if (readSlackPrivateText(file, root) !== expectedRaw) throw new Error();
      atomicWriteFileSync(file, text, { mode: 0o600, durable: true, followTargetSymlink: false });
    });
  } catch {
    throw new Error('slack_desired_state_write_failed');
  }
}
