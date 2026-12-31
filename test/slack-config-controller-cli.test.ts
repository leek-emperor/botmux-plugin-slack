import { describe, expect, it } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { allocateSlackCorePortRanges, SLACK_WEB_PROXY_RANGE_START } from '../src/im/slack/config/core-port-ranges.js';
import { readSlackCredentials, slackConnectionKey } from '../src/im/slack/config/config.js';
import { slackConfigId, slackConfigPath, slackRoot } from '../src/im/slack/config/discovery.js';
import { commitSlackConfiguration } from '../src/im/slack/config/store.js';
import { setSlackDesiredState } from '../src/im/slack/config/fleet-desired-state.js';
import { writeSlackRuntime } from '../src/im/slack/config/runtime.js';
import { startSlackControllerServer } from '../src/service/controller.js';
import { SlackProcessRegistry } from '../src/service/process-registry.js';
import { createSlackControllerClient } from '../src/plugin/slack/controller-contract.js';
import { nativeGatewayProcessRuntime } from '../src/plugin/slack/process-evidence.js';
import { runSlackSetup } from '../src/cli/slack/setup.js';
import { run as runCliEntry } from '../src/cli/index.js';
import SlackPluginDashboard from '../src/dashboard/index.js';

describe('Slack credentials, port range allocation, Controller HTTP API, Setup CLI & Dashboard SSR', () => {
  it('enforces 0600 regular file permissions on secretFile and allocates 21000+ proxy port ranges', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'slack-cfg-test-'));
    try {
      const root = slackRoot({ BOTMUX_SLACK_ROOT: join(tmp, 'slack') });
      const workspace = join(tmp, 'ws');
      mkdirSync(workspace, { recursive: true, mode: 0o700 });

      for (const [idx, suffix] of ['A', 'B'].entries()) {
        const key = slackConnectionKey(`T00${suffix}`, `U00${suffix}`);
        const file = slackConfigPath(key, root);
        await commitSlackConfiguration({
          file,
          root,
          expectedRaw: undefined,
          credentials: {
            appToken: `xapp-1-APP${suffix}-1234567890`,
            botToken: `xoxb-BOT${suffix}-1234567890`,
          },
          value: {
            version: 1,
            teamId: `T00${suffix}`,
            botUserId: `U00${suffix}`,
            allowedUsers: ['UADMIN'],
            admins: ['UADMIN'],
            groupSessionMode: 'per_thread',
            displayName: `Bot ${suffix}`,
            appTokenEnv: 'SLACK_A',
            botTokenEnv: 'SLACK_B',
            managedCore: {
              botId: `local_slack_${suffix.toLowerCase()}`,
              cli: 'codex',
              backend: 'pty',
              workingDirectory: workspace,
              stateDir: join(file, '..', 'core-data'),
              port: 19230 + idx,
            },
          },
        });
      }

      const ranges = allocateSlackCorePortRanges(root);
      const bases = [...ranges.values()].map(r => r.webProxyBasePort).sort((a, b) => a - b);
      expect(bases).toEqual([SLACK_WEB_PROXY_RANGE_START, SLACK_WEB_PROXY_RANGE_START + 100]);

      const badSecret = join(tmp, 'world-readable.secret');
      writeFileSync(badSecret, JSON.stringify({
        appToken: 'xapp-1-OPEN-1234567890',
        botToken: 'xoxb-OPEN-1234567890',
      }), { mode: 0o644 });
      chmodSync(badSecret, 0o644);
      expect(() => readSlackCredentials({ secretFile: badSecret })).toThrow('slack_credential_unavailable');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runs interactive setup wizard, serves authenticated Controller endpoints, and renders Dashboard SSR', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'slack-ctrl-test-'));
    try {
      const root = slackRoot({ BOTMUX_SLACK_ROOT: join(tmp, 'slack') });
      const workspace = join(tmp, 'ws');
      mkdirSync(workspace, { recursive: true, mode: 0o700 });

      const answers = [
        'xapp-1-SETUP-1234567890',
        'xoxb-SETUP-1234567890',
        'Team Slack Bot',
        'codex',
        workspace,
        'pty',
        'per_thread',
        '',
        '19240',
        'yes',
      ];
      const outputLines: string[] = [];
      const setupExit = await runSlackSetup({
        interactive: true,
        root,
        prompter: {
          write: line => outputLines.push(line),
          ask: async () => answers.shift() ?? null,
        },
        request: (async () => Response.json({
          ok: true,
          team_id: 'T099SETUP',
          user_id: 'U099BOT',
          bot_id: 'B099BOT',
          team: 'Setup Team',
        })) as unknown as typeof fetch,
        challenge: async opts => {
          opts.onChallenge('BOTMUX-ID-testcode', { teamId: 'T099SETUP', botUserId: 'U099BOT' });
          return {
            adminUserId: 'U099ADMIN',
            teamId: 'T099SETUP',
            botUserId: 'U099BOT',
            botId: 'B099BOT',
            verifiedAt: new Date().toISOString(),
          };
        },
      });
      expect(setupExit).toBe(0);

      const configFile = slackConfigPath(slackConnectionKey('T099SETUP', 'U099BOT'), root);
      const id = slackConfigId(configFile);
      const token = 't'.repeat(43);

      const server = await startSlackControllerServer({
        root,
        port: 0,
        token,
        process: { runnerFile: join(tmp, 'nonexistent-runner.js'), env: { HOME: tmp } },
      });
      try {
        const client = createSlackControllerClient({
          endpoint: `http://127.0.0.1:${server.port}`,
          token,
        });
        const health = await client.health();
        expect(health.ok).toBe(true);
        expect(health.connections).toBe(1);

        const listed = await client.list();
        expect(listed.connections.length).toBe(1);
        expect(listed.connections[0]!.label).toBe('Team Slack Bot');

        const cfg = await client.config(id);
        expect(cfg.groupSessionMode).toBe('per_thread');
        expect(cfg.credentialSource).toBe('file');

        const patched = await client.patch(id, {
          revision: cfg.revision,
          displayName: 'Renamed Slack Bot',
          groupSessionMode: 'per_user',
        });
        expect(patched.displayName).toBe('Renamed Slack Bot');
        expect(patched.groupSessionMode).toBe('per_user');
        expect(patched.restartFieldsChanged).toBe(false);

        const summary = await client.summary();
        expect(summary.items[0]?.id).toBe('slack');

        const cliPrinted: string[] = [];
        const statusExit = await runCliEntry({
          args: ['status', '--json'],
          root,
          print: line => cliPrinted.push(line),
        });
        expect(statusExit).toBe(0);
        expect(JSON.parse(cliPrinted[0]!)[0].configId).toBe(id);
      } finally {
        await server.close();
      }

      const html = renderToStaticMarkup(React.createElement(SlackPluginDashboard, {
        pluginId: 'slack',
        api: {
          react: React,
          serviceFetch: async () => Response.json({ connections: [] }),
        },
        locale: 'en',
      }));
      expect(html).toContain('data-plugin-route="#/plugins/slack"');
      expect(html).toContain('Slack connections');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('reclaims spawned children on post-spawn readIdentity / readCommandLine failures and refuses drain if a child stays alive', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'slack-reg-p22-'));
    const livePids = new Set<number>();
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      const root = slackRoot({ BOTMUX_SLACK_ROOT: join(tmp, 'slack') });
      const workspace = join(tmp, 'ws');
      const sleeper = join(tmp, 'sleeper.mjs');
      mkdirSync(workspace, { recursive: true, mode: 0o700 });
      writeFileSync(sleeper, 'setInterval(() => {}, 10000);\n', { mode: 0o600 });

      const key = slackConnectionKey('T_P22', 'U_P22');
      const file = slackConfigPath(key, root);
      await commitSlackConfiguration({
        file,
        root,
        expectedRaw: undefined,
        credentials: { appToken: 'xapp-1-P22-1234567890', botToken: 'xoxb-P22-1234567890' },
        value: {
          version: 1,
          teamId: 'T_P22',
          botUserId: 'U_P22',
          appId: 'A_P22',
          allowedUsers: ['UADMIN'],
          admins: ['UADMIN'],
          groupSessionMode: 'per_thread',
          displayName: 'P2-2 Bot',
          appTokenEnv: 'SLACK_A',
          botTokenEnv: 'SLACK_B',
          managedCore: {
            botId: 'local_slack_p22',
            cli: 'codex',
            backend: 'pty',
            workingDirectory: workspace,
            stateDir: join(file, '..', 'core-data'),
            port: 19250,
          },
        },
      });
      const id = slackConfigId(file);
      const hooks = { onSpawn: () => {}, onUnconfirmed: () => {} };

      // Case 1: readIdentity -> undefined cleans up the spawned child immediately and drain() succeeds
      for (const mode of ['readIdentity', 'readCommandLine'] as const) {
        const signals: Array<[number, NodeJS.Signals]> = [];
        let spawnedPid = 0;
        const registry = new SlackProcessRegistry({
          root,
          runnerFile: sleeper,
          shutdownTimeoutMs: 2_000,
          killWaitMs: 1_000,
          pollMs: 20,
          spawn: (cmd, _args, opts) => {
            const child = spawn(cmd, [sleeper], opts);
            if (child.pid) {
              spawnedPid = child.pid;
              livePids.add(child.pid);
            }
            return child;
          },
          runtime: {
            ...nativeGatewayProcessRuntime,
            readIdentity: pid => (mode === 'readIdentity' ? undefined : nativeGatewayProcessRuntime.readIdentity(pid)),
            readCommandLine: pid => (mode === 'readCommandLine' ? undefined : (nativeGatewayProcessRuntime.readCommandLine(pid) ?? 'node sleeper.mjs')),
            sendSignal: (pid, sig) => {
              signals.push([pid, sig]);
              process.kill(pid, sig);
            },
          },
        });
        const outcome = await registry.runLifecycle('start', id, hooks);
        expect(outcome.ok).toBe(false);
        expect(outcome.reason).toBe('start_unconfirmed');
        expect(spawnedPid).toBeGreaterThan(1);
        expect(signals.some(([pid, sig]) => pid === spawnedPid && sig === 'SIGTERM')).toBe(true);
        expect(isAlive(spawnedPid)).toBe(false);
        livePids.delete(spawnedPid);
        await registry.drain();
      }

      // Case 2: If post-spawn cleanup cannot kill the child (e.g. EPERM), drain() MUST reject instead of claiming success
      let unkilledPid = 0;
      const blockedRegistry = new SlackProcessRegistry({
        root,
        runnerFile: sleeper,
        shutdownTimeoutMs: 80,
        killWaitMs: 80,
        pollMs: 20,
        spawn: (cmd, _args, opts) => {
          const child = spawn(cmd, [sleeper], opts);
          if (child.pid) {
            unkilledPid = child.pid;
            livePids.add(child.pid);
          }
          return child;
        },
        runtime: {
          ...nativeGatewayProcessRuntime,
          readIdentity: () => undefined,
          sendSignal: () => {
            throw Object.assign(new Error('fixture EPERM'), { code: 'EPERM' });
          },
        },
      });
      const blockedStart = await blockedRegistry.runLifecycle('start', id, hooks);
      expect(blockedStart.ok).toBe(false);
      expect(blockedStart.reason).toBe('start_unconfirmed');
      expect(isAlive(unkilledPid)).toBe(true);
      await expect(blockedRegistry.drain()).rejects.toThrow('slack_drain_unconfirmed');
      process.kill(unkilledPid, 'SIGKILL');
      livePids.delete(unkilledPid);
    } finally {
      for (const pid of livePids) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('normalizes EPERM signal failures into stop_unconfirmed without unhandledRejection under Bun and strict Node', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'slack-reg-p23-'));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    let childPid = 0;
    try {
      const root = slackRoot({ BOTMUX_SLACK_ROOT: join(tmp, 'slack') });
      const workspace = join(tmp, 'ws');
      const sleeper = join(tmp, 'sleeper.mjs');
      mkdirSync(workspace, { recursive: true, mode: 0o700 });
      writeFileSync(sleeper, 'setInterval(() => {}, 10000);\n', { mode: 0o600 });

      const key = slackConnectionKey('T_P23', 'U_P23');
      const file = slackConfigPath(key, root);
      await commitSlackConfiguration({
        file,
        root,
        expectedRaw: undefined,
        credentials: { appToken: 'xapp-1-P23-1234567890', botToken: 'xoxb-P23-1234567890' },
        value: {
          version: 1,
          teamId: 'T_P23',
          botUserId: 'U_P23',
          appId: 'A_P23',
          allowedUsers: ['UADMIN'],
          admins: ['UADMIN'],
          groupSessionMode: 'per_thread',
          displayName: 'P2-3 Bot',
          appTokenEnv: 'SLACK_A',
          botTokenEnv: 'SLACK_B',
          managedCore: {
            botId: 'local_slack_p23',
            cli: 'codex',
            backend: 'pty',
            workingDirectory: workspace,
            stateDir: join(file, '..', 'core-data'),
            port: 19251,
          },
        },
      });
      const id = slackConfigId(file);
      const botRoot = join(file, '..');
      let denySignal = false;
      const mockAlive = (pid: number): boolean => {
        if (nativeGatewayProcessRuntime.isZombie(pid)) return false;
        try { process.kill(pid, 0); return true; } catch { return false; }
      };
      const registry = new SlackProcessRegistry({
        root,
        runnerFile: sleeper,
        startupTimeoutMs: 3_000,
        shutdownTimeoutMs: 80,
        killWaitMs: 80,
        pollMs: 20,
        spawn: (cmd, _args, opts) => {
          const child = spawn(cmd, [sleeper], opts);
          if (child.pid) {
            childPid = child.pid;
            const birth = 'birth-p23';
            queueMicrotask(() => {
              writeSlackRuntime(join(botRoot, 'runtime.json'), {
                version: 1,
                configId: id,
                pid: child.pid!,
                processStart: birth,
                supervised: true,
                phase: 'connected',
                updatedAt: new Date().toISOString(),
              }, root);
            });
          }
          return child;
        },
        runtime: {
          ...nativeGatewayProcessRuntime,
          readIdentity: pid => (mockAlive(pid) ? 'birth-p23' : undefined),
          readCommandLine: pid => (mockAlive(pid) ? 'node sleeper.mjs' : undefined),
          readPidNamespace: () => undefined,
          pidExists: pid => mockAlive(pid),
          sendSignal: (pid, sig) => {
            if (denySignal) throw Object.assign(new Error('fixture EPERM'), { code: 'EPERM' });
            process.kill(pid, sig);
          },
        },
      });
      const hooks = { onSpawn: () => {}, onUnconfirmed: () => {} };
      const started = await registry.runLifecycle('start', id, hooks);
      expect(started.ok).toBe(true);

      denySignal = true;
      const stopped = await registry.runLifecycle('stop', id, hooks);
      expect(stopped.ok).toBe(false);
      expect(stopped.reason).toBe('stop_unconfirmed');

      await setSlackDesiredState(id, 'stopped', root);
      await registry.reconcile();
      await new Promise(r => setTimeout(r, 50));
      expect(unhandled).toEqual([]);

      denySignal = false;
      const cleanStop = await registry.runLifecycle('stop', id, hooks);
      expect(cleanStop.ok).toBe(true);
      await registry.drain();
      expect(unhandled).toEqual([]);

      // Verify under Node --unhandled-rejections=strict against the built runner bundle
      const probeScript = join(tmp, 'node-strict-probe.mts');
      writeFileSync(probeScript, `
        import { spawn } from 'node:child_process';
        import { join } from 'node:path';
        import { slackConfigId, slackConfigPath, slackRoot } from ${JSON.stringify(join(process.cwd(), 'src/im/slack/config/discovery.ts'))};
        import { slackConnectionKey } from ${JSON.stringify(join(process.cwd(), 'src/im/slack/config/config.ts'))};
        import { writeSlackRuntime } from ${JSON.stringify(join(process.cwd(), 'src/im/slack/config/runtime.ts'))};
        import { SlackProcessRegistry } from ${JSON.stringify(join(process.cwd(), 'src/service/process-registry.ts'))};
        import { nativeGatewayProcessRuntime } from ${JSON.stringify(join(process.cwd(), 'src/plugin/slack/process-evidence.ts'))};

        const root = slackRoot({ BOTMUX_SLACK_ROOT: ${JSON.stringify(root)} });
        const file = slackConfigPath(slackConnectionKey('T_P23', 'U_P23'), root);
        const id = slackConfigId(file);
        const botRoot = join(file, '..');
        const sleeper = ${JSON.stringify(sleeper)};
        let pid = 0;
        let deny = false;
        const alive = (targetPid: number): boolean => {
          if (nativeGatewayProcessRuntime.isZombie(targetPid)) return false;
          try { process.kill(targetPid, 0); return true; } catch { return false; }
        };
        const reg = new SlackProcessRegistry({
          root,
          runnerFile: sleeper,
          startupTimeoutMs: 3000,
          shutdownTimeoutMs: 60,
          killWaitMs: 60,
          pollMs: 15,
          spawn: (cmd, _args, opts) => {
            const c = spawn(cmd, [sleeper], opts);
            pid = c.pid!;
            queueMicrotask(() => writeSlackRuntime(join(botRoot, 'runtime.json'), {
              version: 1, configId: id, pid, processStart: 'node-strict-birth', supervised: true, phase: 'connected', updatedAt: new Date().toISOString(),
            }, root));
            return c;
          },
          runtime: {
            ...nativeGatewayProcessRuntime,
            readIdentity: targetPid => (alive(targetPid) ? 'node-strict-birth' : undefined),
            readCommandLine: targetPid => (alive(targetPid) ? 'node sleeper.mjs' : undefined),
            readPidNamespace: () => undefined,
            pidExists: targetPid => alive(targetPid),
            sendSignal: (targetPid, sig) => {
              if (deny) throw Object.assign(new Error('fixture EPERM'), { code: 'EPERM' });
              process.kill(targetPid, sig);
            },
          },
        });
        const hooks = { onSpawn: () => {}, onUnconfirmed: () => {} };
        const s = await reg.runLifecycle('start', id, hooks);
        if (!s.ok) process.exit(2);
        deny = true;
        const r = await reg.runLifecycle('stop', id, hooks);
        if (r.ok || r.reason !== 'stop_unconfirmed') process.exit(3);
        await reg.reconcile();
        await new Promise(res => setTimeout(res, 40));
        deny = false;
        await reg.runLifecycle('stop', id, hooks);
        await reg.drain();
        try { if (pid > 1) process.kill(pid, 'SIGKILL'); } catch {}
      `, { mode: 0o600 });
      const probe = spawnSync('node', [
        '--unhandled-rejections=strict',
        '--import',
        'tsx',
        probeScript,
      ], { cwd: process.cwd(), encoding: 'utf8' });
      if (probe.status !== 0) {
        throw new Error(`Node strict probe failed (${probe.status}): ${probe.stderr || probe.stdout}`);
      }
      expect(probe.status).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      if (childPid > 1) {
        try { process.kill(childPid, 'SIGKILL'); } catch { /* already dead */ }
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
