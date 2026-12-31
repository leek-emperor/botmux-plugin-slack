import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../shared/atomic-write.js';
import { rotateLogIfNeeded } from '../shared/log-rotate.js';
import {
  inspectNativeGatewayProcess,
  signalAttestedNativeGatewayProcess,
  type NativeGatewayProcessAttestation,
} from '../shared/process-identity.js';
import {
  SLACK_GATEWAY_NO_RESTART_EXIT_CODE,
  slackFleetMemberName,
} from '../im/slack/contract/fleet-member.js';
import {
  ensureSlackPrivateDirectory,
  readSlackPrivateText,
  slackRoot,
} from '../im/slack/config/discovery.js';
import { readSlackConfiguration } from '../im/slack/config/store.js';
import {
  readSlackDesiredStates,
  setSlackDesiredState,
} from '../im/slack/config/fleet-desired-state.js';
import { readSlackRuntime, type SlackRuntimeRecord } from '../im/slack/config/runtime.js';
import type { SlackConnectionAction } from '../im/slack/contract/dashboard-dto.js';
import { slackRegistry, type RegisteredSlackConnection } from '../dashboard/slack/config.js';
import type { SlackDashboardHost, SlackHostObservation } from '../dashboard/slack/manager.js';
import type { SlackEvidence } from '../dashboard/slack/connection-state.js';
import type { SlackLifecycleHooks } from '../dashboard/slack/lifecycle-cli.js';
import {
  SLACK_CONTROLLER_MARKER_ENV,
  type SlackLifecycleOutcome,
} from '../plugin/slack/controller-contract.js';
import {
  inspectSlackRuntimeEvidence,
  nativeGatewayProcessRuntime,
  observeSlackGatewayLock,
  type NativeGatewayProcessRuntime,
} from '../plugin/slack/process-evidence.js';

interface GatewayBirth {
  pid: number;
  processStart: string;
  pidNamespace?: string;
  commandLine: string;
}

interface ControllerState {
  version: 1;
  configId: string;
  generationId?: string;
  gateway?: GatewayBirth;
  spawnedAt?: number;
  restarts: number;
  lastExitCode?: number | null;
  lastExitSignal?: string;
  lastExitAt?: number;
  nextAttemptAt?: number;
  requiresExplicitStart?: boolean;
}

interface OwnedChild {
  child: ChildProcess;
  generationId: string;
  attestation: NativeGatewayProcessAttestation;
}

interface UnattestedChild {
  child: ChildProcess;
  pid: number;
  exited: boolean;
  exitPromise: Promise<void>;
}

export interface SlackProcessRegistryOptions {
  root?: string;
  env?: NodeJS.ProcessEnv;
  runnerFile: string;
  execPath?: string;
  runtime?: NativeGatewayProcessRuntime;
  now?: () => number;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  sleep?: (ms: number) => Promise<void>;
  schedule?: (callback: () => void, delayMs: number) => () => void;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  killWaitMs?: number;
  pollMs?: number;
  initialRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  stableRunMs?: number;
}

const permanentRuntimeReasons = new Set(['configuration_or_state_unavailable']);
const success = (message: string): SlackLifecycleOutcome => ({ ok: true, message });
const failure = (reason: string): SlackLifecycleOutcome => ({
  ok: false,
  reason,
  message: '生命周期操作未确认，请检查连接状态与日志。',
});

const defaultSleep = (ms: number) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

const defaultSchedule = (callback: () => void, delayMs: number) => {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
};

function statePath(entry: RegisteredSlackConnection): string {
  return join(entry.botRoot, 'controller-runtime.json');
}

function validBirth(value: unknown): value is GatewayBirth {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Number.isSafeInteger(row.pid)
    && (row.pid as number) > 1
    && typeof row.processStart === 'string'
    && !!row.processStart
    && typeof row.commandLine === 'string'
    && !!row.commandLine
    && (row.pidNamespace === undefined || (typeof row.pidNamespace === 'string' && !!row.pidNamespace));
}

