import { readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  canonicalSlackPath,
  slackConfigId,
  slackPrivateDirectoryExists,
  readSlackPrivateText,
} from './discovery.js';
import {
  parseSlackRuntimeConfig,
  type SlackRuntimeConfig,
} from '../contract/runtime-config.js';

export const SLACK_WEB_PROXY_RANGE_START = 21_000;
export const SLACK_WEB_PROXY_RANGE_SIZE = 100;

export interface SlackCorePortAllocation {
  configId: string;
  webProxyBasePort: number;
}

function registeredFile(root: string, file: string): boolean {
  const parts = relative(canonicalSlackPath(root), canonicalSlackPath(file)).split(sep);
  return parts.length === 3
    && parts[0] === 'connections'
    && /^[a-f0-9]{64}$/.test(parts[1]!)
    && parts[2] === 'config.json';
}

export function slackWebProxyBasePortForCorePorts(ports: readonly number[]): number {
  const unique = new Set(ports);
  if (unique.size !== ports.length || [...unique].some(port => !Number.isSafeInteger(port) || port < 1024 || port > 65_535)) {
    throw new Error('slack_core_port_conflict');
  }
  for (
    let base = SLACK_WEB_PROXY_RANGE_START;
    base + SLACK_WEB_PROXY_RANGE_SIZE - 1 <= 65_535;
    base += SLACK_WEB_PROXY_RANGE_SIZE
  ) {
    if (![...unique].some(port => port >= base && port < base + SLACK_WEB_PROXY_RANGE_SIZE)) {
      return base;
    }
  }
  throw new Error('slack_web_proxy_range_exhausted');
}

export interface SlackCoreTopologyRow {
  file: string;
  configId: string;
  config: SlackRuntimeConfig;
  corePort: number;
}

export function readSlackCoreTopology(
  root: string,
  overrides: ReadonlyMap<string, SlackRuntimeConfig> = new Map(),
): SlackCoreTopologyRow[] {
  const configs = new Map<string, SlackRuntimeConfig>(overrides);
  const canonicalRoot = canonicalSlackPath(root);
  const directory = join(canonicalRoot, 'connections');
  if (slackPrivateDirectoryExists(directory, canonicalRoot)) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!/^[a-f0-9]{64}$/.test(entry.name)) continue;
      if (!entry.isDirectory() || !slackPrivateDirectoryExists(join(directory, entry.name), canonicalRoot)) {
        throw new Error('slack_core_port_registry_unavailable');
      }
      const file = join(directory, entry.name, 'config.json');
      if (configs.has(canonicalSlackPath(file))) continue;
      const raw = readSlackPrivateText(file, canonicalRoot);
      if (raw === undefined) continue;
      configs.set(canonicalSlackPath(file), parseSlackRuntimeConfig(JSON.parse(raw)));
    }
  }
  return [...configs]
    .filter(([file]) => registeredFile(canonicalRoot, file))
    .map(([file, config]) => ({
      file,
      config,
      configId: slackConfigId(file),
      corePort: config.managedCore.port,
    }))
    .sort((left, right) => left.configId.localeCompare(right.configId));
}

export function allocateSlackCorePortRanges(
  root: string,
  overrides: ReadonlyMap<string, SlackRuntimeConfig> = new Map(),
): Map<string, SlackCorePortAllocation> {
  const rows = readSlackCoreTopology(root, overrides);
  const corePorts = rows.map(row => row.corePort);
  if (new Set(corePorts).size !== corePorts.length) throw new Error('slack_core_port_conflict');
  slackWebProxyBasePortForCorePorts(corePorts);
  const reserved = new Set(corePorts);
  const allocatedRanges: Array<[number, number]> = [];
  const result = new Map<string, SlackCorePortAllocation>();
  let candidate = SLACK_WEB_PROXY_RANGE_START;
  for (const row of rows) {
    for (;;) {
      const end = candidate + SLACK_WEB_PROXY_RANGE_SIZE - 1;
      if (end > 65_535) throw new Error('slack_web_proxy_range_exhausted');
      const containsCore = [...reserved].some(port => port >= candidate && port <= end);
      const overlaps = allocatedRanges.some(([start, finish]) => candidate <= finish && end >= start);
      if (!containsCore && !overlaps) break;
      candidate += SLACK_WEB_PROXY_RANGE_SIZE;
    }
    result.set(row.configId, { configId: row.configId, webProxyBasePort: candidate });
    allocatedRanges.push([candidate, candidate + SLACK_WEB_PROXY_RANGE_SIZE - 1]);
    candidate += SLACK_WEB_PROXY_RANGE_SIZE;
  }
  return result;
}

export function withSlackCorePortAllocation(
  file: string,
  root: string | undefined,
  config: SlackRuntimeConfig,
): SlackRuntimeConfig {
  if (!root || !registeredFile(root, file)) return config;
  const canonicalFile = canonicalSlackPath(file);
  const allocations = allocateSlackCorePortRanges(root, new Map([[canonicalFile, config]]));
  const allocation = allocations.get(slackConfigId(canonicalFile));
  if (!allocation) throw new Error('slack_web_proxy_range_unavailable');
  return {
    ...config,
    managedCore: { ...config.managedCore, webProxyBasePort: allocation.webProxyBasePort },
  };
}

export function isRegisteredSlackConfiguration(root: string, file: string): boolean {
  return registeredFile(resolve(root), resolve(file));
}
