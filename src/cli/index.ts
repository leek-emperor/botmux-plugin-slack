import {
  NATIVE_GATEWAY_CORE_LAUNCH_ENV,
  parseNativeGatewayCoreLaunch,
  type NativeGatewayCoreLaunch,
} from '@botmux-ai/native-gateway-sdk';
import { runSlackCli } from './slack/command.js';
import { runSlackSetup } from './slack/setup.js';
import type { runSlackGateway } from '../im/slack/gateway/command.js';
import type { SlackLifecycleDeps } from './slack/lifecycle.js';
import type { SandboxContext } from '../shared/sandbox-host-hint.js';

export interface SlackCliRunContext {
  args: readonly string[];
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  root?: string;
  logDir?: string;
  sandbox?: SandboxContext;
  print?: (line: string) => void;
  note?: (line: string) => void;
  controller?: SlackLifecycleDeps;
  gateway?: typeof runSlackGateway;
  setup?: typeof runSlackSetup;
  request?: typeof fetch;
}

export interface SlackCliPluginApi {
  nativeGateway?: {
    coreLaunch?: NativeGatewayCoreLaunch | string;
  };
}

export async function run(ctx: SlackCliRunContext, api: SlackCliPluginApi = {}): Promise<number> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...ctx.env };
  const supplied = api.nativeGateway?.coreLaunch;
  if (supplied !== undefined) {
    env[NATIVE_GATEWAY_CORE_LAUNCH_ENV] = JSON.stringify(parseNativeGatewayCoreLaunch(supplied));
  }
  const options = {
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    env,
    ...(ctx.root ? { root: ctx.root } : {}),
    ...(ctx.logDir ? { logDir: ctx.logDir } : {}),
    ...(ctx.sandbox ? { sandbox: ctx.sandbox } : {}),
    ...(ctx.print ? { print: ctx.print } : {}),
    ...(ctx.note ? { note: ctx.note } : {}),
    ...(ctx.controller ? { controller: ctx.controller } : {}),
    ...(ctx.gateway ? { gateway: ctx.gateway } : {}),
    ...(ctx.request ? { request: ctx.request } : {}),
  };
  if (ctx.args[0] === 'setup' && ctx.args.length === 1) {
    return (ctx.setup ?? runSlackSetup)({
      ...(ctx.root ? { root: ctx.root } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(ctx.request ? { request: ctx.request } : {}),
      env,
    });
  }
  return runSlackCli([...ctx.args], options);
}

const handler = { run };
export default { slack: handler, 'slack-plugin': handler };
