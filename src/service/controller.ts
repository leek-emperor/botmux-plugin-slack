import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { SlackConnectionAction } from '../im/slack/contract/dashboard-dto.js';
import { SlackDashboardConfig, SlackDashboardError } from '../dashboard/slack/config.js';
import { SlackDashboardManager } from '../dashboard/slack/manager.js';
import { slackDashboardLogs } from '../dashboard/slack/logs.js';
import {
  SLACK_CONTROLLER_BODY_LIMIT,
  SLACK_CONTROLLER_DEFAULT_PORT,
  SLACK_PLUGIN_ID,
  type SlackControllerActionResult,
  type SlackControllerHealth,
  type SlackDashboardSummary,
  type SlackLifecycleOutcome,
} from '../plugin/slack/controller-contract.js';
import {
  SlackProcessRegistry,
  type SlackProcessRegistryOptions,
} from './process-registry.js';
import {
  defaultSlackControllerTokenFile,
  deleteSlackControllerDescriptor,
  publishSlackControllerDescriptor,
  readSlackControllerDescriptor,
  type SlackControllerDescriptor,
} from '../plugin/slack/controller-descriptor.js';
import {
  inspectNativeGatewayProcess,
  nativeGatewayProcessRuntime,
} from '../shared/process-identity.js';
import {
  acquireFileLockSync,
  FileLockTimeoutError,
  type FileLockSyncLease,
} from '../shared/file-lock.js';
import { ensureSlackPrivateDirectory } from '../im/slack/config/discovery.js';

export function parseSlackControllerPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.BOTMUX_SLACK_CONTROLLER_PORT ?? env.PORT;
  if (raw === undefined || raw === '') return SLACK_CONTROLLER_DEFAULT_PORT;
  if (!/^\d+$/.test(raw)) throw new Error('slack_controller_port_invalid');
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error('slack_controller_port_invalid');
  }
  return port;
}

export function buildSlackDashboardSummary(
  rows: ReturnType<SlackDashboardManager['list']>,
): SlackDashboardSummary {
  const count = rows.length;
  if (!count) return { schemaVersion: 1, items: [] };
  const waiting = rows.some(row => row.message === 'waiting_for_legacy');
  const unknown = rows.some(row => row.gateway === 'unknown' || row.connection === 'unknown');
  const invalid = rows.some(row => row.configuration !== 'ready');
  const connected = rows.filter(row => row.connection === 'connected').length;
  const intendedOnline = rows.every(row => row.desired !== 'running' || row.connection === 'connected');
  const intentionallyStopped = rows.every(row => row.desired !== 'running' && row.connection === 'disconnected');
  const status = waiting || invalid || (!intendedOnline && !unknown)
    ? 'degraded'
    : unknown
      ? 'unknown'
      : connected > 0 && intendedOnline
        ? 'online'
        : intentionallyStopped ? 'offline' : 'degraded';
  const detail = waiting
    ? 'waiting_for_legacy'
    : status === 'online'
      ? 'connections_ready'
      : status === 'offline'
        ? 'connections_stopped'
        : status === 'unknown' ? 'state_unknown' : 'connections_degraded';
  return {
    schemaVersion: 1,
    items: [{ id: 'slack', label: 'Slack', status, detail, count }],
  };
}

export interface SlackControllerOptions {
  root?: string;
  registry?: SlackProcessRegistry;
  process?: Omit<SlackProcessRegistryOptions, 'root'>;
  now?: () => number;
}

export class SlackController {
  readonly registry: SlackProcessRegistry;
  readonly manager: SlackDashboardManager;
  readonly configuration: SlackDashboardConfig;

  constructor(readonly options: SlackControllerOptions) {
    this.registry = options.registry ?? new SlackProcessRegistry({
      ...options.process,
      root: options.root,
      runnerFile: options.process?.runnerFile ?? '',
    });
    this.manager = new SlackDashboardManager({
      root: options.root,
      host: this.registry,
      runtime: options.process?.runtime,
      now: options.now,
      runLifecycle: (action, id, hooks) => this.registry.runLifecycle(action, id, hooks),
    });
    this.configuration = new SlackDashboardConfig({ root: options.root });
  }

  async list(): Promise<{ connections: ReturnType<SlackDashboardManager['list']> }> {
    await this.registry.reconcile();
    return { connections: this.manager.list() };
  }

  async action(id: string, action: SlackConnectionAction): Promise<SlackControllerActionResult> {
    const { connection, result } = await this.manager.perform(action, id);
    return { connection, result };
  }

  async config(id: string) {
    return this.configuration.get(id);
  }

