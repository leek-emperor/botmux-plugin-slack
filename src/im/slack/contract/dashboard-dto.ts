/** Wire-only types. Browser imports must be type-only; no server dependencies. */
export type SlackConnectionAction = 'start' | 'stop' | 'restart';
export type SlackRestartState = 'none' | 'required' | 'unknown';
export type SlackGatewayState = 'starting' | 'running' | 'stopping' | 'stopped' | 'unknown';
export type SlackConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'unknown';
export type SlackOwnership = 'fleet' | 'external' | 'none' | 'unknown';
export type SlackGroupSessionMode = 'per_thread' | 'per_user' | 'shared';
export type SlackSessionBackend = 'hc' | 'pty' | 'tmux';
export type SlackNotice =
  | 'sandbox_readonly' | 'registry_unavailable' | 'desired_state_unavailable'
  | 'no_connection_evidence' | 'stop_pending' | 'external_instance' | 'evidence_unavailable';

export interface SlackOperationDto {
  action: SlackConnectionAction;
  startedAt: number;
  state: 'running' | 'unconfirmed';
  timedOutAt?: number;
}

export interface SlackConnectionDto {
  id: string;
  label: string;
  teamIdHint: string;
  botUserIdHint: string;
  allowedUserCount: number;
  adminCount: number;
  configuration: 'ready' | 'invalid';
  gateway: SlackGatewayState;
  connection: SlackConnectionState;
  ownership: SlackOwnership;
  canStart: boolean;
  canStop: boolean;
  canRestart: boolean;
  restartState: SlackRestartState;
  desired?: 'running' | 'stopped';
  notRunning?: {
    cause: 'fleet_down' | 'not_in_fleet' | 'restarting' | 'errored' | 'stopped' | 'exited';
    exitCode?: number | null;
  };
  notice?: SlackNotice;
  operation?: SlackOperationDto;
  lastFailure?: { action: SlackConnectionAction; reason: string; message: string; at: number };
  lastRuntimeReason?: string;
  message?: string;
}

export interface SlackConfigViewDto {
  id: string;
  revision: string;
  displayName: string;
  cli: string;
  backend: SlackSessionBackend;
  model: string;
  workingDirectory: string;
  groupSessionMode: SlackGroupSessionMode;
  hideLocalAddresses: boolean;
  allowedUsers: string[];
  admins: string[];
  teamIdHint: string;
  botUserIdHint: string;
  managedCorePort: number;
  credentialSource: 'file' | 'env';
  appTokenEnvName?: string;
  botTokenEnvName?: string;
  availableClis: string[];
  availableBackends: SlackSessionBackend[];
  requiresRestartFields: string[];
}

export interface SlackConfigPatchDto {
  revision: string;
  displayName?: string;
  cli?: string;
  backend?: SlackSessionBackend;
  model?: string;
  workingDirectory?: string;
  groupSessionMode?: SlackGroupSessionMode;
  hideLocalAddresses?: boolean;
  allowedUsers?: string[];
}

export type SlackConfigPatchResultDto = SlackConfigViewDto & {
  restartFieldsChanged: boolean;
  restartState: SlackRestartState;
};

export type SlackLogSource = 'gateway' | 'core';

export interface SlackLogStreamDto {
  status: 'ok' | 'missing' | 'unreadable';
  text: string;
  truncated: boolean;
}

export interface SlackLogsDto {
  id: string;
  source: SlackLogSource;
  lines: number;
  streams: { out: SlackLogStreamDto; err: SlackLogStreamDto };
  sandboxHint: boolean;
}