function parseState(raw: string | undefined, configId: string): ControllerState | undefined {
  if (raw === undefined) return undefined;
  const value = JSON.parse(raw) as Record<string, unknown>;
  if (
    !value
    || typeof value !== 'object'
    || Array.isArray(value)
    || value.version !== 1
    || value.configId !== configId
    || !Number.isSafeInteger(value.restarts)
    || (value.restarts as number) < 0
    || (value.generationId !== undefined
      && (typeof value.generationId !== 'string' || !/^[a-f0-9]{32}$/.test(value.generationId)))
    || (value.requiresExplicitStart !== undefined && typeof value.requiresExplicitStart !== 'boolean')
    || (value.gateway !== undefined && !validBirth(value.gateway))
    || (!!value.generationId !== !!value.gateway)
    || (value.spawnedAt !== undefined && !Number.isFinite(value.spawnedAt))
    || (value.lastExitCode !== undefined && value.lastExitCode !== null && !Number.isInteger(value.lastExitCode))
    || (value.lastExitSignal !== undefined && typeof value.lastExitSignal !== 'string')
    || (value.lastExitAt !== undefined && !Number.isFinite(value.lastExitAt))
    || (value.nextAttemptAt !== undefined && !Number.isFinite(value.nextAttemptAt))
  ) {
    throw new Error();
  }
  return value as unknown as ControllerState;
}

function openGatewayLogs(entry: RegisteredSlackConnection, root: string): { out: number; err: number } {
  const directory = join(root, 'logs');
  ensureSlackPrivateDirectory(directory, root);
  const base = join(directory, slackFleetMemberName(entry.id));
  const files = { out: `${base}-out.log`, err: `${base}-err.log` };
  const opened: number[] = [];
  try {
    for (const file of [files.out, files.err]) {
      rotateLogIfNeeded(file);
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
      const stat = fstatSync(fd);
      if (
        !stat.isFile()
        || stat.nlink !== 1
        || (stat.mode & 0o777) !== 0o600
        || (process.getuid && stat.uid !== process.getuid())
      ) {
        closeSync(fd);
        throw new Error('slack_log_open_failed');
      }
      opened.push(fd);
    }
    return { out: opened[0]!, err: opened[1]! };
  } catch (error) {
    for (const fd of opened) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    throw error;
  }
}

export class SlackProcessRegistry implements SlackDashboardHost {
  readonly root: string;
  private readonly runtime: NativeGatewayProcessRuntime;
  private readonly children = new Map<string, OwnedChild>();
  private readonly unattestedChildren = new Set<UnattestedChild>();
  private readonly starts = new Map<string, Promise<SlackLifecycleOutcome>>();
  private readonly startHooks = new Map<string, Set<SlackLifecycleHooks>>();
  private readonly adopted = new Map<string, string>();
  private readonly directGenerations = new Set<string>();
  private readonly stops = new Map<string, Promise<SlackLifecycleOutcome>>();
  private readonly stoppingGenerations = new Set<string>();
  private readonly retries = new Map<string, () => void>();
  private readonly known = new Set<string>();
  private draining = false;
  private reconciling?: Promise<void>;

  constructor(private readonly options: SlackProcessRegistryOptions) {
    this.root = slackRoot({ ...options.env, BOTMUX_SLACK_ROOT: options.root ?? options.env?.BOTMUX_SLACK_ROOT });
    this.runtime = options.runtime ?? nativeGatewayProcessRuntime;
  }

  private now(): number { return (this.options.now ?? Date.now)(); }
  private sleep(ms: number): Promise<void> { return (this.options.sleep ?? defaultSleep)(ms); }

  private readState(entry: RegisteredSlackConnection): ControllerState | undefined {
    return parseState(readSlackPrivateText(statePath(entry), this.root), entry.id);
  }

  private writeState(entry: RegisteredSlackConnection, state: ControllerState): void {
    ensureSlackPrivateDirectory(dirname(statePath(entry)), this.root);
    atomicWriteFileSync(statePath(entry), JSON.stringify(state), {
      mode: 0o600,
      durable: true,
      followTargetSymlink: false,
    });
  }

  private inspect(state: ControllerState | undefined) {
    if (!state?.gateway || !state.generationId) return { status: 'stale' as const };
    if (this.runtime.isZombie(state.gateway.pid)) return { status: 'stale' as const };
    const inspected = inspectNativeGatewayProcess(
      state.gateway,
      command => command === state.gateway!.commandLine,
      this.runtime,
      true,
    );
    if (inspected.status === 'exact' && this.runtime.isZombie(state.gateway.pid)) return { status: 'stale' as const };
    return inspected;
  }

  private cancelRetry(id: string): void {
    this.retries.get(id)?.();
    this.retries.delete(id);
  }

  private scheduleRetry(entry: RegisteredSlackConnection, state: ControllerState): void {
    if (state.nextAttemptAt === undefined || this.draining || this.retries.has(entry.id)) return;
    const delay = Math.max(0, state.nextAttemptAt - this.now());
    const cancel = (this.options.schedule ?? defaultSchedule)(() => {
      if (this.retries.get(entry.id) !== cancel) return;
      this.retries.delete(entry.id);
      void this.reconcile().catch(() => {});
    }, delay);
    this.retries.set(entry.id, cancel);
  }

