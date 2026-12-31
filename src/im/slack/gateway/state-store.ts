import { lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../../shared/atomic-write.js';
import { SlackHaltedError } from '../protocol/types.js';
import { stateSchema, type SlackState } from '../contract/state.js';

export interface SlackStateStoreOptions {
  file: string;
  binding: string;
  write?: (file: string, json: string) => void;
}

export class SlackStateStore {
  readonly state: SlackState;
  halted = false;
  private saved = '';

  constructor(private readonly options: SlackStateStoreOptions) {
    let text: string | undefined;
    try {
      const stat = lstatSync(options.file);
      if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new SlackHaltedError();
      text = readFileSync(options.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new SlackHaltedError();
    }
    if (text !== undefined) {
      try {
        this.state = stateSchema.parse(JSON.parse(text));
        if (this.state.binding !== options.binding) throw new Error();
      } catch {
        throw new SlackHaltedError();
      }
    } else {
      this.state = { version: 1, binding: options.binding, routes: {}, tasks: {} };
    }
    for (const task of Object.values(this.state.tasks)) {
      if (task.phase === 'sending') task.phase = 'uncertain';
    }
    this.save();
  }

  assertHealthy(): void {
    if (this.halted) throw new SlackHaltedError();
  }

  save(): void {
    this.assertHealthy();
    const json = JSON.stringify(this.state);
    if (json === this.saved) return;
    try {
      mkdirSync(dirname(this.options.file), { recursive: true, mode: 0o700 });
      (this.options.write ?? ((file, data) => atomicWriteFileSync(file, data, {
        mode: 0o600,
        durable: true,
        followTargetSymlink: false,
      })))(this.options.file, json);
      this.saved = json;
    } catch {
      this.halted = true;
      throw new SlackHaltedError();
    }
  }
}
