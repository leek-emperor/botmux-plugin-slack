import { randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../../shared/atomic-write.js';
import {
  fleetProcessIdentityRuntime,
  inspectFleetProcess,
  type FleetProcessIdentityRuntime,
} from '../../../shared/process-identity.js';
import type { SlackConnectionAction, SlackOperationDto } from '../contract/dashboard-dto.js';
import { ensureSlackPrivateDirectory, readSlackPrivateText, syncSlackDirectory } from './discovery.js';

export interface SlackOperationProcessIdentity {
  pid: number;
  processStart: string;
  pidNamespace?: string;
}
export type SlackOperationChildIdentity =
  | SlackOperationProcessIdentity
  | { pid: number; unverifiable: true };
export interface SlackOperationLeaseRecord {
  version: 1;
  leaseId: string;
  configId: string;
  action: SlackConnectionAction;
  startedAt: number;
  state: 'running' | 'unconfirmed';
  timedOutAt?: number;
  owner: SlackOperationProcessIdentity;
  child?: SlackOperationChildIdentity;
}
export type SlackOperationLeaseObservation =
  | { status: 'absent' }
  | { status: 'stale'; record: SlackOperationLeaseRecord }
  | { status: 'active'; record: SlackOperationLeaseRecord; operation: SlackOperationDto }
  | { status: 'unverifiable'; record?: SlackOperationLeaseRecord };

const ACTIONS = new Set<string>(['start', 'stop', 'restart']);

export function slackOperationLeasePath(botRoot: string): string {
  return join(botRoot, 'lifecycle-op.json');
}

function validIdentity(value: unknown): value is SlackOperationProcessIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return Number.isInteger(candidate.pid) && (candidate.pid as number) > 1
    && typeof candidate.processStart === 'string' && candidate.processStart.length > 0
    && (candidate.pidNamespace === undefined || (typeof candidate.pidNamespace === 'string' && candidate.pidNamespace.length > 0));
}

function validChildIdentity(value: unknown): value is SlackOperationChildIdentity {
  if (validIdentity(value)) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return Number.isInteger(candidate.pid) && (candidate.pid as number) > 1 && candidate.unverifiable === true;
}

function parseLease(text: string): SlackOperationLeaseRecord {
  const value = JSON.parse(text) as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
  if (
    value.version !== 1
    || typeof value.leaseId !== 'string' || !/^[a-f0-9]{32}$/.test(value.leaseId)
    || typeof value.configId !== 'string' || !/^[a-f0-9]{64}$/.test(value.configId)
    || typeof value.action !== 'string' || !ACTIONS.has(value.action)
    || typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt)
    || (value.state !== 'running' && value.state !== 'unconfirmed')
    || (value.timedOutAt !== undefined && (typeof value.timedOutAt !== 'number' || !Number.isFinite(value.timedOutAt)))
    || !validIdentity(value.owner)
    || (value.child !== undefined && !validChildIdentity(value.child))
  ) {
    throw new Error();
  }
  return value as unknown as SlackOperationLeaseRecord;
}

function readProcessIdentity(
  pid: number,
  runtime: FleetProcessIdentityRuntime,
): SlackOperationProcessIdentity | undefined {
  const inspector = pid === process.pid && !runtime.readIdentity(process.pid)
    ? fleetProcessIdentityRuntime
    : runtime;
  const processStart = inspector.readIdentity(pid);
  if (!processStart) return undefined;
  const pidNamespace = inspector.readPidNamespace(pid);
  return { pid, processStart, ...(pidNamespace ? { pidNamespace } : {}) };
}

function inspectIdentity(
  identity: SlackOperationProcessIdentity,
  runtime: FleetProcessIdentityRuntime,
): 'exact' | 'stale' | 'unverifiable' {
  const inspector = identity.pid === process.pid && !runtime.readIdentity(process.pid)
    ? fleetProcessIdentityRuntime
    : runtime;
  return inspectFleetProcess(identity.pid, identity.processStart, identity.pidNamespace, () => true, inspector).status;
}

export function readSlackOperationLease(file: string, root?: string): SlackOperationLeaseRecord | undefined {
  try {
    const text = readSlackPrivateText(file, root);
    if (text === undefined) return undefined;
    return parseLease(text);
  } catch {
    throw new Error('slack_operation_lease_unavailable');
  }
}

