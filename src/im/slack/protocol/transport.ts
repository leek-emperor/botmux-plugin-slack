import WebSocket, { type ClientOptions } from 'ws';
import { setTimeout as delay } from 'node:timers/promises';
import { postSlackApi } from './http.js';
import { SlackHaltedError, SlackRequestRejectedError } from './types.js';

export type SlackSocket = Pick<WebSocket, 'on' | 'send' | 'terminate' | 'readyState'> & {
  ping?: () => void;
};
type SocketFactory = (url: string, options: ClientOptions) => SlackSocket;

export interface SlackStreamOptions {
  appToken: () => string;
  expectedAppId?: () => string | undefined;
  /** Resolves after durable admission, NOT after a CLI result. */
  onMessage: (payload: unknown) => unknown | Promise<unknown>;
  request?: typeof fetch;
  socketFactory?: SocketFactory;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  watchdogMs?: number;
  pingIntervalMs?: number;
  onHello?: (info: { appId?: string }) => void;
  onState?: (state: 'connecting' | 'connected' | 'backoff' | 'stopped' | 'halted') => void;
}

/** Validate the Slack Socket Mode WebSocket URL without persisting or logging tickets. */
export function slackSocketUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 8192) {
    throw new Error('slack_invalid_socket_endpoint');
  }
  try {
    const url = new URL(rawUrl);
    if (
      url.protocol !== 'wss:'
      || url.username
      || url.password
      || url.hash
      || (url.port && url.port !== '443')
      || !/^wss(?:[-.][a-z0-9-]+)*\.slack\.com$/i.test(url.hostname)
    ) {
      throw new Error();
    }
    return url.href;
  } catch {
    throw new Error('slack_invalid_socket_endpoint');
  }
}

export function slackAck(envelopeId: string): string {
  return JSON.stringify({ envelope_id: envelopeId });
}

/**
 * Slack Socket Mode transport state machine.
 *
 * Waits for Slack's `{ "type": "hello" }` handshake before reporting `connected`.
 * Each socket owns an isolated admission lane so old socket callbacks never ACK
 * onto a replacement socket, and `disconnect` frames (`refresh_requested` / `warning`)
 * trigger clean reconnection without exponential backoff penalty unless `link_disabled`.
 */
export class SlackStream {
  private controller?: AbortController;
  private loop?: Promise<void>;
  private socket?: SlackSocket;

  constructor(private readonly options: SlackStreamOptions) {}

  start(): Promise<void> {
    if (this.loop) return this.loop;
    this.controller = new AbortController();
    this.loop = this.run(this.controller.signal).finally(() => {
      this.socket?.terminate();
      this.socket = undefined;
    });
    return this.loop;
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    this.socket?.terminate();
    await this.loop?.catch(() => {});
  }

  private notify(state: Parameters<NonNullable<SlackStreamOptions['onState']>>[0]): void {
    try { this.options.onState?.(state); } catch { /* telemetry is not authority */ }
  }

  private async run(signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (!signal.aborted) {
      this.notify('connecting');
      let gracefulRefresh = false;
      try {
        let token: string;
        try {
          token = this.options.appToken();
          if (!token) throw new Error();
        } catch {
          throw new SlackRequestRejectedError(401, 'socket_open', 'missing_app_token');
        }
        const opened = await postSlackApi(
          this.options.request ?? fetch,
          'apps.connections.open',
          undefined,
          token,
          signal,
          'socket_open',
        );
        if (signal.aborted) break;
        const url = slackSocketUrl(opened.url);
        const exitReason = await this.connect(url, signal, () => {
          attempt = 0;
          this.notify('connected');
        });
        gracefulRefresh = exitReason === 'refresh';
      } catch (error) {
        if (
          error instanceof SlackHaltedError
          || (error instanceof SlackRequestRejectedError && ![408, 429].includes(error.status))
        ) {
          this.notify('halted');
          throw error;
        }
        if (signal.aborted) break;
      }
      if (!signal.aborted && !gracefulRefresh) {
        this.notify('backoff');
        const ms = Math.min(60_000, 1000 * 2 ** Math.min(attempt++, 6))
          * (0.75 + (this.options.random ?? Math.random)() * 0.5);
        try {
          await (this.options.sleep ?? ((waitMs, sig) => delay(waitMs, undefined, { signal: sig })))(ms, signal);
        } catch {
          if (!signal.aborted) throw new Error('slack_stream_wait_failed');
        }
      }
    }
    this.notify('stopped');
  }