  private retryDelay(restarts: number): number {
    const initial = this.options.initialRetryDelayMs ?? 2_000;
    const maximum = this.options.maxRetryDelayMs ?? 60_000;
    return Math.min(maximum, initial * 2 ** Math.min(20, Math.max(0, restarts - 1)));
  }

  private nextRetry(entry: RegisteredSlackConnection, previous: ControllerState | undefined): ControllerState {
    const now = this.now();
    const stable = previous?.spawnedAt !== undefined && now - previous.spawnedAt >= (this.options.stableRunMs ?? 300_000);
    const restarts = stable ? 1 : (previous?.restarts ?? 0) + 1;
    return {
      version: 1,
      configId: entry.id,
      restarts,
      ...(previous?.generationId ? { generationId: previous.generationId } : {}),
      ...(previous?.gateway ? { gateway: previous.gateway } : {}),
      ...(previous?.spawnedAt !== undefined ? { spawnedAt: previous.spawnedAt } : {}),
      ...(previous?.lastExitCode !== undefined ? { lastExitCode: previous.lastExitCode } : {}),
      ...(previous?.lastExitSignal ? { lastExitSignal: previous.lastExitSignal } : {}),
      ...(previous?.requiresExplicitStart ? { requiresExplicitStart: true } : {}),
      lastExitAt: now,
      nextAttemptAt: now + this.retryDelay(restarts),
    };
  }

  observe(input: {
    entry: RegisteredSlackConnection;
    runtime?: SlackRuntimeRecord;
    runtimeProcess: SlackEvidence;
  }): SlackHostObservation {
    let state: ControllerState | undefined;
    try {
      state = this.readState(input.entry);
    } catch {
      return {
        supervisor: 'unverifiable',
        lock: 'unverifiable',
        waitingForLegacy: false,
        retryScheduled: false,
      };
    }
    const inspected = this.inspect(state);
    const ownLive = inspected.status === 'exact';
    const lock = observeSlackGatewayLock(input.entry.botRoot, this.root, this.runtime);
    const waitingForLegacy = !ownLive && (input.runtimeProcess !== 'stale' || lock !== 'stale');
    const lastExitCode = state?.lastExitCode;
    return {
      supervisor: 'live',
      ...(state ? {
        member: {
          row: {
            pid: state.gateway?.pid ?? 0,
            processStart: state.gateway?.processStart ?? '',
            status: ownLive
              ? input.runtime?.phase === 'stopping' ? 'stopping' : 'online'
              : lastExitCode === SLACK_GATEWAY_NO_RESTART_EXIT_CODE || input.runtime?.phase === 'failed'
                ? 'errored'
                : state.nextAttemptAt !== undefined ? 'launching' : 'stopped',
            ...(lastExitCode !== undefined ? { lastExitCode } : {}),
          },
          process: inspected.status,
        },
      } : {}),
      lock,
      waitingForLegacy,
      retryScheduled: state?.nextAttemptAt !== undefined,
    };
  }

  reconcile(): Promise<void> {
    if (this.reconciling) return this.reconciling;
    const task = this.reconcileNow();
    this.reconciling = task;
    const clear = () => { if (this.reconciling === task) this.reconciling = undefined; };
    void task.then(clear, clear);
    return task;
  }

  private async reconcileNow(): Promise<void> {
    if (this.draining) return;
    let registry: ReturnType<typeof slackRegistry>;
    let desired: ReturnType<typeof readSlackDesiredStates>;
    try {
      registry = slackRegistry(this.root);
      desired = readSlackDesiredStates(this.root);
    } catch {
      return;
    }
    const entries = new Map(registry.entries.map(entry => [entry.id, entry]));
    for (const id of entries.keys()) this.known.add(id);
    const removed = [...this.known].filter(id => !entries.has(id));
    await Promise.allSettled(removed.map(async id => {
      this.cancelRetry(id);
      if (await this.stopUnknownEntry(id)) this.known.delete(id);
    }));
    await Promise.allSettled([...entries.values()].map(entry => this.reconcileOne(entry, desired)));
  }

  private async stopUnknownEntry(id: string): Promise<boolean> {
    const owned = this.children.get(id);
    return owned ? this.terminateDirect(id, owned) : true;
  }

