import {
  NativeGatewayCoreClient,
  NativeGatewayCoreIdentityError,
  NativeGatewayCoreRejectedError,
  NativeGatewayCoreUnavailableError,
  type TriggerRequest,
  type TriggerResponse,
} from '@botmux-ai/native-gateway-sdk';

export interface SlackCore {
  trigger(request: TriggerRequest): Promise<TriggerResponse>;
  result(sessionId: string, triggerId: string): Promise<TriggerResponse>;
  interrupt(sessionId: string, triggerId: string): Promise<void>;
}

export class SlackCoreRejectedError extends Error {
  constructor(readonly status: number) { super('slack_core_request_rejected'); }
}

export interface SlackHttpCoreOptions {
  url: string;
  bootId?: string;
  credential: string;
  signal?: AbortSignal;
  expectedPid: number;
  expectedBotId: string;
}

export class SlackHttpCore implements SlackCore {
  readonly #client: NativeGatewayCoreClient;
  readonly #allowReproof: boolean;

  constructor(options: SlackHttpCoreOptions | { client: NativeGatewayCoreClient }) {
    this.#allowReproof = 'client' in options;
    this.#client = 'client' in options ? options.client : new NativeGatewayCoreClient({
      url: options.url,
      credential: options.credential,
      expectedPid: options.expectedPid,
      expectedBotId: options.expectedBotId,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  async #call<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof NativeGatewayCoreRejectedError) {
        if (error.status === 409) {
          try { await this.#client.prove(); }
          catch { throw new Error('slack_core_unavailable'); }
        }
        throw new SlackCoreRejectedError(error.status);
      }
      if (error instanceof NativeGatewayCoreIdentityError) {
        if (this.#allowReproof && error.code === 'native_gateway_core_proof_required') {
          try { await this.#client.prove(); }
          catch { /* preserve unconfirmed outcome for next tick */ }
        }
        throw new Error('slack_core_unavailable');
      }
      if (error instanceof NativeGatewayCoreUnavailableError) {
        throw new Error('slack_core_unavailable');
      }
      throw error;
    }
  }

  trigger(request: TriggerRequest): Promise<TriggerResponse> {
    return this.#call(() => this.#client.trigger(request));
  }

  result(sessionId: string, triggerId: string): Promise<TriggerResponse> {
    return this.#call(() => this.#client.result(sessionId, triggerId));
  }

  async interrupt(sessionId: string, triggerId: string): Promise<void> {
    await this.#call(() => this.#client.interrupt(sessionId, triggerId));
  }
}
