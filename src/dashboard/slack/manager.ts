import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type {
  SlackConnectionAction,
  SlackConnectionDto,
  SlackOperationDto,
} from '../../im/slack/contract/dashboard-dto.js';
import type { SlackRuntimeRecord } from '../../im/slack/config/runtime.js';
import { readSlackDesiredStates } from '../../im/slack/config/fleet-desired-state.js';
import { readSlackConfiguration } from '../../im/slack/config/store.js';
import { readSlackRuntime } from '../../im/slack/config/runtime.js';
import {
  acquireSlackOperationLease,
  attachSlackOperationLeaseChild,
  observeSlackOperationLease,
  releaseSlackOperationLease,
  slackOperationLeasePath,
  updateSlackOperationLease,
} from '../../im/slack/config/operation-lease.js';
import { slackRestartSettingsFingerprint } from '../../im/slack/contract/runtime-config.js';
import {
  inspectSlackRuntimeEvidence,
  nativeGatewayProcessRuntime,
  observeSlackGatewayLock,
  type NativeGatewayProcessRuntime,
} from '../../plugin/slack/process-evidence.js';
import {
  deriveSlackConnectionState,
  unknownSlackState,
  type SlackControllerMemberRow,
  type SlackEvidence,
  type SlackSandboxContext,
} from './connection-state.js';
import { slackError, slackRegistry, type RegisteredSlackConnection } from './config.js';
import type { SlackLifecycleHooks, SlackLifecycleOutcome } from './lifecycle-cli.js';

export interface SlackHostObservation {
  supervisor: 'live' | 'down' | 'unverifiable';
  member?: { row: SlackControllerMemberRow; process: SlackEvidence };
  lock: SlackEvidence;
  waitingForLegacy: boolean;
  retryScheduled: boolean;
}

export interface SlackDashboardHost {
  inspectRuntime?(record: SlackRuntimeRecord, entry: RegisteredSlackConnection): SlackEvidence;
  observe(input: {
    entry: RegisteredSlackConnection;
    runtime?: SlackRuntimeRecord;
    runtimeProcess: SlackEvidence;
  }): SlackHostObservation;
}

export interface SlackDashboardManagerOptions {
  root?: string;
  sandbox?: () => SlackSandboxContext;
  runtime?: NativeGatewayProcessRuntime;
  host?: SlackDashboardHost;
  now?: () => number;
  releaseLease?: typeof releaseSlackOperationLease;
  runLifecycle?: (
    action: SlackConnectionAction,
    id: string,
    hooks: SlackLifecycleHooks,
    root: string,
  ) => Promise<SlackLifecycleOutcome>;
}

interface Failure extends NonNullable<SlackConnectionDto['lastFailure']> {
  fingerprint?: string;
  configFingerprint?: string;
}

interface PendingRelease {
  leaseId: string;
  operation: SlackOperationDto;
}

function fingerprint(row: SlackConnectionDto): string {
  const { operation: _operation, lastFailure: _failure, ...state } = row;
  return JSON.stringify(state);
}

