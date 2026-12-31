import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { fleetProcessIdentityRuntime } from '../../../shared/process-identity.js';
import { withFileLock } from '../../../shared/file-lock.js';
import {
  canonicalSlackPath,
  ensureSlackPrivateDirectory,
  slackConfigId,
  slackConfigPath,
  slackRoot,
} from '../config/discovery.js';
import { readSlackConfiguration } from '../config/store.js';
import { ALL_CLI_IDS } from '../../../shared/cli-ids.js';
import { withSlackInstanceLock } from '../config/instance-lock.js';
import {
  inspectSlackRuntime,
  readSlackRuntime,
  writeSlackRuntime,
  type SlackRuntimeRecord,
} from '../config/runtime.js';
import { slackConnectionConfig, slackRestartSettingsFingerprint } from '../contract/runtime-config.js';
import { SLACK_FLEET_MEMBER_ENV, SLACK_GATEWAY_NO_RESTART_EXIT_CODE } from '../contract/fleet-member.js';
import { SLACK_GATEWAY_DRAIN_BUDGET_MS } from '../config/gateway-budgets.js';
import { allocateSlackCorePortRanges, readSlackCoreTopology } from '../config/core-port-ranges.js';
import { readSlackCredentials, slackConnectionKey } from '../config/config.js';
import { SlackHaltedError, SlackRequestRejectedError } from '../protocol/types.js';
import { startSlackManagedCore, type SlackManagedCoreHandle } from './managed-core.js';
import { slackCoreGenerationFile } from './core-generation.js';
import { proveSlackCore } from './core-proof.js';
import { SlackHttpCore } from './core-client.js';
import { createSlackGateway } from './runtime.js';

export interface SlackGatewayCommandOptions {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  pollMs?: number;
  drainMs?: number;
  startCore?: typeof startSlackManagedCore;
  proveCore?: typeof proveSlackCore;
  createGateway?: (options: Parameters<typeof createSlackGateway>[0]) => SlackGatewayRuntimeHandle;
}

export interface SlackGatewayRuntimeHandle {
  bridge: { tick(): Promise<void> };
  stream: { start(): Promise<void> };
  stop(): Promise<void>;
}

function assertSlackTopologyQuiescent(root: string, selfConfigId: string): void {
  const allocations = allocateSlackCorePortRanges(root);
  for (const row of readSlackCoreTopology(root)) {
    if (row.configId === selfConfigId) continue;
    const record = readSlackRuntime(join(dirname(row.file), 'runtime.json'), root);
    if (!record || record.configId !== row.configId || inspectSlackRuntime(record).status !== 'exact') continue;
    const allocation = allocations.get(row.configId);
    if (!allocation) throw new SlackHaltedError();
    const expected = slackRestartSettingsFingerprint({
      ...row.config,
      managedCore: { ...row.config.managedCore, webProxyBasePort: allocation.webProxyBasePort },
    });
    if (record.settingsFingerprint !== expected) throw new SlackHaltedError();
  }
}

