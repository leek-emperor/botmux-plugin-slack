import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { canonicalSlackPath, slackConfigPath, slackRoot } from '../../im/slack/config/discovery.js';
import { readSlackLogStreams, resolveSlackLogFiles } from '../../im/slack/config/logs.js';
import { legacyBotmuxLogDir } from '../../shared/legacy-log-dir.js';
import { detectSandboxContext, type SandboxContext } from '../../shared/sandbox-host-hint.js';
import { readSlackConfiguration } from '../../im/slack/config/store.js';
import { readSlackCredentials, slackConnectionKey } from '../../im/slack/config/config.js';
import { listSlackFleetConnections } from '../../im/slack/config/fleet-members.js';
import { inspectSlackRuntime, readSlackRuntime } from '../../im/slack/config/runtime.js';
import { runSlackGateway } from '../../im/slack/gateway/command.js';
import { verifySlackBotIdentity } from '../../im/slack/protocol/http.js';
import { runSlackIdentify } from './identify.js';
import { productionSlackLifecycleDeps, runSlackLifecycle, type SlackLifecycleDeps } from './lifecycle.js';
import { slackCliFailure } from './errors.js';

export const SLACK_USAGE = `用法：
  botmux slack setup                              交互式配对（双 Token 均不回显）
  botmux slack --config <配置文件>                前台运行已配对连接
  botmux slack start|stop|restart <成员名或配置ID>
  botmux slack start|stop|restart --config <配置文件>
  botmux slack status [--json]
  botmux slack logs --config <配置文件> [--core] [--lines 100]
  botmux slack identify --config <配置文件> --output <新文件>
  botmux slack identify --secret-file <私有JSON文件> --output <新文件>
  botmux slack identify --app-token-env <SLACK_...> --bot-token-env <SLACK_...> --output <新文件>
凭据不接受明文命令行参数。`;

