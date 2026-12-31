import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function existingRealpath(path: string): string {
  try { return realpathSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    try { lstatSync(path); } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code === 'ENOENT') {
        return join(existingRealpath(dirname(path)), basename(path));
      }
      throw statError;
    }
    throw new Error('slack_unsafe_directory');
  }
}

export function canonicalSlackPath(path: string): string {
  const absolute = resolve(path);
  return join(existingRealpath(dirname(absolute)), basename(absolute));
}

export function slackRoot(env: NodeJS.ProcessEnv = process.env): string {
  return canonicalSlackPath(env.BOTMUX_SLACK_ROOT ?? join(env.HOME ?? homedir(), '.botmux', 'slack'));
}

export function slackConfigId(file: string): string {
  return createHash('sha256').update(canonicalSlackPath(file)).digest('hex');
}

export function slackConfigPath(connectionKey: string, root = slackRoot()): string {
  if (typeof connectionKey !== 'string' || !connectionKey.length) {
    throw new Error('slack_invalid_connection_key');
  }
  const folder = createHash('sha256').update(connectionKey).digest('hex');
  return join(canonicalSlackPath(root), 'connections', folder, 'config.json');
}

function owned(stat: Stats): boolean {
  return !process.getuid || stat.uid === process.getuid();
}

export function syncSlackDirectory(directory: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(directory, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function createMissingParents(directory: string): void {
  try { lstatSync(directory); return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const parent = dirname(directory);
  if (parent === directory) throw new Error('slack_unsafe_directory');
  createMissingParents(parent);
  try { mkdirSync(directory, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  syncSlackDirectory(parent);
}

function privateDirectory(directory: string, create: boolean, boundary = directory): boolean {
  const absolute = resolve(directory);
  const root = canonicalSlackPath(boundary);
  if (dirname(root) === root) throw new Error('slack_unsafe_directory');
  let anchor = absolute;
  while (canonicalSlackPath(anchor) !== root) {
    const parent = dirname(anchor);
    if (parent === anchor) throw new Error('slack_unsafe_directory');
    anchor = parent;
  }
  const suffix = relative(anchor, absolute);
  if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`)) {
    throw new Error('slack_unsafe_directory');
  }
  const parts = suffix ? suffix.split(sep) : [];
  let current = root;
  for (let index = 0; index <= parts.length; index++) {
    if (index > 0) current = join(current, parts[index - 1]!);
    let stat: Stats;
    try { stat = lstatSync(current); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('slack_unsafe_directory');
      if (!create) return false;
      if (index === 0) createMissingParents(dirname(current));
      try { mkdirSync(current, { mode: 0o700 }); }
      catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('slack_unsafe_directory');
      }
      stat = lstatSync(current);
      syncSlackDirectory(dirname(current));
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat) || (stat.mode & 0o777) !== 0o700) {
      throw new Error('slack_unsafe_directory');
    }
  }
  return true;
}

export function slackPrivateDirectoryExists(directory: string, root = directory): boolean {
  return privateDirectory(directory, false, root);
}

export function ensureSlackPrivateDirectory(directory: string, root = directory): void {
  privateDirectory(directory, true, root);
}

export function readSlackPrivateText(file: string, root = dirname(resolve(file))): string | undefined {
  if (!slackPrivateDirectoryExists(dirname(resolve(file)), root)) return undefined;
  try { if (!lstatSync(file).isFile()) throw new Error('slack_file_unreadable'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('slack_file_unreadable');
  }
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error('slack_file_unreadable');
  }
  try {
    const stat = fstatSync(fd);
    const limit = 1024 * 1024;
    if (!stat.isFile() || !owned(stat) || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > limit) {
      throw new Error();
    }
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length > limit) throw new Error();
    const bytes = buffer.subarray(0, length);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes)) throw new Error();
    return text;
  } catch {
    throw new Error('slack_file_unreadable');
  } finally {
    closeSync(fd);
  }
}