  private inspectOwned(owned: OwnedChild) {
    return inspectNativeGatewayProcess(
      owned.attestation,
      command => command === owned.attestation.commandLine,
      this.runtime,
      true,
    );
  }

  private async terminateDirect(id: string, owned: OwnedChild): Promise<boolean> {
    this.stoppingGenerations.add(owned.generationId);
    try {
      const signal = (kind: NodeJS.Signals): boolean => {
        try {
          const result = signalAttestedNativeGatewayProcess(owned.attestation, kind, this.runtime);
          return result === 'signalled' || result === 'stale';
        } catch {
          return false;
        }
      };
      if (this.inspectOwned(owned).status === 'exact' && !signal('SIGTERM')) return false;
      const deadline = this.now() + (this.options.shutdownTimeoutMs ?? 12_000);
      while (this.inspectOwned(owned).status === 'exact' && this.now() < deadline) {
        await this.sleep(this.options.pollMs ?? 50);
      }
      if (this.inspectOwned(owned).status === 'exact' && !signal('SIGKILL')) return false;
      const killDeadline = this.now() + (this.options.killWaitMs ?? 5_000);
      while (this.inspectOwned(owned).status === 'exact' && this.now() < killDeadline) {
        await this.sleep(this.options.pollMs ?? 50);
      }
      if (this.inspectOwned(owned).status !== 'stale') return false;
      if (this.children.get(id) === owned) this.children.delete(id);
      return true;
    } catch {
      return false;
    } finally {
      this.stoppingGenerations.delete(owned.generationId);
    }
  }

  private trackSpawnedChild(child: ChildProcess, pid: number): UnattestedChild {
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>(resolve => { resolveExit = resolve; });
    const tracked: UnattestedChild = {
      child,
      pid,
      exited: child.exitCode !== null || child.signalCode !== null,
      exitPromise,
    };
    if (tracked.exited) {
      resolveExit();
      return tracked;
    }
    this.unattestedChildren.add(tracked);
    child.once('exit', () => {
      tracked.exited = true;
      this.unattestedChildren.delete(tracked);
      resolveExit();
    });
    return tracked;
  }

