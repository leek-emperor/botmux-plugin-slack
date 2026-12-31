import { homedir } from 'node:os';
import { join } from 'node:path';

/** Default fallback supervisor log location under ~/.botmux/logs. */
export function legacyBotmuxLogDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HOME ?? homedir(), '.botmux', 'logs');
}
