import { realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runSlackGateway } from '../im/slack/gateway/command.js';
import { createSlackGateway } from '../im/slack/gateway/runtime.js';
import { SLACK_GATEWAY_NO_RESTART_EXIT_CODE } from '../im/slack/contract/fleet-member.js';
import {
  SLACK_PLUGIN_ID,
  SLACK_PLUGIN_ID_ENV,
  SLACK_PLUGIN_TOKEN_ENV,
} from '../plugin/slack/controller-contract.js';
import {
  parseSlackControllerPort,
  startSlackControllerServer,
  type SlackControllerServer,
} from './controller.js';

type GatewayOptions = NonNullable<Parameters<typeof runSlackGateway>[1]>;
type GatewayFactory = NonNullable<GatewayOptions['createGateway']>;

async function loadFencedGatewayFactory(env: NodeJS.ProcessEnv, file: string): Promise<GatewayFactory | undefined> {
  const source = env.BOTMUX_SLACK_GATEWAY_FACTORY;
  if (source === undefined) return undefined;
  if (env.BOTMUX_FENCED_RUN !== '1' || !isAbsolute(source)) throw new Error('slack_gateway_factory_forbidden');
  const loaded = await import(pathToFileURL(resolve(source)).href) as {
    createGateway?: (input: {
      options: { configFile: string; env: NodeJS.ProcessEnv };
      createProductionGateway: typeof createSlackGateway;
    }) => GatewayFactory | Promise<GatewayFactory>;
  };
  if (typeof loaded.createGateway !== 'function') throw new Error('slack_gateway_factory_invalid');
  const factory = await loaded.createGateway({
    options: { configFile: file, env: { ...env } },
    createProductionGateway: createSlackGateway,
  });
  if (typeof factory !== 'function') throw new Error('slack_gateway_factory_invalid');
  return factory;
}

export async function runSlackServiceRunner(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (argv[0] === 'gateway') {
    if (argv.length !== 3 || argv[1] !== '--config' || !argv[2]) return SLACK_GATEWAY_NO_RESTART_EXIT_CODE;
    const file = resolve(argv[2]);
    try {
      const createGateway = await loadFencedGatewayFactory(env, file);
      const abort = new AbortController();
      const stop = () => abort.abort();
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      try {
        return await runSlackGateway(file, {
          env,
          signal: abort.signal,
          ...(createGateway ? { createGateway } : {}),
        });
      } finally {
        process.removeListener('SIGTERM', stop);
        process.removeListener('SIGINT', stop);
      }
    } catch {
      return SLACK_GATEWAY_NO_RESTART_EXIT_CODE;
    }
  }
  if (argv.length) return SLACK_GATEWAY_NO_RESTART_EXIT_CODE;
  const token = env[SLACK_PLUGIN_TOKEN_ENV];
  const pluginId = env[SLACK_PLUGIN_ID_ENV];
  if (!token || pluginId !== SLACK_PLUGIN_ID) throw new Error('slack_controller_auth_invalid');
  let service: SlackControllerServer | undefined;
  let pendingSignal: NodeJS.Signals | undefined;
  const finishClose = (target: SlackControllerServer, signal: NodeJS.Signals) => {
    void target.close().then(
      () => { process.exitCode = signal === 'SIGINT' ? 130 : 0; },
      () => { process.exitCode = 1; },
    );
  };
  const requestClose = (signal: NodeJS.Signals) => {
    if (pendingSignal) return;
    pendingSignal = signal;
    if (service) finishClose(service, signal);
  };
  const onTerm = () => requestClose('SIGTERM');
  const onInt = () => requestClose('SIGINT');
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);
  try {
    service = await startSlackControllerServer({
      token,
      pluginId,
      port: parseSlackControllerPort(env),
      root: env.BOTMUX_SLACK_ROOT,
      process: { runnerFile: fileURLToPath(import.meta.url), env },
    });
  } catch (error) {
    process.removeListener('SIGTERM', onTerm);
    process.removeListener('SIGINT', onInt);
    throw error;
  }
  if (pendingSignal) finishClose(service, pendingSignal);
  return 0;
}

export function isSlackRunnerMain(argument: string | undefined, moduleFile = fileURLToPath(import.meta.url)): boolean {
  if (!argument) return false;
  try { return realpathSync(argument) === realpathSync(moduleFile); }
  catch { return resolve(argument) === resolve(moduleFile); }
}

if (isSlackRunnerMain(process.argv[1])) {
  void runSlackServiceRunner().catch(() => {
    console.error('[slack] controller failed');
    process.exitCode = 1;
  });
}