  async patch(id: string, body: unknown) {
    const result = await this.configuration.patch(id, body);
    let restartState: SlackControllerActionResult['connection']['restartState'] = 'unknown';
    try { restartState = this.manager.connection(id)?.restartState ?? 'unknown'; } catch { /* keep unknown */ }
    return { ...result, restartState };
  }

  logs(id: string, query: URLSearchParams) {
    return slackDashboardLogs(id, query, { root: this.options.root });
  }

  async health(): Promise<SlackControllerHealth> {
    try {
      const { connections } = await this.list();
      return {
        ok: true,
        status: 'ready',
        connections: connections.length,
        degraded: connections.filter(row =>
          row.configuration !== 'ready' || row.gateway === 'unknown' || row.message === 'waiting_for_legacy').length,
      };
    } catch {
      return { ok: true, status: 'ready', connections: 0, degraded: 1 };
    }
  }

  async summary(): Promise<SlackDashboardSummary> {
    try {
      return buildSlackDashboardSummary((await this.list()).connections);
    } catch {
      return {
        schemaVersion: 1,
        items: [{ id: 'slack', label: 'Slack', status: 'unknown', detail: 'state_unknown' }],
      };
    }
  }

  drain(): Promise<void> {
    return this.registry.drain();
  }
}

interface AuthOptions {
  token: string;
  pluginId?: string;
}

function equalSecret(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function authorized(req: IncomingMessage, options: AuthOptions): boolean {
  const pluginId = options.pluginId ?? SLACK_PLUGIN_ID;
  return pluginId === SLACK_PLUGIN_ID
    && req.headers['x-botmux-plugin-id'] === SLACK_PLUGIN_ID
    && typeof req.headers.authorization === 'string'
    && equalSecret(req.headers.authorization, `Bearer ${options.token}`);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'referrer-policy': 'no-referrer',
  });
  res.end(payload);
}

function failureStatus(error: unknown): { status: number; body: { error: string } } {
  if (error instanceof SlackDashboardError) return { status: error.status, body: { error: error.message } };
  return { status: 409, body: { error: 'slack_operation_failed' } };
}

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    if (tooLarge) continue;
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(buffer);
  }
  if (tooLarge) throw new SlackDashboardError(413, 'slack_body_too_large');
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw new SlackDashboardError(400, 'slack_invalid_json'); }
}

async function dispatch(
  controller: SlackController,
  req: IncomingMessage,
  res: ServerResponse,
  bodyLimit: number,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const method = req.method ?? 'GET';
  if (method === 'GET' && url.pathname === '/health') {
    send(res, 200, await controller.health());
    return;
  }
  if (method === 'GET' && url.pathname === '/connections') {
    send(res, 200, await controller.list());
    return;
  }
  if (method === 'GET' && url.pathname === '/botmux/dashboard-summary') {
    send(res, 200, await controller.summary());
    return;
  }
  const match = /^\/connections\/([a-f0-9]{64})\/(config|logs|start|stop|restart)$/.exec(url.pathname);
  if (!match) {
    send(res, 404, { error: 'slack_not_found' });
    return;
  }
  const [, id, operation] = match;
  if (operation === 'config' && method === 'GET') {
    send(res, 200, await controller.config(id!));
    return;
  }
  if (operation === 'config' && method === 'PATCH') {
    send(res, 200, await controller.patch(id!, await readJson(req, bodyLimit)));
    return;
  }
  if (operation === 'logs' && method === 'GET') {
    send(res, 200, controller.logs(id!, url.searchParams));
    return;
  }
  if (['start', 'stop', 'restart'].includes(operation!) && method === 'POST') {
    send(res, 200, await controller.action(id!, operation as SlackConnectionAction));
    return;
  }
  send(res, 404, { error: 'slack_not_found' });
}

export interface SlackControllerServerOptions extends SlackControllerOptions, AuthOptions {
  host?: string;
  port?: number;
  bodyLimit?: number;
  controller?: SlackController;
  reconcileIntervalMs?: number;
  descriptorStore?: {
    publish(root: string, descriptor: SlackControllerDescriptor): void | Promise<void>;
    delete(root: string, expected: SlackControllerDescriptor): boolean;
  };
}

export interface SlackControllerServer {
  readonly controller: SlackController;
  readonly server: Server;
  readonly port: number;
  close(): Promise<void>;
}

