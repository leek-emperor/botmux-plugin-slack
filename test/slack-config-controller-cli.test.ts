import { describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { allocateSlackCorePortRanges, SLACK_WEB_PROXY_RANGE_START } from '../src/im/slack/config/core-port-ranges.js';
import { readSlackCredentials, slackConnectionKey } from '../src/im/slack/config/config.js';
import { slackConfigId, slackConfigPath, slackRoot } from '../src/im/slack/config/discovery.js';
import { commitSlackConfiguration } from '../src/im/slack/config/store.js';
import { startSlackControllerServer } from '../src/service/controller.js';
import { createSlackControllerClient } from '../src/plugin/slack/controller-contract.js';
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
});
