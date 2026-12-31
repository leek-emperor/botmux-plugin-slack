import {
  NativeGatewayCoreReclaimError,
  forgetNativeGatewayCoreGeneration,
  isNativeGatewayCoreOnlyCommandLine,
  nativeGatewayCoreGenerationFile,
  readNativeGatewayCoreGeneration,
  recordNativeGatewayCoreGeneration,
  reclaimNativeGatewayCoreGeneration,
  type NativeGatewayCoreGeneration,
} from '@botmux-ai/native-gateway-sdk';
import {
  fleetProcessIdentityRuntime,
  readProcessStartIdentity,
  type FleetProcessIdentityRuntime,
} from '../../../shared/process-identity.js';

export type SlackCoreGeneration = NativeGatewayCoreGeneration;

export class SlackCoreReclaimError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SlackCoreReclaimError';
  }
}

function translate(error: unknown): SlackCoreReclaimError {
  if (error instanceof SlackCoreReclaimError) return error;
  const code = error instanceof NativeGatewayCoreReclaimError
    ? error.code
    : 'native_gateway_core_reclaim_failed';
  return new SlackCoreReclaimError(`Slack Core 代次恢复未确认（${code}），保留现场并拒绝接管`);
}

export function slackCoreGenerationFile(botRoot: string, configId: string): string {
  try { return nativeGatewayCoreGenerationFile(botRoot, configId); }
  catch (error) { throw translate(error); }
}

export function readSlackCoreGeneration(file: string): SlackCoreGeneration | undefined {
  try { return readNativeGatewayCoreGeneration(file); }
  catch (error) { throw translate(error); }
}

export function recordSlackCoreGeneration(input: {
  file: string;
  configId: string;
  corePid: number;
  coreBotId: string;
  port: number;
  stateDir: string;
  runtime?: FleetProcessIdentityRuntime;
}): boolean {
  try {
    return recordNativeGatewayCoreGeneration(input) !== undefined;
  } catch {
    return false;
  }
}

export function forgetSlackCoreGeneration(file: string, corePid: number): void {
  try {
    const record = readNativeGatewayCoreGeneration(file);
    if (!record || record.core.pid !== corePid) return;
    forgetNativeGatewayCoreGeneration(file, record);
  } catch (error) {
    throw translate(error);
  }
}

export function isSlackCoreCommandLine(commandLine: string): boolean {
  return isNativeGatewayCoreOnlyCommandLine(commandLine);
}

export interface ReclaimSlackCoreOptions {
  file: string;
  configId: string;
  graceMs: number;
  killWaitMs: number;
  signal?: AbortSignal;
  runtime?: FleetProcessIdentityRuntime;
  readStartIdentity?: (pid: number) => string | undefined;
  pollMs?: number;
  log?: (line: string) => void;
}

export async function reclaimSlackCoreGeneration(
  options: ReclaimSlackCoreOptions,
): Promise<'none' | 'stale' | 'reclaimed'> {
  const base = options.runtime ?? fleetProcessIdentityRuntime;
  const runtime = options.readStartIdentity
    ? { ...base, readDescriptorIdentity: options.readStartIdentity }
    : base;
  try {
    return await reclaimNativeGatewayCoreGeneration({
      file: options.file,
      configId: options.configId,
      graceMs: options.graceMs,
      killWaitMs: options.killWaitMs,
      ...(options.signal ? { signal: options.signal } : {}),
      runtime,
      ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
      log: options.log ?? (line => console.error(`[slack] ${line}`)),
    });
  } catch (error) {
    throw translate(error);
  }
}

export const readSlackCoreDescriptorIdentity = readProcessStartIdentity;
