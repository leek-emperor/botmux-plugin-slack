import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { ALL_CLI_IDS } from '../../shared/cli-ids.js';
import {
  ensureSlackPrivateDirectory,
  readSlackPrivateText,
  slackConfigPath,
  slackRoot,
} from '../../im/slack/config/discovery.js';
import {
  isValidSlackAppToken,
  isValidSlackBotToken,
  slackConnectionKey,
} from '../../im/slack/config/config.js';
import { commitSlackConfiguration } from '../../im/slack/config/store.js';
import { withSlackInstanceLock } from '../../im/slack/config/instance-lock.js';
import { listSlackFleetConnections } from '../../im/slack/config/fleet-members.js';
import { parseSlackRuntimeConfig } from '../../im/slack/contract/runtime-config.js';
import { withFileLock } from '../../shared/file-lock.js';
import { verifySlackBotIdentity } from '../../im/slack/protocol/http.js';
import { runSlackIdentityChallenge } from '../../im/slack/protocol/identity-challenge.js';
import { createSlackPrompter, type SlackPrompter } from './prompter.js';
import { slackCliFailure } from './errors.js';

function registeredPorts(root: string): Set<number> {
  try {
    const ports = new Set<number>();
    for (const connection of listSlackFleetConnections(root)) {
      if (connection.config.presence === 'missing') continue;
      if (connection.config.presence !== 'present') throw new Error();
      ports.add(parseSlackRuntimeConfig(JSON.parse(connection.config.text)).managedCore.port);
    }
    return ports;
  } catch {
    throw new Error('slack_setup_registry_unavailable');
  }
}

