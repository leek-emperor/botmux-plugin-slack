import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { closeSync } from 'node:fs';
import {
  NativeGatewayCoreClient,
  NativeGatewayCoreIdentityError,
  NativeGatewayCoreReclaimError,
  NativeGatewayCoreUnavailableError,
  NativeGatewayManagedCoreSettingsError,
  nativeGatewayCoreLaunchFromEnv,
  startNativeGatewayManagedCore,
  type NativeGatewayCoreLaunch,
  type NativeGatewayCoreProofInput,
  type NativeGatewaySourceIdentity,
} from '@botmux-ai/native-gateway-sdk';
import { openRotatedAppendLog } from '../../../shared/log-rotate.js';
import type { FleetProcessIdentityRuntime } from '../../../shared/process-identity.js';
import {
  slackNativeCoreSettings,
  slackSecretEnvNames,
  type SlackManagedCoreConfig,
} from '../config/managed-core-env.js';
import {
  SLACK_MANAGED_CORE_KILL_WAIT_MS,
  SLACK_MANAGED_CORE_STOP_GRACE_MS,
} from '../config/gateway-budgets.js';
import { SlackCoreReclaimError } from './core-generation.js';
export type { SlackManagedCoreConfig } from '../config/managed-core-env.js';

export interface SlackManagedCoreHandle {
  stop(): Promise<void>;
  readonly pid: number;
  readonly credential: string;
  readonly url?: string;
  readonly coreClient?: NativeGatewayCoreClient;
  readonly identity?: NativeGatewaySourceIdentity;
}

export interface SlackManagedCoreOptions {
  onExit?: (code: number | null) => void;
  signal?: AbortSignal;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  killWaitMs?: number;
  proofTimeoutMs?: number;
  generation?: { file: string; configId: string; runtime?: FleetProcessIdentityRuntime };
  logFiles?: { out: string; err: string };
  prove?: (input: NativeGatewayCoreProofInput) => Promise<void>;
  portProbe?: (port: number) => Promise<void>;
}

export class SlackManagedCoreSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlackManagedCoreSettingsError';
  }
}

export function resolveSlackCoreEntry(env: NodeJS.ProcessEnv = process.env): NativeGatewayCoreLaunch {
  const launch = nativeGatewayCoreLaunchFromEnv(env);
  if (!launch) throw new SlackManagedCoreSettingsError('缺少 BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH 启动描述');
  return launch;
}

function openCoreLogs(logFiles: SlackManagedCoreOptions['logFiles']): { out?: number; err?: number } {
  if (!logFiles) return {};
  let out: number | undefined;
  try {
    out = openRotatedAppendLog(logFiles.out);
    const err = openRotatedAppendLog(logFiles.err);
    return { out, err };
  } catch {
    if (out !== undefined) {
      try { closeSync(out); } catch { /* best effort */ }
    }
    console.error('[slack] 无法打开 Slack Core 日志文件，Core 输出将被丢弃');
    return {};
  }
}

function translateStartError(error: unknown): Error {
  if (error instanceof SlackManagedCoreSettingsError || error instanceof SlackCoreReclaimError) return error;
  if (error instanceof NativeGatewayManagedCoreSettingsError) {
    return new SlackManagedCoreSettingsError(`托管 Slack Core 配置无效（${error.code}）`);
  }
  if (error instanceof NativeGatewayCoreReclaimError) {
    return new SlackCoreReclaimError(`Slack Core 代次恢复未确认（${error.code}），保留现场并拒绝接管`);
  }
  if (error instanceof NativeGatewayCoreIdentityError || error instanceof NativeGatewayCoreUnavailableError) {
    return new Error('slack_core_identity_unconfirmed');
  }
  if (error instanceof AggregateError && error.errors.length) return translateStartError(error.errors[0]);
  const code = error instanceof Error ? error.message : String(error);
  const messages: Record<string, string> = {
    native_gateway_core_port_unavailable: 'Slack Core 端口已占用或不可用',
    native_gateway_core_exited_before_ready: 'Slack Core 在就绪前退出',
    native_gateway_core_ready_timeout: 'Slack Core 就绪超时',
    native_gateway_core_start_aborted: 'Slack Core 启动已取消',
    native_gateway_core_stop_timeout: 'Slack Core 子进程未能退出',
    native_gateway_core_generation_not_recorded: '无法持久记录 Slack Core 的进程身份',
    native_gateway_core_child_error: '无法启动或停止 Slack Core 子进程',
    native_gateway_core_stdout_line_too_long: 'Slack Core 就绪输出无效',
    invalid_native_gateway_core_launch: 'Slack Core 启动描述无效',
  };
  return new Error(messages[code] ?? code);
}

