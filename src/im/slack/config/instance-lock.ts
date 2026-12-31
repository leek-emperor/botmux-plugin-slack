import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { withFileLock } from '../../../shared/file-lock.js';

export async function withSlackInstanceLock<T>(
  botRoot: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 100;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 5_000) {
    throw new Error('slack_instance_lock_invalid_timeout');
  }
  if (typeof botRoot !== 'string' || !botRoot.trim()) {
    throw new Error('slack_instance_lock_invalid_root');
  }
  const root = resolve(botRoot);
  await mkdir(root, { recursive: true, mode: 0o700 });
  return withFileLock(join(root, 'gateway'), fn, { maxWaitMs: timeoutMs });
}