function configFingerprint(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function evidenceUnavailable(row: SlackConnectionDto): boolean {
  return row.gateway === 'unknown';
}

const defaultSandbox = (): SlackSandboxContext => ({ inSandbox: false, hostProcessesHidden: false });
const unavailableOutcome = (): SlackLifecycleOutcome => ({
  ok: false,
  reason: 'controller_unavailable',
  message: '生命周期控制器不可用。',
});

export class SlackDashboardManager {
  private readonly operations = new Map<string, SlackOperationDto>();
  private readonly completions = new Map<string, Promise<SlackLifecycleOutcome>>();
  private readonly failures = new Map<string, Failure>();
  private readonly configRevisions = new Map<string, string>();
  private readonly pendingReleases = new Map<string, PendingRelease>();

  constructor(private readonly options: SlackDashboardManagerOptions = {}) {}

  private context(): SlackSandboxContext { return (this.options.sandbox ?? defaultSandbox)(); }
  private now(): number { return (this.options.now ?? Date.now)(); }
  private runtime(): NativeGatewayProcessRuntime { return this.options.runtime ?? nativeGatewayProcessRuntime; }
  private releaseLease(file: string, leaseId: string, root: string): boolean {
    return (this.options.releaseLease ?? releaseSlackOperationLease)(file, leaseId, root);
  }

  private rows(): SlackConnectionDto[] {
    const { root, entries } = slackRegistry(this.options.root);
    if (!entries.length) return [];
    const sandbox = this.context();
    let desired: ReturnType<typeof readSlackDesiredStates> | undefined;
    try { desired = readSlackDesiredStates(root); } catch { /* invalid intent remains unknown */ }

    return entries.map(entry => {
      let config;
      try {
        const snapshot = readSlackConfiguration(entry.file, root);
        config = snapshot.config;
        this.configRevisions.set(entry.id, configFingerprint(snapshot.raw));
      } catch {
        this.configRevisions.delete(entry.id);
      }
      let row: SlackConnectionDto = {
        id: entry.id,
        label: config?.displayName ?? 'Slack',
        teamIdHint: config ? `…${config.teamId.slice(-6)}` : '—',
        botUserIdHint: config ? `…${config.botUserId.slice(-6)}` : '—',
        allowedUserCount: config?.allowedUsers.length ?? 0,
        adminCount: config?.admins.length ?? 0,
        configuration: config ? 'ready' : 'invalid',
        ...unknownSlackState(),
      };
      if (config && sandbox.hostProcessesHidden) {
        row = { ...row, ...unknownSlackState('sandbox_readonly') };
      } else if (config) {
        let runtime: { status: 'ok'; record?: SlackRuntimeRecord; process: SlackEvidence } | { status: 'unavailable' };
        try {
          const record = readSlackRuntime(join(entry.botRoot, 'runtime.json'), root);
          const process = record
            ? this.options.host?.inspectRuntime
              ? this.options.host.inspectRuntime(record, entry)
              : inspectSlackRuntimeEvidence(record, this.runtime())
            : 'stale';
          runtime = { status: 'ok', record, process };
        } catch {
          runtime = { status: 'unavailable' };
        }
        let observed: SlackHostObservation;
        try {
          observed = this.options.host?.observe({
            entry,
            runtime: runtime.status === 'ok' ? runtime.record : undefined,
            runtimeProcess: runtime.status === 'ok' ? runtime.process : 'unverifiable',
          }) ?? {
            supervisor: 'down',
            lock: observeSlackGatewayLock(entry.botRoot, root, this.runtime()),
            waitingForLegacy: runtime.status === 'ok' && runtime.process !== 'stale',
            retryScheduled: false,
          };
        } catch {
          observed = {
            supervisor: 'unverifiable',
            lock: 'unverifiable',
            waitingForLegacy: false,
            retryScheduled: false,
          };
        }
        row = {
          ...row,
          ...deriveSlackConnectionState({
            id: entry.id,
            sandbox,
            supervisor: observed.supervisor,
            member: observed.member,
            runtime,
            lock: observed.lock,
            desired: desired ? { status: 'ok', value: desired[entry.id]?.desired } : { status: 'unavailable' },
            settingsFingerprint: slackRestartSettingsFingerprint(config),
            waitingForLegacy: observed.waitingForLegacy,
            retryScheduled: observed.retryScheduled,
          }),
        };
      }
      if (sandbox.inSandbox) {
        row = { ...row, notice: 'sandbox_readonly', canStart: false, canStop: false, canRestart: false };
      }
      const failure = this.failures.get(entry.id);
      if (failure) {
        if (failure.reason === 'fleet_down' && row.notRunning?.cause === 'fleet_down') {
          this.failures.delete(entry.id);
        } else if (failure.fingerprint === undefined) {
          if (evidenceUnavailable(row)) {
            // wait for verifiable evidence
          } else if (
            failure.configFingerprint !== undefined
            && this.configRevisions.has(entry.id)
            && failure.configFingerprint !== this.configRevisions.get(entry.id)
          ) {
            this.failures.delete(entry.id);
          } else {
            failure.fingerprint = fingerprint(row);
          }
        } else if (!evidenceUnavailable(row) && failure.fingerprint !== fingerprint(row)) {
          this.failures.delete(entry.id);
        }
      }
      const shown = this.failures.get(entry.id);
      if (shown) {
        const { fingerprint: _fp, configFingerprint: _cfg, ...view } = shown;
        row.lastFailure = view;
      }
      const operation = this.operations.get(entry.id);
      if (operation) {
        row = { ...row, operation: { ...operation }, canStart: false, canStop: false, canRestart: false };
      } else if (!sandbox.hostProcessesHidden) {
        const pending = this.pendingReleases.get(entry.id);
        const observed = observeSlackOperationLease(slackOperationLeasePath(entry.botRoot), root, this.runtime());
        let settledOperation: SlackOperationDto | undefined;
        let releasedPending = false;
        if (pending) {
          let safelyReleased = observed.status === 'absent'
            || (!!observed.record && observed.record.leaseId !== pending.leaseId);
          if (
            !safelyReleased
            && observed.status !== 'absent'
            && observed.record?.leaseId === pending.leaseId
            && (observed.status === 'active' || observed.status === 'stale')
          ) {
            safelyReleased = this.releaseLease(slackOperationLeasePath(entry.botRoot), pending.leaseId, root);
          }
          if (safelyReleased) {
            this.pendingReleases.delete(entry.id);
            releasedPending = true;
          } else {
            settledOperation = { ...pending.operation, state: 'unconfirmed' };
          }
        }
        if (settledOperation) {
          row = { ...row, operation: settledOperation, canStart: false, canStop: false, canRestart: false };
        } else if (!releasedPending && observed.status === 'active') {
          row = { ...row, operation: { ...observed.operation }, canStart: false, canStop: false, canRestart: false };
        } else if (!releasedPending && observed.status === 'unverifiable') {
          const fallbackOp = observed.record
            ? {
                action: observed.record.action,
                startedAt: observed.record.startedAt,
                state: 'unconfirmed' as const,
                timedOutAt: observed.record.timedOutAt ?? observed.record.startedAt,
              }
            : undefined;
          row = {
            ...row,
            ...(fallbackOp ? { operation: fallbackOp } : { notice: row.notice ?? 'evidence_unavailable' }),
            canStart: false,
            canStop: false,
            canRestart: false,
          };
        }
      }
      return row;
    });
  }

  list(): SlackConnectionDto[] { return this.rows(); }
  connection(id: string): SlackConnectionDto | undefined { return this.rows().find(row => row.id === id); }

  begin(action: SlackConnectionAction, id: string): SlackConnectionDto {
    if (this.context().inSandbox) return slackError(409, 'slack_host_required');
    if (this.operations.has(id)) return slackError(409, 'slack_operation_in_progress');
    const registry = slackRegistry(this.options.root);
    const entry = registry.entries.find(item => item.id === id);
    const row = this.connection(id);
    if (!row || !entry) return slackError(404, 'slack_connection_not_found');
    if (row.configuration !== 'ready') return slackError(409, 'slack_configuration_invalid');
    const root = registry.root;
    const processes = this.runtime();
    const leaseFile = slackOperationLeasePath(entry.botRoot);
    const existingLease = observeSlackOperationLease(leaseFile, root, processes);
    if (row.operation || existingLease.status === 'active' || existingLease.status === 'unverifiable') {
      return slackError(409, 'slack_operation_in_progress');
    }
    const joinAutomaticStart = action === 'start'
      && row.desired === 'running'
      && row.ownership === 'fleet'
      && (row.gateway === 'running' || row.gateway === 'starting')
      && !row.operation;
    const allowed = action === 'start'
      ? row.canStart || joinAutomaticStart
      : action === 'stop' ? row.canStop : row.canRestart;
    if (!allowed) return slackError(409, 'slack_gateway_not_owned_or_unknown');
    const startedAt = this.now();
    let leaseId: string;
    try {
      const acquired = acquireSlackOperationLease({
        file: leaseFile,
        root,
        configId: id,
        action,
        startedAt,
        runtime: processes,
      });
      if (!acquired.acquired) return slackError(409, 'slack_operation_in_progress');
      leaseId = acquired.record.leaseId;
    } catch {
      return slackError(409, 'slack_operation_in_progress');
    }
    const beforeConfig = this.configRevisions.get(id);
    const op: SlackOperationDto = { action, startedAt, state: 'running' };
    this.operations.set(id, op);
    this.failures.delete(id);
    const hooks: SlackLifecycleHooks = {
      onSpawn: pid => {
        if (this.operations.get(id) !== op) return;
        let bound = false;
        try { bound = attachSlackOperationLeaseChild(leaseFile, leaseId, pid, root, processes, this.now()); }
        catch { bound = false; }
        if (!bound) {
          op.state = 'unconfirmed';
          op.timedOutAt ??= this.now();
        }
      },
      onUnconfirmed: () => {
        if (this.operations.get(id) !== op) return;
        op.state = 'unconfirmed';
        op.timedOutAt ??= this.now();
        try {
          updateSlackOperationLease(leaseFile, leaseId, current => ({
            ...current,
            state: 'unconfirmed',
            timedOutAt: op.timedOutAt,
          }), root);
        } catch { /* retain in-memory slot and persistent lease */ }
      },
    };
    const settled = (async () => {
      let outcome: SlackLifecycleOutcome;
      try {
        outcome = await (this.options.runLifecycle
          ? this.options.runLifecycle(action, id, hooks, root)
          : unavailableOutcome());
      } catch {
        outcome = unavailableOutcome();
      }
      if (this.operations.get(id) !== op) return outcome;
      if (!this.releaseLease(leaseFile, leaseId, root)) {
        op.state = 'unconfirmed';
        op.timedOutAt ??= this.now();
        this.operations.delete(id);
        this.pendingReleases.set(id, { leaseId, operation: { ...op } });
        return { ok: false, reason: 'unconfirmed', message: '生命周期租约未确认释放。' };
      }
      this.pendingReleases.delete(id);
      this.operations.delete(id);
      if (!outcome.ok) {
        let current: SlackConnectionDto | undefined;
        try { current = this.connection(id); } catch { /* preserve failure until readable */ }
        if (outcome.reason === 'fleet_down' && current?.notRunning?.cause === 'fleet_down') return outcome;
        this.failures.set(id, {
          action,
          reason: outcome.reason ?? 'controller_unavailable',
          message: '生命周期操作未确认，请检查连接状态与日志。',
          at: this.now(),
          fingerprint: current && !evidenceUnavailable(current) ? fingerprint(current) : undefined,
          configFingerprint: beforeConfig,
        });
      }
      return outcome;
    })();
    this.completions.set(id, settled);
    const clear = () => { if (this.completions.get(id) === settled) this.completions.delete(id); };
    void settled.then(clear, clear);
    void settled.catch(() => hooks.onUnconfirmed());
    const { lastFailure: _cleared, ...cleanRow } = row;
    return { ...cleanRow, operation: { ...op }, canStart: false, canStop: false, canRestart: false };
  }

  async perform(
    action: SlackConnectionAction,
    id: string,
  ): Promise<{ connection: SlackConnectionDto; result: SlackLifecycleOutcome }> {
    const accepted = this.begin(action, id);
    const completion = this.completions.get(id);
    const result = completion ? await completion : unavailableOutcome();
    let connection: SlackConnectionDto;
    try {
      connection = this.connection(id) ?? accepted;
    } catch {
      const { operation: _op, lastFailure: _fail, ...identity } = accepted;
      connection = { ...identity, ...unknownSlackState() };
    }
    return { connection, result };
  }
}