export async function startSlackManagedCore(
  config: SlackManagedCoreConfig,
  options: SlackManagedCoreOptions = {},
): Promise<SlackManagedCoreHandle> {
  let settings: ReturnType<typeof slackNativeCoreSettings>;
  try { settings = slackNativeCoreSettings(config); }
  catch (error) { throw translateStartError(error); }
  if (!options.generation) throw new SlackManagedCoreSettingsError('缺少 Slack Core 代次记录配置');
  const launch = resolveSlackCoreEntry(options.env ?? process.env);
  const logs = openCoreLogs(options.logFiles);
  let logsClosed = false;
  const closeLogs = () => {
    if (logsClosed) return;
    logsClosed = true;
    for (const fd of [logs.out, logs.err]) {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* descriptor may already be closed */ }
      }
    }
  };
  let coreClient: NativeGatewayCoreClient | undefined;
  let identity: NativeGatewaySourceIdentity | undefined;
  try {
    const handle = await startNativeGatewayManagedCore(settings, launch, {
      ...(options.onExit ? {
        onExit: (code: number | null) => { closeLogs(); options.onExit!(code); },
      } : { onExit: () => closeLogs() }),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.spawn ? { spawn: options.spawn } : {}),
      ...(options.env ? { env: options.env } : {}),
      secretEnv: slackSecretEnvNames(config),
      ...(options.startupTimeoutMs !== undefined ? { startupTimeoutMs: options.startupTimeoutMs } : {}),
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? SLACK_MANAGED_CORE_STOP_GRACE_MS,
      killWaitMs: options.killWaitMs ?? SLACK_MANAGED_CORE_KILL_WAIT_MS,
      ...(options.proofTimeoutMs !== undefined ? { proofTimeoutMs: options.proofTimeoutMs } : {}),
      generation: {
        file: options.generation.file,
        configId: options.generation.configId,
        ...(options.generation.runtime ? { runtime: options.generation.runtime } : {}),
      },
      ...(logs.out !== undefined || logs.err !== undefined ? {
        logFds: { ...(logs.out !== undefined ? { out: logs.out } : {}), ...(logs.err !== undefined ? { err: logs.err } : {}) },
      } : {}),
      ...(options.portProbe ? { portProbe: options.portProbe } : {}),
      prove: options.prove ?? (async input => {
        coreClient = new NativeGatewayCoreClient({
          url: input.url,
          credential: input.credential,
          expectedPid: input.pid,
          expectedBotId: input.botId,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        identity = await coreClient.prove();
      }),
    });
    if (logs.err !== undefined) {
      try { closeSync(logs.err); } catch { /* best effort */ }
      logs.err = undefined;
    }
    return {
      pid: handle.pid,
      credential: handle.credential,
      url: handle.url,
      ...(coreClient ? { coreClient } : {}),
      ...(identity ? { identity } : {}),
      stop: async () => {
        try { await handle.stop(); }
        catch (error) { throw translateStartError(error); }
        finally { closeLogs(); }
      },
    };
  } catch (error) {
    closeLogs();
    throw translateStartError(error);
  }
}