export async function runSlackCli(args: string[], options: {
  signal?: AbortSignal;
  print?: (line: string) => void;
  note?: (line: string) => void;
  root?: string;
  logDir?: string;
  sandbox?: SandboxContext;
  inspectRuntime?: typeof inspectSlackRuntime;
  env?: NodeJS.ProcessEnv;
  controller?: SlackLifecycleDeps;
  gateway?: typeof runSlackGateway;
  request?: typeof fetch;
} = {}): Promise<number> {
  const print = options.print ?? console.log;
  const env = { ...process.env, ...options.env };
  const context = options.sandbox ?? detectSandboxContext(env);
  const requireHost = () => {
    if (context.inSandbox) throw new Error('slack_host_required');
  };
  try {
    const root = canonicalSlackPath(options.root ?? slackRoot(env));
    const { values, positionals } = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        output: { type: 'string' },
        'secret-file': { type: 'string' },
        'app-token-env': { type: 'string' },
        'bot-token-env': { type: 'string' },
        lines: { type: 'string' },
        core: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) {
      print(SLACK_USAGE);
      return 0;
    }
    const [op, target, ...extra] = positionals;
    if (extra.length) throw new Error('usage');
    const only = (...keys: string[]) => {
      if (Object.keys(values).some(key => !keys.includes(key))) throw new Error('usage');
    };

    if (op === 'status') {
      only('json');
      if (target) throw new Error('usage');
      let connections;
      try { connections = listSlackFleetConnections(root); }
      catch { throw new Error('slack_status_unavailable'); }
      const rows = connections.map(connection => {
        let phase = 'unknown';
        try {
          const runtime = readSlackRuntime(join(dirname(connection.file), 'runtime.json'), root);
          if (context.hostProcessesHidden) {
            // keep unknown across private PID namespace
          } else if (!runtime) {
            phase = context.inSandbox ? 'unknown' : 'offline';
          } else if (runtime.configId === connection.configId) {
            const inspection = (options.inspectRuntime ?? inspectSlackRuntime)(runtime);
            phase = inspection.status === 'exact' ? runtime.phase : inspection.status === 'stale' ? 'offline' : 'unknown';
          }
        } catch { /* unknown is not offline */ }
        return { member: connection.memberName, configId: connection.configId, desired: connection.desired, phase };
      });
      print(values.json ? JSON.stringify(rows) : rows.map(row => `${row.member}  ${row.desired}  ${row.phase}`).join('\n') || '尚无 Slack 连接。');
      if (context.inSandbox) {
        (options.note ?? console.error)('当前为沙盒只读视图；宿主状态可能不可见。请在宿主终端执行 botmux slack status 确认，不要据此重启。');
      }
      return 0;
    }

    if (op === 'start' || op === 'stop' || op === 'restart') {
      only('config', 'json');
      if (Boolean(target) === Boolean(values.config)) throw new Error('usage');
      requireHost();
      const controller = options.controller ?? productionSlackLifecycleDeps(root, env, options.signal);
      const result = await runSlackLifecycle({
        op,
        target: values.config ? resolve(values.config) : target!,
        root,
        ...(options.signal ? { signal: options.signal } : {}),
      }, controller);
      print(values.json ? JSON.stringify(result) : result.message);
      return result.ok ? 0 : 1;
    }

    if (op === 'identify') {
      only('config', 'output', 'secret-file', 'app-token-env', 'bot-token-env');
      if (!values.output || target) throw new Error('usage');
      requireHost();
      let expectedTeamId: string | undefined;
      let expectedBotUserId: string | undefined;
      let expectedAppId: string | undefined;
      let botRoot: string;
      let credentials: () => ReturnType<typeof readSlackCredentials>;

      if (values.config) {
        if (values['secret-file'] || values['app-token-env'] || values['bot-token-env']) throw new Error('usage');
        const config = readSlackConfiguration(resolve(values.config), root).config;
        expectedTeamId = config.teamId;
        expectedBotUserId = config.botUserId;
        expectedAppId = config.appId;
        botRoot = dirname(slackConfigPath(slackConnectionKey(config.teamId, config.botUserId), root));
        credentials = () => readSlackCredentials(config, env);
      } else {
        const hasFile = Boolean(values['secret-file']);
        const appEnv = values['app-token-env'];
        const botEnv = values['bot-token-env'];
        const hasAnyEnv = Boolean(appEnv) || Boolean(botEnv);
        const hasBothEnv = Boolean(appEnv) && Boolean(botEnv);
        if (
          hasFile === hasAnyEnv
          || (!hasFile && !hasBothEnv)
          || (appEnv && !/^SLACK_[A-Z0-9_]+$/.test(appEnv))
          || (botEnv && !/^SLACK_[A-Z0-9_]+$/.test(botEnv))
          || (appEnv && botEnv && appEnv === botEnv)
        ) {
          throw new Error('usage');
        }
        const reference = {
          secretFile: values['secret-file'] ? resolve(values['secret-file']) : undefined,
          appTokenEnv: appEnv,
          botTokenEnv: botEnv,
        };
        credentials = () => readSlackCredentials(reference, env);
        const botAuth = await verifySlackBotIdentity(options.request ?? fetch, credentials().botToken, options.signal);
        expectedTeamId = botAuth.teamId;
        expectedBotUserId = botAuth.botUserId;
        expectedAppId = botAuth.appId;
        botRoot = dirname(slackConfigPath(slackConnectionKey(botAuth.teamId, botAuth.botUserId), root));
      }

      await runSlackIdentify({
        expectedTeamId,
        expectedBotUserId,
        ...(expectedAppId ? { expectedAppId } : {}),
        credentials,
        botRoot,
        output: resolve(values.output),
        signal: options.signal,
        onChallenge: code => print(`请在与该机器人的私聊（Direct Message）发送完整验证码：${code}`),
      }, { request: options.request });
      print(`身份验证结果已写入私有文件：${resolve(values.output)}（未修改权限名单）`);
      return 0;
    }

    if (op === 'logs') {
      only('config', 'lines', 'core');
      if (!values.config || target) throw new Error('usage');
      const lines = values.lines ? Number(values.lines) : 100;
      if (!Number.isInteger(lines) || lines < 1 || lines > 2000) throw new Error('usage');
      const input = {
        file: values.config,
        root,
        logDir: options.logDir ?? join(root, 'logs') ?? legacyBotmuxLogDir(env),
        source: values.core ? ('core' as const) : ('gateway' as const),
        lines,
      };
      const files = resolveSlackLogFiles(input);
      const streams = readSlackLogStreams(input);
      const base = files.out.slice(0, -'-out.log'.length);
      let found = false;
      let failed = false;
      for (const kind of ['out', 'err'] as const) {
        const log = files[kind];
        const stream = streams[kind];
        if (stream.status === 'ok') {
          found = true;
          print(`--- ${log} ---\n${stream.text}`);
        } else if (stream.status === 'unreadable') {
          failed = true;
          print(`无法安全读取日志：${log}，请检查文件类型和权限。`);
        }
      }
      if (!found && !failed) print(`尚无日志文件：${base}-{out,err}.log。前台网关输出在启动终端。`);
      if (context.inSandbox) (options.note ?? console.error)('沙盒可能无法读取宿主日志；请在宿主终端执行同一 logs 命令核查。');
      return failed ? 1 : 0;
    }

    if (!op && values.config) {
      only('config');
      requireHost();
      return await (options.gateway ?? runSlackGateway)(resolve(values.config), {
        ...(options.signal ? { signal: options.signal } : {}),
        env,
      });
    }
    throw new Error('usage');
  } catch (error) {
    const failure = slackCliFailure(error);
    print(failure.message);
    if (failure.usage) print(SLACK_USAGE);
    return failure.exitCode;
  }
}