export async function startSlackControllerServer(
  options: SlackControllerServerOptions,
): Promise<SlackControllerServer> {
  if (!/^[A-Za-z0-9_-]{43,256}$/.test(options.token)) throw new Error('slack_controller_auth_invalid');
  const host = options.host ?? '127.0.0.1';
  if (host !== '127.0.0.1') throw new Error('slack_controller_loopback_required');
  const bodyLimit = options.bodyLimit ?? SLACK_CONTROLLER_BODY_LIMIT;
  if (!Number.isSafeInteger(bodyLimit) || bodyLimit < 1 || bodyLimit > 1024 * 1024) {
    throw new Error('slack_controller_body_limit_invalid');
  }
  const controller = options.controller ?? new SlackController(options);
  const root = controller.registry.root;
  ensureSlackPrivateDirectory(root);
  const descriptorStore = options.descriptorStore ?? {
    publish: publishSlackControllerDescriptor,
    delete: deleteSlackControllerDescriptor,
  };
  let lease: FileLockSyncLease;
  try {
    lease = acquireFileLockSync(join(root, 'controller'), { maxWaitMs: 0 });
  } catch (error) {
    if (error instanceof FileLockTimeoutError) throw new Error('slack_controller_already_running');
    throw error;
  }
  let server: Server | undefined;
  let descriptor: SlackControllerDescriptor | undefined;
  try {
    const previous = readSlackControllerDescriptor(root);
    if (previous) {
      const inspected = inspectNativeGatewayProcess({
        pid: previous.pid,
        processStart: previous.processStart,
      }, () => true, options.process?.runtime ?? nativeGatewayProcessRuntime, false);
      if (inspected.status === 'exact') throw new Error('slack_controller_already_running');
      if (inspected.status === 'unverifiable') throw new Error('slack_controller_identity_unavailable');
    }
    let draining = false;
    server = createServer();
    server.on('request', (req, res) => {
      void (async () => {
        if (draining) {
          send(res, 503, { error: 'slack_controller_draining' });
          return;
        }
        if (!authorized(req, options)) {
          send(res, 401, { error: 'slack_plugin_auth_required' });
          return;
        }
        const declared = req.headers['content-length'];
        if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > bodyLimit)) {
          send(res, 413, { error: 'slack_body_too_large' });
          req.resume();
          return;
        }
        try {
          await dispatch(controller, req, res, bodyLimit);
        } catch (error) {
          const result = failureStatus(error);
          send(res, result.status, result.body);
        }
      })().catch(() => {
        if (!res.writableEnded) send(res, 409, { error: 'slack_operation_failed' });
      });
    });
    const port = options.port ?? SLACK_CONTROLLER_DEFAULT_PORT;
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen({ host, port, exclusive: true }, () => {
        server!.removeListener('error', reject);
        resolve();
      });
    });
    const actualPort = (server.address() as AddressInfo).port;
    const processStart = (options.process?.runtime ?? nativeGatewayProcessRuntime).readIdentity(process.pid);
    if (!processStart) throw new Error('slack_controller_identity_unavailable');
    descriptor = {
      version: 1,
      endpoint: `http://127.0.0.1:${actualPort}`,
      pid: process.pid,
      processStart,
      tokenFile: defaultSlackControllerTokenFile(options.process?.env),
      generation: randomBytes(16).toString('hex'),
    };
    try {
      await descriptorStore.publish(root, descriptor);
    } catch {
      throw new Error('slack_controller_descriptor_unavailable');
    }
    const interval = setInterval(() => {
      void controller.registry.reconcile().catch(() => {});
    }, options.reconcileIntervalMs ?? 1_000);
    interval.unref?.();
    void controller.registry.reconcile().catch(() => {});
    let closing: Promise<void> | undefined;
    return {
      controller,
      server,
      port: actualPort,
      close: () => {
        if (closing) return closing;
        draining = true;
        clearInterval(interval);
        closing = (async () => {
          const closed = new Promise<void>((resolve, reject) => {
            server!.close(error => (error ? reject(error) : resolve()));
          });
          let failure: unknown;
          try {
            server!.closeIdleConnections();
            await controller.drain();
          } catch (error) {
            failure = error;
          }
          try {
            descriptorStore.delete(root, descriptor!);
            server!.closeAllConnections();
            await closed;
          } catch (error) {
            if (failure === undefined) failure = error;
          } finally {
            lease.release();
          }
          if (failure !== undefined) throw failure;
        })();
        return closing;
      },
    };
  } catch (error) {
    if (server) {
      try {
        const closed = new Promise<void>(resolve => server!.close(() => resolve()));
        server.closeIdleConnections();
        server.closeAllConnections();
        await closed;
      } catch { /* preserve startup failure */ }
    }
    try {
      if (descriptor) descriptorStore.delete(root, descriptor);
    } finally {
      lease.release();
    }
    throw error;
  }
}

export function slackControllerFailure(reason: string): SlackLifecycleOutcome {
  return { ok: false, reason, message: '生命周期操作未确认，请检查控制器状态。' };
}
