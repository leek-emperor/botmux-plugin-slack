import { dirname, join } from 'node:path';
import { listSlackFleetConnections } from '../../im/slack/config/fleet-members.js';
import { canonicalSlackPath, slackRoot } from '../../im/slack/config/discovery.js';
import { setSlackDesiredState } from '../../im/slack/config/fleet-desired-state.js';
import { inspectSlackRuntime, readSlackRuntime } from '../../im/slack/config/runtime.js';
import {
  SlackControllerRequestError,
  type SlackControllerClient,
} from '../../plugin/slack/controller-contract.js';
import { createSlackControllerClientFromDisk } from '../../plugin/slack/controller-descriptor.js';
import { slackLifecycleObservationBudget } from '../../dashboard/slack/lifecycle-cli.js';

export type SlackLifecycleReason =
  | 'not_found'
  | 'unmanaged_instance'
  | 'fleet_down'
  | 'stop_unconfirmed'
  | 'start_unconfirmed'
  | 'unconfirmed';

export type SlackLifecycleDeps = Pick<SlackControllerClient, 'action'> & {
  inspectRuntime?: typeof inspectSlackRuntime;
};

export interface SlackLifecycleResult {
  ok: boolean;
  message: string;
  member?: string;
  reason?: SlackLifecycleReason;
}

const REASONS = new Set<SlackLifecycleReason>([
  'not_found',
  'unmanaged_instance',
  'fleet_down',
  'stop_unconfirmed',
  'start_unconfirmed',
  'unconfirmed',
]);

export function productionSlackLifecycleDeps(
  root: string,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): SlackLifecycleDeps {
  return {
    action: async (id, action) => {
      const deadline = AbortSignal.timeout(slackLifecycleObservationBudget(action));
      const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const fetchWithSignal = (input: RequestInfo | URL, init: RequestInit = {}) => fetch(input, {
        ...init,
        signal: init.signal ? AbortSignal.any([init.signal, requestSignal]) : requestSignal,
      });
      return createSlackControllerClientFromDisk({
        root,
        ...(env ? { env } : {}),
        fetch: fetchWithSignal as typeof fetch,
      }).action(id, action);
    },
  };
}

function requestFailure(error: unknown, signal?: AbortSignal): SlackLifecycleReason {
  if (signal?.aborted) return 'unconfirmed';
  const name = (error as { name?: unknown })?.name;
  if (name === 'TimeoutError' || name === 'AbortError') return 'unconfirmed';
  if (error instanceof SlackControllerRequestError) {
    if (error.status === 404) return 'not_found';
    if (error.status === 503) return 'fleet_down';
    return REASONS.has(error.code as SlackLifecycleReason)
      ? (error.code as SlackLifecycleReason)
      : 'unconfirmed';
  }
  return 'fleet_down';
}

export async function runSlackLifecycle(input: {
  op: 'start' | 'stop' | 'restart';
  target: string;
  root?: string;
  signal?: AbortSignal;
}, deps?: SlackLifecycleDeps): Promise<SlackLifecycleResult> {
  const root = input.root ?? slackRoot();
  const controller = deps ?? productionSlackLifecycleDeps(root, undefined, input.signal);
  const connections = listSlackFleetConnections(root);
  const matches = connections.filter(item =>
    item.configId === input.target
    || item.memberName === input.target
    || item.file === canonicalSlackPath(input.target));
  if (matches.length !== 1) {
    return { ok: false, reason: 'not_found', message: '未找到唯一的已登记 Slack 连接。' };
  }
  const connection = matches[0]!;
  const member = connection.memberName;
  const runtime = readSlackRuntime(join(dirname(connection.file), 'runtime.json'), root);
  if (runtime && !runtime.supervised && (deps?.inspectRuntime ?? inspectSlackRuntime)(runtime).status !== 'stale') {
    return {
      ok: false,
      member,
      reason: 'unmanaged_instance',
      message: '该连接存在前台或外部非受管实例；请在原终端停止，不会强杀或接管。',
    };
  }
  const desired = input.op === 'stop' ? 'stopped' : 'running';
  try {
    await setSlackDesiredState(connection.configId, desired, root);
  } catch {
    return { ok: false, member, reason: 'unconfirmed', message: '运行意图未能持久保存；未向 controller 发起操作。' };
  }
  let outcome: { ok: boolean; reason?: SlackLifecycleReason };
  try {
    const response = await controller.action(connection.configId, input.op);
    const result = response?.result;
    if (!result || typeof result.ok !== 'boolean') {
      outcome = { ok: false, reason: 'unconfirmed' };
    } else {
      outcome = {
        ok: result.ok,
        ...(result.reason && REASONS.has(result.reason as SlackLifecycleReason)
          ? { reason: result.reason as SlackLifecycleReason }
          : !result.ok ? { reason: 'unconfirmed' } : {}),
      };
    }
  } catch (error) {
    outcome = { ok: false, reason: requestFailure(error, input.signal) };
  }
  if (outcome.ok) {
    return { ok: true, member, message: 'controller 操作已处理；实时在线状态请查看 botmux slack status。' };
  }
  const reason = outcome.reason ?? 'unconfirmed';
  if (reason === 'fleet_down') {
    return {
      ok: input.op === 'stop',
      member,
      reason,
      message: input.op === 'stop'
        ? '停止意图已保存；插件 controller 当前未运行。'
        : '运行意图已保存；插件 controller 当前未运行，请在宿主启动插件服务后核查 status。',
    };
  }
  return {
    ok: false,
    member,
    reason,
    message: 'controller 操作未确认；期望状态已保留，不会自动重放，请检查 status 与宿主日志。',
  };
}