export function observeSlackOperationLease(
  file: string,
  root?: string,
  runtime: FleetProcessIdentityRuntime = fleetProcessIdentityRuntime,
): SlackOperationLeaseObservation {
  let record: SlackOperationLeaseRecord | undefined;
  try {
    record = readSlackOperationLease(file, root);
  } catch {
    return { status: 'unverifiable' };
  }
  if (!record) return { status: 'absent' };
  const ownerStatus = inspectIdentity(record.owner, runtime);
  const childStatus = record.child
    ? ('unverifiable' in record.child ? 'unverifiable' : inspectIdentity(record.child, runtime))
    : undefined;
  if (childStatus === 'exact') {
    const state = ownerStatus === 'exact' ? record.state : 'unconfirmed';
    const timedOutAt = state === 'unconfirmed' ? (record.timedOutAt ?? record.startedAt) : record.timedOutAt;
    return {
      status: 'active',
      record,
      operation: {
        action: record.action,
        startedAt: record.startedAt,
        state,
        ...(timedOutAt !== undefined ? { timedOutAt } : {}),
      },
    };
  }
  if (ownerStatus === 'exact') {
    return {
      status: 'active',
      record,
      operation: {
        action: record.action,
        startedAt: record.startedAt,
        state: record.state,
        ...(record.timedOutAt !== undefined ? { timedOutAt: record.timedOutAt } : {}),
      },
    };
  }
  if (ownerStatus === 'unverifiable' || childStatus === 'unverifiable' || !record.child) {
    return { status: 'unverifiable', record };
  }
  return { status: 'stale', record };
}

function writeExclusiveLease(file: string, content: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeSync(fd, content, 0, 'utf8');
    fsyncSync(fd);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function acquireSlackOperationLease(input: {
  file: string;
  root?: string;
  configId: string;
  action: SlackConnectionAction;
  startedAt: number;
  runtime?: FleetProcessIdentityRuntime;
}): { acquired: true; record: SlackOperationLeaseRecord } | { acquired: false } {
  const runtime = input.runtime ?? fleetProcessIdentityRuntime;
  const owner = readProcessIdentity(process.pid, runtime);
  if (!owner) throw new Error('slack_operation_lease_unavailable');
  ensureSlackPrivateDirectory(dirname(input.file), input.root);
  const record: SlackOperationLeaseRecord = {
    version: 1,
    leaseId: randomBytes(16).toString('hex'),
    configId: input.configId,
    action: input.action,
    startedAt: input.startedAt,
    state: 'running',
    owner,
  };
  const payload = JSON.stringify(record);
  if (writeExclusiveLease(input.file, payload)) {
    syncSlackDirectory(dirname(input.file));
    return { acquired: true, record };
  }
  const observed = observeSlackOperationLease(input.file, input.root, runtime);
  if (observed.status === 'active' || observed.status === 'unverifiable') {
    return { acquired: false };
  }
  if (observed.status === 'stale') {
    try {
      const current = readSlackOperationLease(input.file, input.root);
      if (current && current.leaseId === observed.record.leaseId) {
        unlinkSync(input.file);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { acquired: false };
    }
  }
  if (writeExclusiveLease(input.file, payload)) {
    syncSlackDirectory(dirname(input.file));
    return { acquired: true, record };
  }
  return { acquired: false };
}

export function updateSlackOperationLease(
  file: string,
  leaseId: string,
  update: (current: SlackOperationLeaseRecord) => SlackOperationLeaseRecord,
  root?: string,
): boolean {
  let current: SlackOperationLeaseRecord | undefined;
  try {
    current = readSlackOperationLease(file, root);
  } catch {
    return false;
  }
  if (!current || current.leaseId !== leaseId) return false;
  const next = update(current);
  ensureSlackPrivateDirectory(dirname(file), root);
  atomicWriteFileSync(file, JSON.stringify(next), { mode: 0o600, durable: true, followTargetSymlink: false });
  return true;
}

export function attachSlackOperationLeaseChild(
  file: string,
  leaseId: string,
  childPid: number,
  root?: string,
  runtime: FleetProcessIdentityRuntime = fleetProcessIdentityRuntime,
  now = Date.now(),
): boolean {
  const child = readProcessIdentity(childPid, runtime);
  if (child) {
    return updateSlackOperationLease(file, leaseId, current => ({ ...current, child }), root);
  }
  updateSlackOperationLease(file, leaseId, current => ({
    ...current,
    state: 'unconfirmed',
    timedOutAt: current.timedOutAt ?? now,
    child: { pid: childPid, unverifiable: true },
  }), root);
  return false;
}

export function releaseSlackOperationLease(file: string, leaseId: string, root?: string): boolean {
  let current: SlackOperationLeaseRecord | undefined;
  try {
    current = readSlackOperationLease(file, root);
  } catch {
    return false;
  }
  if (!current || current.leaseId !== leaseId) return false;
  try {
    unlinkSync(file);
    syncSlackDirectory(dirname(file));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    return false;
  }
}