  private connect(
    url: string,
    signal: AbortSignal,
    onReady: () => void,
  ): Promise<'closed' | 'refresh'> {
    return new Promise((resolve, reject) => {
      let socket: SlackSocket;
      try {
        socket = (this.options.socketFactory ?? ((target, opts) => new WebSocket(target, opts)))(url, {
          handshakeTimeout: 10_000,
          maxPayload: 1024 * 1024,
          followRedirects: false,
        });
      } catch {
        reject(new Error('slack_stream_connection_failed'));
        return;
      }
      this.socket = socket;
      const idleMs = this.options.watchdogMs ?? 120_000;
      const pingMs = this.options.pingIntervalMs ?? 30_000;
      let closing = false;
      let helloReceived = false;
      let socketAppId: string | undefined;
      let exitKind: 'closed' | 'refresh' = 'closed';
      let pending = 0;
      let fatal: Error | undefined;
      let lane = Promise.resolve();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let pingTimer: ReturnType<typeof setInterval> | undefined;

      const finish = (error?: Error) => {
        if (error instanceof SlackHaltedError || error instanceof SlackRequestRejectedError) {
          fatal = error;
        }
        if (closing) return;
        closing = true;
        if (timer) clearTimeout(timer);
        if (pingTimer) clearInterval(pingTimer);
        signal.removeEventListener('abort', abort);
        socket.terminate();
        void lane.then(
          () => {
            if (this.socket === socket) this.socket = undefined;
            if (fatal ?? error) reject(fatal ?? error);
            else resolve(exitKind);
          },
          () => {
            if (this.socket === socket) this.socket = undefined;
            reject(fatal ?? new SlackHaltedError());
          },
        );
      };

      const abort = () => finish();
      const watchdog = (ms: number) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => finish(new Error('slack_stream_timeout')), ms);
        timer.unref?.();
      };
      const send = (value: string) => {
        if (closing || socket.readyState !== WebSocket.OPEN) return;
        try {
          socket.send(value);
        } catch {
          finish(new Error('slack_stream_write_failed'));
        }
      };

      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) {
        finish();
        return;
      }
      watchdog(15_000);

      socket.on('open', () => {
        if (closing) return;
        watchdog(15_000);
        if (pingMs > 0 && typeof socket.ping === 'function') {
          pingTimer = setInterval(() => {
            if (!closing && socket.readyState === WebSocket.OPEN) {
              try { socket.ping?.(); } catch { finish(new Error('slack_stream_ping_failed')); }
            }
          }, pingMs);
          pingTimer.unref?.();
        }
      });

      socket.on('ping', () => { if (!closing && helloReceived) watchdog(idleMs); });
      socket.on('pong', () => { if (!closing && helloReceived) watchdog(idleMs); });
      socket.on('error', () => finish(new Error('slack_stream_connection_failed')));
      socket.on('close', () => finish(helloReceived ? undefined : new Error('slack_stream_closed_before_hello')));

      socket.on('message', (raw: WebSocket.RawData) => {
        if (closing) return;
        let frame: Record<string, unknown>;
        try {
          const text = raw.toString();
          if (Buffer.byteLength(text, 'utf8') > 1024 * 1024) {
            finish(new Error('slack_frame_limit'));
            return;
          }
          const parsed: unknown = JSON.parse(text);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          frame = parsed as Record<string, unknown>;
        } catch {
          return;
        }

        if (frame.type === 'hello') {
          if (!helloReceived) {
            const connInfo = frame.connection_info;
            if (connInfo && typeof connInfo === 'object' && !Array.isArray(connInfo)) {
              const rawAppId = (connInfo as Record<string, unknown>).app_id;
              if (typeof rawAppId === 'string' && rawAppId.trim()) {
                socketAppId = rawAppId.trim();
              }
            }
            let expectedAppId: string | undefined;
            try { expectedAppId = this.options.expectedAppId?.(); } catch { /* ignore */ }
            if (expectedAppId && socketAppId && socketAppId !== expectedAppId) {
              finish(new SlackRequestRejectedError(401, 'socket_open', 'mismatched_app_id'));
              return;
            }
            try { this.options.onHello?.({ ...(socketAppId ? { appId: socketAppId } : {}) }); } catch { /* telemetry */ }
            if (closing) return;
            helloReceived = true;
            watchdog(idleMs);
            onReady();
          }
          return;
        }

        if (frame.type === 'disconnect') {
          if (frame.reason === 'link_disabled') {
            finish(new SlackRequestRejectedError(401, 'socket_open', 'link_disabled'));
            return;
          }
          if (helloReceived && (frame.reason === 'refresh_requested' || frame.reason === 'warning')) {
            exitKind = 'refresh';
          }
          finish();
          return;
        }

        if (!helloReceived) return;
        watchdog(idleMs);

        const envelopeId = frame.envelope_id;
        if (typeof envelopeId !== 'string' || !envelopeId || envelopeId.length > 1024) return;

        if (frame.type !== 'events_api') {
          send(slackAck(envelopeId));
          return;
        }

        const payload = frame.payload;
        if (
          socketAppId
          && payload
          && typeof payload === 'object'
          && !Array.isArray(payload)
          && (payload as Record<string, unknown>).api_app_id !== undefined
          && (payload as Record<string, unknown>).api_app_id !== socketAppId
        ) {
          send(slackAck(envelopeId));
          return;
        }

        if (++pending > 128) {
          finish(new Error('slack_admission_backpressure'));
          return;
        }
        lane = lane.then(async () => {
          if (fatal) return;
          try {
            await this.options.onMessage(payload);
          } catch {
            finish(new SlackHaltedError());
            return;
          }
          send(slackAck(envelopeId));
        }).finally(() => {
          pending--;
        });
      });
    });
  }
}
