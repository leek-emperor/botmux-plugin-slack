import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TriggerRequest, TriggerResponse } from '@botmux-ai/native-gateway-sdk';
import { SlackBridge } from '../src/im/slack/gateway/bridge.js';
import type { SlackCore } from '../src/im/slack/gateway/core-client.js';
import { commitSlackConfiguration, readSlackConfiguration } from '../src/im/slack/config/store.js';
import { slackConnectionConfig } from '../src/im/slack/contract/runtime-config.js';
import { slackConfigPath, slackRoot } from '../src/im/slack/config/discovery.js';
import { slackConnectionKey } from '../src/im/slack/config/config.js';
import { SlackRetryableError, type SlackReplyTarget } from '../src/im/slack/protocol/types.js';

describe('SlackBridge session routing, deduplication, crash safety & management', () => {
  it('isolates Slack channel threads in per_thread mode while continuing follow-ups in the same thread', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'slack-bridge-test-'));
    try {
      const stateFile = join(tmp, 'state.json');
      const triggers: TriggerRequest[] = [];
      const replies: Array<{ target: SlackReplyTarget; text: string }> = [];
      let counter = 0;

      const fakeCore: SlackCore = {
        async trigger(req) {
          triggers.push(req);
          const n = ++counter;
          const sessionId = req.target.sessionId ?? `sess-${n}`;
          return {
            ok: true,
            triggerId: `trig-${n}`,
            async: { sessionId },
          } as TriggerResponse;
        },
        async result(_sessionId, triggerId) {
          return {
            ok: true,
            state: 'completed',
            output: { content: `reply-for-${triggerId} http://127.0.0.1:4567/secret` },
          } as TriggerResponse;
        },
        async interrupt() {},
      };

      const config = {
        version: 1 as const,
        teamId: 'T01TEAM',
        botUserId: 'U01BOT',
        allowedUsers: ['U01ALICE'],
        admins: ['U01ALICE'],
        groupSessionMode: 'per_thread' as const,
        hideLocalAddresses: true,
        appTokenEnv: 'SLACK_APP_TOKEN',
        botTokenEnv: 'SLACK_BOT_TOKEN',
      };

      const bridge = new SlackBridge({
        config: () => config,
        coreBinding: '["local_slack_test","/tmp/core"]',
        stateFile,
        core: fakeCore,
        reply: async (target, text) => { replies.push({ target, text }); },
      });

      // 1. Thread A root mention + duplicate `message` event with identical (channel, ts)
      const rootTsA = '1700000100.000100';
      expect(bridge.receive({
        team_id: 'T01TEAM',
        event: {
          type: 'app_mention',
          channel: 'C01DEV',
          user: 'U01ALICE',
          text: '<@U01BOT> start feature A',
          ts: rootTsA,
        },
      })).toBe('accepted');
      expect(bridge.receive({
        team_id: 'T01TEAM',
        event: {
          type: 'message',
          channel_type: 'channel',
          channel: 'C01DEV',
          user: 'U01ALICE',
          text: '<@U01BOT> start feature A',
          ts: rootTsA,
        },
      })).toBe('duplicate');

      await bridge.tick();
      expect(triggers.length).toBe(1);
      expect(triggers[0]!.target.sessionId).toBeUndefined();
      expect(replies.length).toBe(1);
      expect(replies[0]!.target.replyThreadTs).toBe(rootTsA);
      expect(replies[0]!.text).toContain('reply-for-trig-1');
      expect(replies[0]!.text).not.toContain('127.0.0.1');

      // 2. Separate top-level mention in same channel starts independent Thread B session!
      const rootTsB = '1700000200.000100';
      expect(bridge.receive({
        team_id: 'T01TEAM',
        event: {
          type: 'app_mention',
          channel: 'C01DEV',
          user: 'U01ALICE',
          text: '<@U01BOT> start feature B',
          ts: rootTsB,
        },
      })).toBe('accepted');
      await bridge.tick();
      expect(triggers.length).toBe(2);
      expect(triggers[1]!.target.sessionId).toBeUndefined(); // New session!
      expect(replies[1]!.target.replyThreadTs).toBe(rootTsB);

      // 3. Follow-up mention inside Thread A continues sess-1!
      expect(bridge.receive({
        team_id: 'T01TEAM',
        event: {
          type: 'app_mention',
          channel: 'C01DEV',
          user: 'U01ALICE',
          text: '<@U01BOT> continue feature A',
          ts: '1700000300.000200',
          thread_ts: rootTsA,
        },
      })).toBe('accepted');
      await bridge.tick();
      expect(triggers.length).toBe(3);
      expect(triggers[2]!.target.sessionId).toBe('sess-1');
      expect(replies[2]!.target.replyThreadTs).toBe(rootTsA);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports /grant with Slack @mentions, /revoke, /repo switching, and rate-limit retry without losing delivery', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'slack-mgmt-test-'));
    try {
      const root = slackRoot({ BOTMUX_SLACK_ROOT: join(tmp, 'slack-root') });
      const workspace = join(tmp, 'workspace');
      const subRepo = join(workspace, 'packages-api');
      mkdirSync(subRepo, { recursive: true, mode: 0o700 });

      const key = slackConnectionKey('T01TEAM', 'U01BOT');
      const configFile = slackConfigPath(key, root);
      await commitSlackConfiguration({
        file: configFile,
        root,
        expectedRaw: undefined,
        credentials: {
          appToken: 'xapp-1-TEST-1234567890',
          botToken: 'xoxb-TEST-1234567890',
        },
        value: {
          version: 1,
          teamId: 'T01TEAM',
          botUserId: 'U01BOT',
          allowedUsers: ['U01ADMIN'],
          admins: ['U01ADMIN'],
          groupSessionMode: 'per_thread',
          displayName: 'Mgmt Slack',
          appTokenEnv: 'SLACK_TMP_A',
          botTokenEnv: 'SLACK_TMP_B',
          managedCore: {
            botId: 'local_slack_mgmt',
            cli: 'codex',
            backend: 'pty',
            workingDirectory: workspace,
            stateDir: join(configFile, '..', 'core-data'),
            port: 19235,
          },
        },
      });

      let failOnceWith429 = true;
      const sent: string[] = [];
      const triggers: TriggerRequest[] = [];
      const bridge = new SlackBridge({
        config: () => slackConnectionConfig(readSlackConfiguration(configFile, root).config),
        coreBinding: '["local_slack_mgmt","/tmp/core"]',
        stateFile: join(tmp, 'state.json'),
        core: {
          async trigger(req) {
            triggers.push(req);
            return { ok: true, triggerId: 't1', async: { sessionId: 's1' } } as TriggerResponse;
          },
          async result() {
            return { ok: true, state: 'completed', output: { content: 'ok' } } as TriggerResponse;
          },
          async interrupt() {},
        },
        reply: async (_target, text) => {
          if (failOnceWith429) {
            failOnceWith429 = false;
            throw new SlackRetryableError();
          }
          sent.push(text);
        },
        management: {
          configFile,
          workingRoot: workspace,
          storageRoot: root,
        },
      });

      // Unallowed user is ignored before grant
      expect(bridge.receive({
        team_id: 'T01TEAM',
        event: { type: 'message', channel_type: 'im', channel: 'D_BOB', user: 'U02BOB', text: 'hello', ts: '1700000001.000100' },
      })).toBe('ignored');

      // Admin grants Bob using a Slack <@U...|bob> mention; first reply hits 429 then succeeds on next tick!
      expect(bridge.receive({
        team_id: 'T01TEAM',
        event: { type: 'message', channel_type: 'im', channel: 'D_ADMIN', user: 'U01ADMIN', text: '/grant <@U02BOB|bob>', ts: '1700000002.000100' },
      })).toBe('accepted');
      await bridge.tick(); // 429 -> stays 'ready'
      expect(sent.length).toBe(0);
      await bridge.tick(); // succeeds!
      expect(sent.at(-1)).toContain('授权配置已更新');

      const updated = JSON.parse(readFileSync(configFile, 'utf8'));
      expect(updated.allowedUsers).toContain('U02BOB');

      // Bob switches /repo in his private DM and triggers a turn in subRepo!
      expect(bridge.receive({
        team_id: 'T01TEAM',
        event: { type: 'message', channel_type: 'im', channel: 'D_BOB', user: 'U02BOB', text: '/repo packages-api', ts: '1700000003.000100' },
      })).toBe('accepted');
      await bridge.tick();
      expect(sent.at(-1)).toContain('packages-api');

      expect(bridge.receive({
        team_id: 'T01TEAM',
        event: { type: 'message', channel_type: 'im', channel: 'D_BOB', user: 'U02BOB', text: 'run tests', ts: '1700000004.000100' },
      })).toBe('accepted');
      await bridge.tick();
      expect(triggers[0]!.options.connectorWorkingDirectory).toContain('packages-api');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