export async function runSlackGateway(file: string, options: SlackGatewayCommandOptions = {}): Promise<number> {
  const env = { ...(options.env ?? process.env) };
  const supervised = Boolean(env[SLACK_FLEET_MEMBER_ENV]);
  delete env[SLACK_FLEET_MEMBER_ENV];
  const log = options.log ?? (line => console.error(line));
  let config;
  let root: string;
  let stateRelative: string;
  try {
    root = slackRoot(env);
    config = readSlackConfiguration(file, root).config;
    file = canonicalSlackPath(file);
    stateRelative = relative(dirname(file), canonicalSlackPath(config.managedCore.stateDir));
  } catch {
    log('Slack 配置不可用。');
    return SLACK_GATEWAY_NO_RESTART_EXIT_CODE;
  }

  const expectedFile = slackConfigPath(slackConnectionKey(config.teamId, config.botUserId), root);
  if (resolve(file) !== resolve(expectedFile)) {
    log('Slack 网关仅运行独立注册目录内的配置。');
    return SLACK_GATEWAY_NO_RESTART_EXIT_CODE;
  }
  const botRoot = dirname(resolve(file));
  const configId = slackConfigId(file);
  const configAtStart = config;
  const frozen = slackRestartSettingsFingerprint(config);
  const current = () => {
    let next: typeof config;
    try { next = readSlackConfiguration(file, root).config; }
    catch { throw new SlackHaltedError(); }
    if (slackRestartSettingsFingerprint(next) !== frozen) throw new SlackHaltedError();
    return next;
  };
  if (
    !stateRelative
    || stateRelative.startsWith('..')
    || isAbsolute(stateRelative)
    || !(ALL_CLI_IDS as readonly string[]).includes(config.managedCore.cli)
  ) {
    log('Slack 专用 Core 状态目录必须独立位于本连接目录内。');
    return SLACK_GATEWAY_NO_RESTART_EXIT_CODE;
  }

  try {
    ensureSlackPrivateDirectory(root);
    return await withSlackInstanceLock(botRoot, async () => {
      let core: SlackManagedCoreHandle | undefined;
      let gateway: SlackGatewayRuntimeHandle | undefined;
      let interval: ReturnType<typeof setInterval> | undefined;
      let exitCode = 0;
      let reason = 'stopped';
      let wantsStop = false;
      let resolveStop!: () => void;
      const stopped = new Promise<void>(done => { resolveStop = done; });
      const startup = new AbortController();
      const io = new AbortController();
      const birth = fleetProcessIdentityRuntime.readIdentity(process.pid);
      if (!birth) throw new Error('slack_gateway_identity_unavailable');
      const record: SlackRuntimeRecord = {
        version: 1,
        configId,
        pid: process.pid,
        processStart: birth,
        pidNamespace: fleetProcessIdentityRuntime.readPidNamespace(process.pid),
        supervised,
        phase: 'starting',
        updatedAt: new Date().toISOString(),
        settingsFingerprint: frozen,
      };
      const publish = (phase: SlackRuntimeRecord['phase'], why?: string) => {
        record.phase = phase;
        record.updatedAt = new Date().toISOString();
        record.reason = why;
        try { writeSlackRuntime(join(botRoot, 'runtime.json'), record, root); }
        catch { throw new SlackHaltedError(); }
      };
      const stop = () => {
        wantsStop = true;
        if (!core) startup.abort();
        else if (!gateway) io.abort();
        resolveStop();
      };
      options.signal?.addEventListener('abort', stop, { once: true });
      const fail = (error: unknown) => {
        const permanent = error instanceof SlackHaltedError || error instanceof SlackRequestRejectedError;
        if (exitCode !== SLACK_GATEWAY_NO_RESTART_EXIT_CODE) {
          exitCode = permanent ? SLACK_GATEWAY_NO_RESTART_EXIT_CODE : 1;
          reason = permanent ? 'configuration_or_state_unavailable' : 'runtime_failed';
        }
        wantsStop = true;
        if (!core) startup.abort();
        else if (!gateway) io.abort();
        resolveStop();
      };
      try {
        if (options.signal?.aborted) {
          stop();
          throw new Error('cancelled');
        }
        publish('starting');
        ensureSlackPrivateDirectory(config.managedCore.stateDir, root);
        try {
          const actual = relative(realpathSync(botRoot), realpathSync(config.managedCore.stateDir));
          if (!actual || actual.startsWith('..') || isAbsolute(actual)) throw new Error();
          const workingDirectory = realpathSync(config.managedCore.workingDirectory);
          if (!statSync(workingDirectory).isDirectory()) throw new Error();
          readSlackCredentials(config, env);
        } catch {
          throw new SlackHaltedError();
        }
        const proof = await withFileLock(join(root, 'core-topology-admission'), async () => {
          current();
          assertSlackTopologyQuiescent(root, configId);
          core = await (options.startCore ?? startSlackManagedCore)(configAtStart, {
            env,
            signal: startup.signal,
            onExit: () => fail(new Error('core_exited')),
            generation: { file: slackCoreGenerationFile(botRoot, configId), configId },
            logFiles: { out: join(botRoot, 'core-out.log'), err: join(botRoot, 'core-err.log') },
          });
          if (wantsStop || options.signal?.aborted) throw new Error('cancelled');
          current();
          const proved = await (options.proveCore ?? proveSlackCore)(config.managedCore, core, { signal: io.signal });
          if (wantsStop || options.signal?.aborted) throw new Error('cancelled');
          current();
          return proved;
        });
        gateway = (options.createGateway ?? createSlackGateway)({
          config: () => slackConnectionConfig(current()),
          coreBinding: proof.binding,
          stateFile: join(botRoot, 'state.json'),
          core: new SlackHttpCore({ client: proof.client }),
          credentials: () => {
            try { return readSlackCredentials(configAtStart, env); }
            catch { throw new SlackHaltedError(); }
          },
          signal: io.signal,
          onDeliveryFailure: ({ reasonCode, channel, status }) => log(
            reasonCode === 'missing_scope_or_channel_access'
              ? 'Slack 消息投递被拒绝（缺少 chat:write 权限或机器人尚未加入目标频道）。请检查 Bot Token Scopes 并邀请机器人加入频道。'
              : `Slack 消息投递被拒绝（HTTP ${status}，通道 ${channel ?? 'unknown'}）。`,
          ),
          management: {
            configFile: resolve(file),
            workingRoot: config.managedCore.workingDirectory,
            storageRoot: root,
          },
          onState: state => {
            try {
              if (state === 'connected') publish('connected');
              else if (state === 'backoff') publish('reconnecting');
            } catch (error) {
              fail(error);
            }
          },
        });
        void gateway.stream.start().then(() => {
          if (!wantsStop) fail(new Error('stream_ended'));
        }, fail);
        interval = setInterval(() => {
          try {
            current();
            void gateway!.bridge.tick().catch(fail);
          } catch (error) {
            fail(error);
          }
        }, options.pollMs ?? 1000);
        if (options.signal?.aborted) resolveStop();
        await stopped;
      } catch (error) {
        if (!options.signal?.aborted && !wantsStop) fail(error);
      } finally {
        options.signal?.removeEventListener('abort', stop);
        if (interval) clearInterval(interval);
        try { publish('stopping', reason); } catch (error) { fail(error); }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (gateway) {
            timer = setTimeout(() => io.abort(), options.drainMs ?? SLACK_GATEWAY_DRAIN_BUDGET_MS);
            await gateway.stop();
          }
        } catch (error) {
          fail(error);
        } finally {
          if (timer) clearTimeout(timer);
          io.abort();
        }
        try { await core?.stop(); } catch (error) { fail(error); }
        try { publish(exitCode === 0 ? 'stopped' : 'failed', reason); } catch (error) { fail(error); }
      }
      return exitCode;
    }, { timeoutMs: 5000 });
  } catch {
    log('Slack 连接无法取得独占运行权或私有配置不可用；请检查日志与现有实例。');
    return SLACK_GATEWAY_NO_RESTART_EXIT_CODE;
  }
}