export async function runSlackSetup(options: {
  interactive?: boolean;
  root?: string;
  signal?: AbortSignal;
  prompter?: SlackPrompter;
  request?: typeof fetch;
  challenge?: typeof runSlackIdentityChallenge;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<number> {
  if (!(options.interactive ?? (process.stdin.isTTY && process.stdout.isTTY))) {
    console.error('Slack setup 需要交互终端。');
    return 2;
  }
  const p = options.prompter ?? createSlackPrompter();
  const root = options.root ?? slackRoot(options.env);
  let appToken = '';
  let botToken = '';
  try {
    const ask = async (label: string, settings?: Parameters<SlackPrompter['ask']>[1]) => {
      if (options.signal?.aborted) throw new Error('cancelled');
      const prompt = p.ask(label, { ...settings, signal: options.signal });
      const answer = await (options.signal
        ? new Promise<string | null>((resolvePrompt, rejectPrompt) => {
            const onAbort = () => resolvePrompt(null);
            options.signal!.addEventListener('abort', onAbort, { once: true });
            prompt.then(
              value => { options.signal!.removeEventListener('abort', onAbort); resolvePrompt(value); },
              error => { options.signal!.removeEventListener('abort', onAbort); rejectPrompt(error); },
            );
          })
        : prompt);
      if (answer === null || options.signal?.aborted) throw new Error('cancelled');
      return answer;
    };

    p.write('先在 Slack API 后台创建应用，开启 Socket Mode（connections:write）、订阅 message.im / app_mention 并安装到工作区。本向导不会自动创建平台应用。');
    appToken = (await ask('App-Level Token（xapp-...，不回显）', { hidden: true })).trim();
    if (!isValidSlackAppToken(appToken)) throw new Error('slack_identify_connection_failed');
    botToken = (await ask('Bot User OAuth Token（xoxb-...，不回显）', { hidden: true })).trim();
    if (!isValidSlackBotToken(botToken)) throw new Error('slack_identify_connection_failed');

    let botAuth;
    try {
      botAuth = await verifySlackBotIdentity(options.request ?? fetch, botToken, options.signal);
    } catch {
      throw new Error('slack_identify_connection_failed');
    }
    const connectionKey = slackConnectionKey(botAuth.teamId, botAuth.botUserId);
    const file = slackConfigPath(connectionKey, root);
    if (readSlackPrivateText(file, root) !== undefined) throw new Error('already_configured');

    const defaultLabel = botAuth.teamName ? `Slack (${botAuth.teamName})` : 'Slack';
    const displayName = (await ask('本地显示名称', { defaultValue: defaultLabel })).trim();
    if (!displayName) throw new Error('invalid');
    const cli = (await ask(`CLI (${ALL_CLI_IDS.join(', ')})`, { defaultValue: 'codex' })).trim();
    if (!(ALL_CLI_IDS as readonly string[]).includes(cli)) throw new Error('invalid');
    const workingDirectory = realpathSync(resolve(await ask('项目目录', { defaultValue: process.cwd() })));
    if (!statSync(workingDirectory).isDirectory()) throw new Error('invalid');
    const backend = (await ask('会话后端 pty/hc/tmux', { defaultValue: 'pty' })).trim();
    if (backend !== 'hc' && backend !== 'pty' && backend !== 'tmux') throw new Error('invalid');
    const groupSessionMode = (await ask('频道会话模式 per_thread/per_user/shared', { defaultValue: 'per_thread' })).trim();
    if (groupSessionMode !== 'per_thread' && groupSessionMode !== 'per_user' && groupSessionMode !== 'shared') {
      throw new Error('invalid');
    }
    const model = (await ask('模型（留空使用 CLI 默认）')).trim();
    const ports = registeredPorts(root);
    let suggestedPort = 19_230;
    while (ports.has(suggestedPort) && suggestedPort <= 65_535) suggestedPort++;
    if (suggestedPort > 65_535) throw new Error('slack_setup_port_conflict');
    const port = Number(await ask('专用 Core 端口（已跳过已登记端口；启动时检查实际占用）', { defaultValue: String(suggestedPort) }));
    if (!Number.isInteger(port) || port < 1024 || port > 65_535) throw new Error('invalid');
    if (ports.has(port)) throw new Error('slack_setup_port_conflict');
    if ((await ask('确认配对并将发送挑战码的 Slack 账号设为管理员？输入 yes 继续', { defaultValue: 'no' })).trim() !== 'yes') {
      p.write('已取消，未写入配置。');
      return 0;
    }

    ensureSlackPrivateDirectory(root);
    const botRoot = dirname(file);
    ensureSlackPrivateDirectory(botRoot, root);
    await withSlackInstanceLock(botRoot, async () => {
      if (readSlackPrivateText(file, root) !== undefined) throw new Error('already_configured');
      const identity = await (options.challenge ?? runSlackIdentityChallenge)({
        appToken: () => appToken,
        botToken: () => botToken,
        expectedTeamId: botAuth.teamId,
        expectedBotUserId: botAuth.botUserId,
        ...(botAuth.appId ? { expectedAppId: botAuth.appId } : {}),
        signal: options.signal,
        request: options.request,
        onChallenge: code => p.write(`请使用预期管理员 Slack 账号私聊该机器人（Direct Message），发送完整验证码：${code}`),
      });
      await withFileLock(join(root, 'configuration'), async () => {
        if (options.signal?.aborted) throw new Error('cancelled');
        if (readSlackPrivateText(file, root) !== undefined) throw new Error('already_configured');
        if (registeredPorts(root).has(port)) throw new Error('slack_setup_port_conflict');
        await commitSlackConfiguration({
          file,
          root,
          expectedRaw: undefined,
          credentials: { appToken, botToken },
          value: {
            version: 1,
            teamId: identity.teamId,
            botUserId: identity.botUserId,
            ...(identity.appId ? { appId: identity.appId } : {}),
            ...(identity.botId ? { botId: identity.botId } : {}),
            allowedUsers: [identity.adminUserId],
            admins: [identity.adminUserId],
            groupSessionMode,
            displayName,
            appTokenEnv: 'SLACK_SETUP_APP_TOKEN',
            botTokenEnv: 'SLACK_SETUP_BOT_TOKEN',
            managedCore: {
              botId: `local_slack_${createHash('sha256').update(connectionKey).digest('hex').slice(0, 16)}`,
              cli,
              backend,
              workingDirectory,
              stateDir: join(botRoot, 'core-data'),
              port,
              ...(model ? { model } : {}),
            },
          },
        });
      });
    });
    p.write(`配置已保存（尚未启动）：${file}`);
    const shellFile = `'${file.replace(/'/g, "'\\''")}'`;
    p.write(`下一步：botmux slack start --config ${shellFile}。若宿主服务尚未启动，先执行 botmux start。`);
    return 0;
  } catch (error) {
    const failure = slackCliFailure(error);
    p.write(failure.message);
    return failure.exitCode;
  } finally {
    appToken = '';
    botToken = '';
  }
}
