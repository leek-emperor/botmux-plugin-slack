export const ALL_CLI_IDS = [
  'claude-code', 'seed', 'relay', 'aiden', 'coco', 'codex', 'codex-app',
  'cursor', 'genius', 'opencode', 'opencode2', 'mimocode', 'antigravity',
  'antigravity-acp', 'mtr', 'hermes', 'mira', 'mir', 'traex', 'pi', 'copilot',
  'oh-my-pi', 'ebsd', 'kimi', 'grok', 'kiro-cli', 'riff', 'reasonix', 'dsh',
  'dsh-tui', 'mojo', 'minimax', 'remote-runner', 'codem', 'zcode', 'doubao',
  'codebuddy', 'nca', 'atomcode', 'qodercli', 'onlyloops',
] as const;

export function isSupportedSlackCli(value: string): boolean {
  return (ALL_CLI_IDS as readonly string[]).includes(value);
}
