import { parseSlackConfig, readSlackCredentials } from '../config/config.js';
import { SlackOutbound } from '../protocol/outbound.js';
import { SlackStream, type SlackStreamOptions } from '../protocol/transport.js';
import type { SlackCredentials } from '../protocol/types.js';
import { SlackBridge, type SlackBridgeOptions } from './bridge.js';

export function createSlackGateway(options: Omit<SlackBridgeOptions, 'reply'> & {
  request?: typeof fetch;
  socketFactory?: SlackStreamOptions['socketFactory'];
  credentials?: () => SlackCredentials;
  onState?: SlackStreamOptions['onState'];
  signal?: AbortSignal;
}): { bridge: SlackBridge; stream: SlackStream; stop: () => Promise<void> } {
  const config = parseSlackConfig(options.config());
  const credentials = options.credentials ?? (() => readSlackCredentials(config));
  const outbound = new SlackOutbound({
    botToken: () => credentials().botToken,
    request: options.request,
    signal: options.signal,
    sanitize: text => text,
  });
  const bridge = new SlackBridge({
    ...options,
    reply: (target, text) => outbound.reply(target, text),
  });
  const stream = new SlackStream({
    appToken: () => credentials().appToken,
    expectedAppId: () => config.appId,
    request: options.request,
    socketFactory: options.socketFactory,
    onMessage: payload => bridge.receive(payload),
    onState: options.onState,
  });
  return {
    bridge,
    stream,
    stop: async () => {
      bridge.quiesce();
      await stream.stop();
      await bridge.close();
    },
  };
}
