import { realpathSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

const json = value => JSON.stringify(value);

export function fakeSlackConnectionControlDir(base, configFile) {
  let canonical = path.resolve(configFile);
  try { canonical = realpathSync(canonical); } catch { /* caller reports missing config */ }
  return path.join(base, createHash('sha256').update(canonical).digest('hex'));
}

const response = (body, status = 200) => new Response(json(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

/**
 * File-controlled, in-process Slack Socket Mode + Web API transport fixture.
 */
export function createFakeSlackTransport({ controlDir }) {
  if (!controlDir || !path.isAbsolute(controlDir)) throw new Error('fake controlDir must be absolute');
  const events = path.join(controlDir, 'events.ndjson');
  const inbound = path.join(controlDir, 'inbound');
  const state = {
    socket: undefined,
    helloReady: false,
    seen: new Set(),
    sequence: 0,
    stopped: false,
  };
  const ready = (async () => {
    await mkdir(inbound, { recursive: true, mode: 0o700 });
    await writeFile(events, '', { flag: 'a', mode: 0o600 });
  })();

  async function record(type, detail = {}) {
    await ready;
    await appendFile(events, `${json({ sequence: ++state.sequence, type, ...detail })}\n`, { mode: 0o600 });
  }

  class FakeSocket extends EventEmitter {
    readyState = 0;
    sent = [];
    constructor(url) {
      super();
      this.url = url;
      state.socket = this;
      state.helloReady = false;
      queueMicrotask(async () => {
        await ready;
        if (state.stopped || state.socket !== this) return;
        this.readyState = 1;
        this.emit('open');
        this.emit('message', Buffer.from(json({
          type: 'hello',
          num_connections: 1,
          connection_info: { app_id: 'A_FAKE_SLACK_APP' },
        })));
        state.helloReady = true;
        await record('stream_connected', { url: new URL(url).origin });
      });
    }

    ping() {
      if (this.readyState === 1) queueMicrotask(() => this.emit('pong'));
    }

    send(raw) {
      const text = String(raw);
      this.sent.push(text);
      let frame;
      try { frame = JSON.parse(text); } catch { frame = { malformed: true }; }
      void record('stream_ack', { envelopeId: frame.envelope_id });
    }

    terminate() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      if (state.socket === this) state.helloReady = false;
      queueMicrotask(() => {
        void record('stream_closed');
        this.emit('close');
      });
    }

    deliverEnvelope(envelope) {
      if (this.readyState !== 1) throw new Error('fake socket is not open');
      this.emit('message', Buffer.from(json(envelope)));
    }
  }

  let polling = false;
  const poll = async () => {
    if (polling || state.stopped) return;
    polling = true;
    try {
      await ready;
      const names = (await readdir(inbound)).filter(name => name.endsWith('.json')).sort();
      for (const name of names) {
        if (state.seen.has(name)) continue;
        state.seen.add(name);
        const file = path.join(inbound, name);
        if (!state.socket || state.socket.readyState !== 1 || !state.helloReady) {
          state.seen.delete(name);
          continue;
        }
        let envelope;
        try { envelope = JSON.parse(await readFile(file, 'utf8')); }
        finally { await unlink(file).catch(() => {}); }
        await record('inbound', { envelopeId: envelope.envelope_id, ts: envelope.payload?.event?.ts });
        state.socket.deliverEnvelope(envelope);
      }
    } catch (error) {
      await record('fake_error', { message: error instanceof Error ? error.message : String(error) });
    } finally {
      polling = false;
    }
  };
  const timer = setInterval(poll, 20);
  timer.unref();

  async function request(input, init = {}) {
    await ready;
    const url = new URL(typeof input === 'string' ? input : input.url);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const authHeader = init.headers?.authorization ?? init.headers?.Authorization ?? '';
    if (url.href === 'https://slack.com/api/apps.connections.open') {
      await record('socket_open', { hasAppToken: String(authHeader).startsWith('Bearer xapp-') });
      return response({
        ok: true,
        url: 'wss://wss-primary.slack.com/link/?ticket=fake-ticket-not-a-credential',
      });
    }
    if (url.href === 'https://slack.com/api/chat.postMessage') {
      const ts = `${1700000000 + state.sequence}.000100`;
      await record('chat_post_message', {
        channel: body.channel,
        threadTs: body.thread_ts,
        text: body.text,
      });
      return response({ ok: true, channel: body.channel, ts });
    }
    await record('blocked_request', { origin: url.origin, path: url.pathname });
    return response({ ok: false, error: 'fake_transport_blocked_request' }, 403);
  }

  return {
    request,
    record,
    socketFactory: url => new FakeSocket(url),
    async stop() {
      state.stopped = true;
      clearInterval(timer);
      state.socket?.terminate();
      await record('fake_stopped');
    },
  };
}

export async function publishFakeSlackEnvelope(controlDir, name, envelope) {
  const directory = path.join(controlDir, 'inbound');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(path.join(directory, `${name}.json`), `${json(envelope)}\n`, { mode: 0o600, flag: 'wx' });
}
