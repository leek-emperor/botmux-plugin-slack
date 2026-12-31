import * as fs from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { withSlackInstanceLock } from '../../im/slack/config/instance-lock.js';
import {
  runSlackIdentityChallenge,
  type SlackIdentityChallengeOptions,
  type SlackVerifiedIdentity,
} from '../../im/slack/protocol/identity-challenge.js';
import type { SlackCredentials } from '../../im/slack/protocol/types.js';

export interface SlackIdentifyInput {
  expectedTeamId?: string;
  expectedBotUserId?: string;
  expectedAppId?: string;
  credentials: () => SlackCredentials;
  botRoot: string;
  output: string;
  onChallenge: SlackIdentityChallengeOptions['onChallenge'];
  signal?: AbortSignal;
  timeoutMs?: number;
}

type IdentityFiles = Pick<
  typeof fs,
  'openSync' | 'fstatSync' | 'lstatSync' | 'mkdirSync' | 'fchmodSync'
  | 'writeFileSync' | 'fsyncSync' | 'closeSync' | 'unlinkSync' | 'realpathSync'
>;

export interface SlackIdentifyDeps {
  request?: typeof fetch;
  createStream?: SlackIdentityChallengeOptions['createStream'];
  files?: Partial<IdentityFiles>;
}

function requireAbsent(file: string, files: IdentityFiles): void {
  try {
    files.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('slack_identify_output_failed');
  }
  throw new Error('slack_identify_output_exists');
}

interface PreparedIdentityOutput {
  file: string;
  parent: string;
  directory: number;
  parentStat: fs.Stats;
}

function prepareIdentityOutput(file: string, files: IdentityFiles): PreparedIdentityOutput {
  let directory: number | undefined;
  try {
    let ancestor = dirname(file);
    const missing: string[] = [];
    for (;;) {
      try {
        files.lstatSync(ancestor);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(ancestor) === ancestor) throw error;
        missing.push(basename(ancestor));
        ancestor = dirname(ancestor);
      }
    }
    let parent = files.realpathSync(ancestor);
    for (const name of missing.reverse()) {
      parent = join(parent, name);
      try {
        files.mkdirSync(parent, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (!files.lstatSync(parent).isDirectory()) throw new Error();
    }
    directory = files.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const parentStat = files.fstatSync(directory);
    if (!parentStat.isDirectory()) throw new Error();
    return { file: join(parent, basename(file)), parent, directory, parentStat };
  } catch {
    if (directory !== undefined) {
      try { files.closeSync(directory); } catch { /* preserve sanitized preflight error */ }
    }
    throw new Error('slack_identify_output_failed');
  }
}

function checkOutputParent(output: PreparedIdentityOutput, files: IdentityFiles): void {
  try {
    const current = files.lstatSync(output.parent);
    if (!current.isDirectory() || current.dev !== output.parentStat.dev || current.ino !== output.parentStat.ino) {
      throw new Error();
    }
  } catch {
    throw new Error('slack_identify_output_failed');
  }
}

function writePrivateIdentity(
  output: PreparedIdentityOutput,
  identity: SlackVerifiedIdentity,
  files: IdentityFiles,
  checkActive: () => void,
): void {
  const { file, directory } = output;
  let fd: number | undefined;
  let owned: fs.Stats | undefined;
  try {
    checkActive();
    checkOutputParent(output, files);
    fd = files.openSync(
      file,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    );
    owned = files.fstatSync(fd);
    files.fchmodSync(fd, 0o600);
    checkActive();
    files.writeFileSync(fd, `${JSON.stringify(identity)}\n`);
    files.fsyncSync(fd);
    files.fsyncSync(directory);
    checkActive();
    checkOutputParent(output, files);
    const current = files.lstatSync(file);
    if (current.isSymbolicLink() || current.dev !== owned.dev || current.ino !== owned.ino) {
      throw new Error('slack_identify_output_failed');
    }
  } catch (error) {
    if (owned) {
      try {
        const current = files.lstatSync(file);
        if (!current.isSymbolicLink() && current.dev === owned.dev && current.ino === owned.ino) {
          files.unlinkSync(file);
          files.fsyncSync(directory);
        }
      } catch { /* never report failed result as verified */ }
    }
    checkActive();
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(code === 'EEXIST' || code === 'ELOOP'
      ? 'slack_identify_output_exists'
      : 'slack_identify_output_failed');
  } finally {
    try {
      if (fd !== undefined) files.closeSync(fd);
    } catch {
      throw new Error('slack_identify_output_failed');
    }
  }
}

export async function runSlackIdentify(
  input: SlackIdentifyInput,
  deps: SlackIdentifyDeps = {},
): Promise<SlackVerifiedIdentity> {
  const { expectedTeamId, expectedBotUserId, expectedAppId, credentials, botRoot, onChallenge, signal } = input;
  const timeoutMs = input.timeoutMs ?? 120_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120_000) {
    throw new Error('slack_identify_invalid_timeout');
  }
  const deadline = performance.now() + timeoutMs;
  const checkActive = () => {
    if (signal?.aborted) throw new Error('slack_identify_cancelled');
    if (performance.now() >= deadline) throw new Error('slack_identify_timeout');
  };
  checkActive();
  const output = resolve(input.output);
  const files: IdentityFiles = { ...fs, ...deps.files };
  requireAbsent(output, files);
  try {
    return await withSlackInstanceLock(botRoot, async () => {
      checkActive();
      requireAbsent(output, files);
      const prepared = prepareIdentityOutput(output, files);
      try {
        checkActive();
        checkOutputParent(prepared, files);
        requireAbsent(prepared.file, files);
        const identity = await runSlackIdentityChallenge({
          appToken: () => credentials().appToken,
          botToken: () => credentials().botToken,
          ...(expectedTeamId ? { expectedTeamId } : {}),
          ...(expectedBotUserId ? { expectedBotUserId } : {}),
          ...(expectedAppId ? { expectedAppId } : {}),
          onChallenge,
          signal,
          timeoutMs: Math.max(1, Math.ceil(deadline - performance.now())),
          request: deps.request,
          createStream: deps.createStream,
        });
        checkActive();
        writePrivateIdentity(prepared, identity, files, checkActive);
        return identity;
      } finally {
        try { files.closeSync(prepared.directory); }
        catch { throw new Error('slack_identify_output_failed'); }
      }
    }, { timeoutMs: Math.min(100, timeoutMs) });
  } catch (error) {
    checkActive();
    throw error;
  }
}
