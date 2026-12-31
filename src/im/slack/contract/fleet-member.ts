/** Exit status shared by the gateway and supervisor, not a gateway import. */
export const SLACK_GATEWAY_NO_RESTART_EXIT_CODE = 78;
export const SLACK_FLEET_MEMBER_ENV = 'BOTMUX_SLACK_FLEET_MEMBER';

export function slackFleetMemberName(configId: string): string {
  if (!/^[0-9a-f]{64}$/.test(configId)) throw new Error('slack_invalid_config_id');
  return `slack-${configId.slice(0, 12)}`;
}

export function isSlackFleetMemberName(value: unknown): value is string {
  return typeof value === 'string' && /^slack-[0-9a-f]{12}$/.test(value);
}