  private isUnattestedChildExited(tracked: UnattestedChild): boolean {
    if (tracked.exited || tracked.child.exitCode !== null || tracked.child.signalCode !== null) {
      tracked.exited = true;
      this.unattestedChildren.delete(tracked);
      return true;
    }
    try {
      if (!this.runtime.pidExists(tracked.pid)) {
        tracked.exited = true;
        this.unattestedChildren.delete(tracked);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  private signalUnattestedChild(tracked: UnattestedChild, kind: NodeJS.Signals): boolean {
    if (this.isUnattestedChildExited(tracked)) return true;
    try {
      if (this.runtime.sendSignal) {
        this.runtime.sendSignal(tracked.pid, kind);
      } else if (typeof tracked.child.kill === 'function') {
        tracked.child.kill(kind);
      } else {
        process.kill(tracked.pid, kind);
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ESRCH') {
        tracked.exited = true;
        this.unattestedChildren.delete(tracked);
        return true;
      }
      return false;
    }
  }

  private async cleanupUnattestedChild(tracked: UnattestedChild): Promise<boolean> {
    try {
      if (this.isUnattestedChildExited(tracked)) return true;
      this.signalUnattestedChild(tracked, 'SIGTERM');
      const termDeadline = this.now() + (this.options.shutdownTimeoutMs ?? 12_000);
      while (!this.isUnattestedChildExited(tracked) && this.now() < termDeadline) {
        await Promise.race([tracked.exitPromise, this.sleep(this.options.pollMs ?? 50)]);
      }
      if (!this.isUnattestedChildExited(tracked)) {
        this.signalUnattestedChild(tracked, 'SIGKILL');
        const killDeadline = this.now() + (this.options.killWaitMs ?? 5_000);
        while (!this.isUnattestedChildExited(tracked) && this.now() < killDeadline) {
          await Promise.race([tracked.exitPromise, this.sleep(this.options.pollMs ?? 50)]);
        }
      }
      return this.isUnattestedChildExited(tracked);
    } catch {
      return this.isUnattestedChildExited(tracked);
    }
  }

  private async reconcileOne(
    entry: RegisteredSlackConnection,
    desired: ReturnType<typeof readSlackDesiredStates>,
  ): Promise<void> {
    if (this.draining || this.stops.has(entry.id)) return;
    let state: ControllerState | undefined;
    let runtime: SlackRuntimeRecord | undefined;
    let runtimeProcess: SlackEvidence = 'stale';
    try {
      state = this.readState(entry);
      runtime = readSlackRuntime(join(entry.botRoot, 'runtime.json'), this.root);
      if (runtime) runtimeProcess = inspectSlackRuntimeEvidence(runtime, this.runtime);
    } catch {
      return;
    }
    const own = this.inspect(state);
    if (state?.generationId && !this.directGenerations.has(state.generationId)) {
      this.adopted.set(entry.id, state.generationId);
    }
    if (desired[entry.id]?.desired === 'stopped') {
      this.cancelRetry(entry.id);
      if (own.status === 'exact') await this.stop(entry);
      return;
    }
    if (desired[entry.id]?.desired !== 'running' || own.status !== 'stale') return;
    const lock = observeSlackGatewayLock(entry.botRoot, this.root, this.runtime);
    if (runtimeProcess !== 'stale' || lock !== 'stale') return;
    if (own.status === 'stale' && state?.generationId && this.adopted.get(entry.id) === state.generationId) {
      this.adopted.delete(entry.id);
      const permanent = runtime?.phase === 'failed' && runtime.reason && permanentRuntimeReasons.has(runtime.reason);
      if (state.lastExitCode === SLACK_GATEWAY_NO_RESTART_EXIT_CODE || permanent) return;
      if (state.lastExitCode === undefined && state.lastExitSignal === undefined) {
        state.requiresExplicitStart = true;
        state.lastExitAt = this.now();
        delete state.nextAttemptAt;
        try { this.writeState(entry, state); } catch { /* retry next scan */ }
        return;
      }
      if (state.nextAttemptAt === undefined) {
        state = this.nextRetry(entry, state);
        try { this.writeState(entry, state); } catch { return; }
      }
    }
    if (state?.requiresExplicitStart) return;
    if (
      state?.lastExitCode === SLACK_GATEWAY_NO_RESTART_EXIT_CODE
      || (runtime?.phase === 'failed' && runtime.reason && permanentRuntimeReasons.has(runtime.reason))
    ) {
      return;
    }
    if (state?.nextAttemptAt !== undefined && state.nextAttemptAt > this.now()) {
      this.scheduleRetry(entry, state);
      return;
    }
    try { await this.start(entry, undefined, false); }
    catch { /* retry scheduled or handled next scan */ }
  }

  runLifecycle(
    action: SlackConnectionAction,
    id: string,
    hooks: SlackLifecycleHooks,
  ): Promise<SlackLifecycleOutcome> {
    return this.run(action, id, hooks);
  }

  private entry(id: string): RegisteredSlackConnection {
    const entry = slackRegistry(this.root).entries.find(candidate => candidate.id === id);
    if (!entry) throw new Error('slack_connection_not_found');
    return entry;
  }

  private async run(
    action: SlackConnectionAction,
    id: string,
    hooks: SlackLifecycleHooks,
  ): Promise<SlackLifecycleOutcome> {
    if (this.draining) return failure('controller_draining');
    const entry = this.entry(id);
    readSlackConfiguration(entry.file, this.root);
    if (action === 'stop') {
      try { await setSlackDesiredState(id, 'stopped', this.root); }
      catch { return failure('stop_unconfirmed'); }
      return this.stop(entry, hooks);
    }
    if (action === 'start') {
      try { await setSlackDesiredState(id, 'running', this.root); }
      catch { return failure('start_unconfirmed'); }
      return this.start(entry, hooks, true);
    }
    const stopped = await this.stop(entry, hooks);
    if (!stopped.ok) return failure('stop_unconfirmed');
    try { await setSlackDesiredState(id, 'running', this.root); }
    catch { return failure('start_unconfirmed'); }
    return this.start(entry, hooks, true);
  }

  private notifySpawn(entry: RegisteredSlackConnection, pid: number): void {
    for (const hooks of this.startHooks.get(entry.id) ?? []) {
      try { hooks.onSpawn?.(pid); }
      catch { try { hooks.onUnconfirmed(); } catch { /* isolated observer */ } }
    }
  }

  private notifyUnconfirmed(entry: RegisteredSlackConnection): void {
    for (const hooks of this.startHooks.get(entry.id) ?? []) {
      try { hooks.onUnconfirmed(); } catch { /* isolated observer */ }
    }
  }

  private start(
    entry: RegisteredSlackConnection,
    hooks: SlackLifecycleHooks | undefined,
    explicit: boolean,
  ): Promise<SlackLifecycleOutcome> {
    if (hooks) {
      const subscribers = this.startHooks.get(entry.id) ?? new Set<SlackLifecycleHooks>();
      subscribers.add(hooks);
      this.startHooks.set(entry.id, subscribers);
    }
    const current = this.starts.get(entry.id);
    if (current) {
      const owned = this.children.get(entry.id);
      if (hooks && owned) {
        try { hooks.onSpawn?.(owned.attestation.pid); }
        catch { try { hooks.onUnconfirmed(); } catch { /* isolated observer */ } }
      }
      return current;
    }
    const task = this.startNow(entry, explicit);
    this.starts.set(entry.id, task);
    const clear = () => {
      if (this.starts.get(entry.id) === task) this.starts.delete(entry.id);
      this.startHooks.delete(entry.id);
    };
    void task.then(clear, clear);
    return task;
  }

  private async startNow(
    entry: RegisteredSlackConnection,
    explicit: boolean,
  ): Promise<SlackLifecycleOutcome> {
    if (this.draining) return failure('controller_draining');
    this.cancelRetry(entry.id);
    let previous: ControllerState | undefined;
    try { previous = this.readState(entry); } catch { return failure('start_unconfirmed'); }
    const existing = this.inspect(previous);
    if (existing.status === 'exact') {
      if (previous?.gateway) this.notifySpawn(entry, previous.gateway.pid);
      return success('网关进程仍在运行。');
    }
    if (existing.status === 'unverifiable') return failure('start_unconfirmed');
    let oldRuntime: SlackRuntimeRecord | undefined;
    try {
      oldRuntime = readSlackRuntime(join(entry.botRoot, 'runtime.json'), this.root);
      if (oldRuntime && inspectSlackRuntimeEvidence(oldRuntime, this.runtime) !== 'stale') {
        return failure('unmanaged_instance');
      }
      if (observeSlackGatewayLock(entry.botRoot, this.root, this.runtime) !== 'stale') {
        return failure('unmanaged_instance');
      }
    } catch {
      return failure('start_unconfirmed');
    }
    if (
      !explicit
      && (previous?.lastExitCode === SLACK_GATEWAY_NO_RESTART_EXIT_CODE
        || (oldRuntime?.phase === 'failed' && oldRuntime.reason && permanentRuntimeReasons.has(oldRuntime.reason)))
    ) {
      return failure('start_unconfirmed');
    }

    let logs: { out: number; err: number };
    try { logs = openGatewayLogs(entry, this.root); }
    catch { return failure('start_unconfirmed'); }
    let child: ChildProcess;
    try {
      child = (this.options.spawn ?? spawn)(this.options.execPath ?? process.execPath, [
        this.options.runnerFile, 'gateway', '--config', entry.file,
      ], {
        cwd: dirname(entry.file),
        env: this.gatewayEnvironment(),
        shell: false,
        stdio: ['ignore', logs.out, logs.err],
      });
    } catch {
      closeSync(logs.out);
      closeSync(logs.err);
      return this.recordStartFailure(entry, previous);
    } finally {
      try { closeSync(logs.out); } catch { /* already closed */ }
      try { closeSync(logs.err); } catch { /* already closed */ }
    }
    const pid = child.pid;
    child.on('error', () => { /* recorded on close/reconcile */ });
    if (!pid || !Number.isSafeInteger(pid) || pid <= 1) {
      return this.recordStartFailure(entry, previous);
    }
    const tracked = this.trackSpawnedChild(child, pid);
    let processStart: string | undefined;
    let commandLine: string | undefined;
    let pidNamespace: string | undefined;
    try {
      processStart = this.runtime.readIdentity(pid);
      commandLine = this.runtime.readCommandLine(pid);
      pidNamespace = this.runtime.readPidNamespace(pid);
    } catch {
      await this.cleanupUnattestedChild(tracked);
      this.notifyUnconfirmed(entry);
      return failure('start_unconfirmed');
    }
    if (!processStart || !commandLine) {
      await this.cleanupUnattestedChild(tracked);
      this.notifyUnconfirmed(entry);
      return failure('start_unconfirmed');
    }

    const generationId = randomBytes(16).toString('hex');
    const attestation: NativeGatewayProcessAttestation = {
      pid,
      processStart,
      commandLine,
      ...(pidNamespace ? { pidNamespace } : {}),
    };
    const state: ControllerState = {
      version: 1,
      configId: entry.id,
      generationId,
      gateway: { ...attestation, commandLine },
      spawnedAt: this.now(),
      restarts: previous?.restarts ?? 0,
    };
    const owned = { child, generationId, attestation };
    this.directGenerations.add(generationId);
    this.adopted.delete(entry.id);
    this.children.set(entry.id, owned);
    this.unattestedChildren.delete(tracked);
    this.known.add(entry.id);
    child.once('exit', (code, signal) => {
      void this.childExited(entry, owned, code, signal).catch(() => {});
    });
    try {
      this.writeState(entry, state);
    } catch {
      await this.terminateDirect(entry.id, owned);
      return failure('start_unconfirmed');
    }
    this.notifySpawn(entry, pid);

    try {
      const timeout = this.options.startupTimeoutMs ?? 60_000;
      const deadline = this.now() + timeout;
      let marked = false;
      while (this.now() < deadline) {
        if (this.draining) {
          await this.stop(entry);
          return failure('controller_draining');
        }
        if (this.children.get(entry.id) !== owned || this.inspect(this.readState(entry)).status !== 'exact') {
          const latest = this.readState(entry);
          return latest?.lastExitCode === SLACK_GATEWAY_NO_RESTART_EXIT_CODE
            ? failure('configuration_or_state_unavailable')
            : failure('start_unconfirmed');
        }
        try {
          const runtime = readSlackRuntime(join(entry.botRoot, 'runtime.json'), this.root);
          if (
            runtime?.configId === entry.id
            && runtime.pid === pid
            && runtime.processStart === processStart
            && ['starting', 'connected', 'reconnecting'].includes(runtime.phase)
          ) {
            return success('网关进程已启动并写入运行状态。');
          }
        } catch { /* wait until deadline */ }
        if (!marked && timeout > 0 && this.now() + (this.options.pollMs ?? 50) >= deadline) {
          marked = true;
          this.notifyUnconfirmed(entry);
        }
        await this.sleep(this.options.pollMs ?? 50);
      }
    } catch {
      this.notifyUnconfirmed(entry);
      return failure('start_unconfirmed');
    }
    this.notifyUnconfirmed(entry);
    return failure('start_unconfirmed');
  }

  private async recordStartFailure(
    entry: RegisteredSlackConnection,
    previous: ControllerState | undefined,
  ): Promise<SlackLifecycleOutcome> {
    try {
      const next = this.nextRetry(entry, previous);
      next.lastExitCode = 1;
      if (next.requiresExplicitStart) delete next.nextAttemptAt;
      this.writeState(entry, next);
      if (!next.requiresExplicitStart) this.scheduleRetry(entry, next);
    } catch { /* no unrecorded retry */ }
    return failure('cli_unavailable');
  }

  private async childExited(
    entry: RegisteredSlackConnection,
    owned: OwnedChild,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    if (this.children.get(entry.id) !== owned) return;
    this.children.delete(entry.id);
    let state: ControllerState | undefined;
    try {
      state = this.readState(entry);
      if (state?.generationId !== owned.generationId) return;
      state.lastExitCode = code;
      state.lastExitAt = this.now();
      if (signal) state.lastExitSignal = signal;
      delete state.nextAttemptAt;
      if (
        code !== SLACK_GATEWAY_NO_RESTART_EXIT_CODE
        && !this.stoppingGenerations.has(owned.generationId)
        && !this.draining
      ) {
        state = this.nextRetry(entry, state);
      }
      this.writeState(entry, state);
    } catch {
      return;
    }
    if (!this.draining && !this.stops.has(entry.id)) {
      if (state.nextAttemptAt !== undefined) this.scheduleRetry(entry, state);
      else if (code === SLACK_GATEWAY_NO_RESTART_EXIT_CODE) this.cancelRetry(entry.id);
      else void this.reconcile().catch(() => {});
    }
  }

  private gatewayEnvironment(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...(this.options.env ?? process.env) };
    for (const key of Object.keys(env)) {
      if (
        key.startsWith('BOTMUX_PLUGIN_')
        || key === 'PORT'
        || key === 'BOTMUX_SLACK_ROOT'
        || key === SLACK_CONTROLLER_MARKER_ENV
      ) {
        delete env[key];
      }
    }
    env.BOTMUX_SLACK_ROOT = this.root;
    env.BOTMUX_SLACK_FLEET_MEMBER = '1';
    env[SLACK_CONTROLLER_MARKER_ENV] = '1';
    return env;
  }

  private stop(
    entry: RegisteredSlackConnection,
    hooks?: SlackLifecycleHooks,
  ): Promise<SlackLifecycleOutcome> {
    const current = this.stops.get(entry.id);
    if (current) return current;
    const task = this.stopNow(entry, hooks);
    this.stops.set(entry.id, task);
    const clear = () => { if (this.stops.get(entry.id) === task) this.stops.delete(entry.id); };
    void task.then(clear, clear);
    return task;
  }

  private async stopNow(
    entry: RegisteredSlackConnection,
    hooks?: SlackLifecycleHooks,
  ): Promise<SlackLifecycleOutcome> {
    this.cancelRetry(entry.id);
    const safeUnconfirmed = () => {
      try { hooks?.onUnconfirmed(); } catch { /* isolated observer */ }
    };
    let state: ControllerState | undefined;
    try { state = this.readState(entry); } catch { safeUnconfirmed(); return failure('stop_unconfirmed'); }
    if (!state?.gateway || !state.generationId) return success('连接已停止。');
    let inspected: ReturnType<SlackProcessRegistry['inspect']>;
    try {
      inspected = this.inspect(state);
    } catch {
      safeUnconfirmed();
      return failure('stop_unconfirmed');
    }
    if (inspected.status === 'stale') return success('连接已停止。');
    if (inspected.status !== 'exact') {
      safeUnconfirmed();
      return failure('stop_unconfirmed');
    }
    const generationId = state.generationId;
    this.stoppingGenerations.add(generationId);
    try {
      try { hooks?.onSpawn?.(state.gateway.pid); } catch { safeUnconfirmed(); }
      const signal = (kind: NodeJS.Signals): boolean => {
        try {
          const result = signalAttestedNativeGatewayProcess(inspected.attestation, kind, this.runtime);
          return result === 'signalled' || result === 'stale';
        } catch {
          return false;
        }
      };
      if (!signal('SIGTERM')) {
        safeUnconfirmed();
        return failure('stop_unconfirmed');
      }
      const grace = this.options.shutdownTimeoutMs ?? 12_000;
      const deadline = this.now() + grace;
      while (this.inspect(this.readState(entry)).status === 'exact' && this.now() < deadline) {
        await this.sleep(this.options.pollMs ?? 50);
      }
      if (this.inspect(this.readState(entry)).status === 'exact') {
        if (!signal('SIGKILL')) {
          safeUnconfirmed();
          return failure('stop_unconfirmed');
        }
      }
      const killDeadline = this.now() + (this.options.killWaitMs ?? 5_000);
      while (this.inspect(this.readState(entry)).status === 'exact' && this.now() < killDeadline) {
        await this.sleep(this.options.pollMs ?? 50);
      }
      const final = this.inspect(this.readState(entry));
      if (final.status === 'exact' || final.status === 'unverifiable') {
        safeUnconfirmed();
        return failure('stop_unconfirmed');
      }
      try {
        const latest = this.readState(entry);
        if (latest?.generationId === generationId) {
          delete latest.nextAttemptAt;
          latest.lastExitAt ??= this.now();
          this.writeState(entry, latest);
        }
      } catch {
        safeUnconfirmed();
        return failure('stop_unconfirmed');
      }
      return success('网关进程已停止。');
    } catch {
      safeUnconfirmed();
      return failure('stop_unconfirmed');
    } finally {
      this.stoppingGenerations.delete(generationId);
    }
  }

  private drainTask?: Promise<void>;

  drain(): Promise<void> {
    if (this.drainTask) return this.drainTask;
    this.drainTask = this.drainNow();
    return this.drainTask;
  }

  private async drainNow(): Promise<void> {
    this.draining = true;
    for (const cancel of this.retries.values()) cancel();
    this.retries.clear();
    await Promise.allSettled([...this.starts.values()]);
    let entries: RegisteredSlackConnection[] = [];
    try { entries = slackRegistry(this.root).entries; } catch { /* direct children below still drain */ }
    const results: PromiseSettledResult<SlackLifecycleOutcome | boolean>[] = [];
    results.push(...await Promise.allSettled(entries.map(entry => this.stop(entry))));
    const direct = [...this.children.entries()];
    results.push(...await Promise.allSettled(direct.map(async ([id, owned]) => {
      if (this.children.get(id) !== owned) return true;
      return this.terminateDirect(id, owned);
    })));
    const unattested = [...this.unattestedChildren];
    results.push(...await Promise.allSettled(unattested.map(tracked => this.cleanupUnattestedChild(tracked))));
    results.push(...await Promise.allSettled([...this.stops.values()]));
    if (
      this.unattestedChildren.size > 0
      || results.some(result =>
        result.status === 'rejected'
        || (result.status === 'fulfilled' && (result.value === false || (typeof result.value === 'object' && result.value.ok === false))))
    ) {
      throw new Error('slack_drain_unconfirmed');
    }
  }
}
