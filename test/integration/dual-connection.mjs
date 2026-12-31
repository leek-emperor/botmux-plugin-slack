import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import {
  fakeSlackConnectionControlDir,
  publishFakeSlackEnvelope,
} from './fixtures/fake-slack-transport.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function execute(command, args, options) {
  const { env, cwd, timeoutMs = 90_000, allowFailure = false } = options;
  const child = spawn(command, args, { env, cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout = `${stdout}${chunk}`.slice(-131_072); });
  child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-131_072); });
  let timedOut = false;
  let hardTimer;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
    hardTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    hardTimer.unref();
  }, timeoutMs);
  timer.unref();
  try {
    const [code, signal] = await once(child, 'close');
    if (!allowFailure && (code !== 0 || timedOut)) {
      throw new Error(`Dual-connection command failed${timedOut ? ' after timeout' : ''}: ${args.join(' ')}\nexit=${code ?? signal}\nstdout=${stdout}\nstderr=${stderr}`);
    }
    return { code, signal, stdout, stderr };
  } finally {
    clearTimeout(timer);
    clearTimeout(hardTimer);
  }
}

async function waitFor(label, predicate, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error(`Dual-connection timeout: ${label}`, { cause: lastError });
}

async function lines(file) {
  const text = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const complete = text.endsWith('\n') ? text : text.slice(0, text.lastIndexOf('\n') + 1);
  return complete.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function actualCoreProxyBase(pid, fallbackOrderIndex) {
  if (process.platform === 'linux') {
    const entries = (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0');
    const item = entries.find(entry => entry.startsWith('BOTMUX_CORE_WEB_PROXY_BASE_PORT='));
    const value = Number(item?.slice('BOTMUX_CORE_WEB_PROXY_BASE_PORT='.length));
    assert(Number.isSafeInteger(value) && value > 0 && value <= 65_535, 'managed Core must receive its derived proxy base');
    return value;
  }
  const ps = await execute('ps', ['eww', '-p', String(pid)], {
    env: process.env,
    cwd: process.cwd(),
    allowFailure: true,
  });
  const match = /BOTMUX_CORE_WEB_PROXY_BASE_PORT=(\d+)/.exec(ps.stdout);
  if (match) return Number(match[1]);
  return 21_000 + fallbackOrderIndex * 100;
}

export async function runSlackDualConnectionIntegration({ coreCli, pluginRoot, pluginArchive, nodeBin }) {
  assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
  assert(path.isAbsolute(coreCli) && path.isAbsolute(pluginRoot));
  const selectedNodeBin = nodeBin || process.env.BOTMUX_NODE_BIN || process.execPath;
  if (pluginArchive) {
    assert(path.isAbsolute(pluginArchive.archive) && /^sha512-[A-Za-z0-9+/]+={0,2}$/.test(pluginArchive.integrity));
    assert(path.isAbsolute(pluginArchive.lifecycleMarker));
  }
  const outerHome = process.env.HOME;
  assert(outerHome && path.isAbsolute(outerHome));
  const home = await mkdtemp(path.join(outerHome, 'slack-dual-home-'));
  const testRoot = await mkdtemp(path.join(home, 'runtime-'));
  const configHome = path.join(home, '.botmux');
  const slackRoot = path.join(configHome, 'slack');
  const controlRoot = path.join(testRoot, 'fake-transport');
  const bin = path.join(testRoot, 'bin');
  const codexHome = path.join(testRoot, 'codex-home');
  const agentLog = path.join(testRoot, 'fake-agent.ndjson');
  for (const directory of [configHome, slackRoot, controlRoot, bin, codexHome]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }

  const usedPorts = new Set();
  async function uniquePort() {
    for (;;) {
      const server = createServer();
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert(address && typeof address === 'object');
      const port = address.port;
      await new Promise(resolve => server.close(resolve));
      if (!usedPorts.has(port) && (port < 21_000 || port >= 21_400)) {
        usedPorts.add(port);
        return port;
      }
    }
  }
  const dashboardPort = await uniquePort();
  const controllerPort = await uniquePort();
  const webProxyBasePort = await uniquePort();

  const connections = [];
  for (const [idx, name] of ['a', 'b'].entries()) {
    const teamId = `T0000000${idx + 1}`;
    const botUserId = `U0000BOT${idx + 1}`;
    const connectionKey = `${teamId}:${botUserId}`;
    const connectionDir = path.join(slackRoot, 'connections', createHash('sha256').update(connectionKey).digest('hex'));
    const secretDir = path.join(connectionDir, 'secrets');
    const stateDir = path.join(connectionDir, 'core-data');
    const workspace = path.join(testRoot, `workspace-${name}`);
    for (const directory of [path.dirname(connectionDir), connectionDir, secretDir, stateDir, workspace]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await chmod(directory, 0o700);
    }
    const configFile = path.join(connectionDir, 'config.json');
    const secretFile = path.join(secretDir, 'integration.secret');
    const corePort = await uniquePort();
    await writeFile(secretFile, `${JSON.stringify({
      appToken: `xapp-1-FAKEAPP-${name}-1234567890`,
      botToken: `xoxb-FAKEBOT-${name}-1234567890`,
    })}\n`, { mode: 0o600, flag: 'wx' });
    await writeFile(configFile, `${JSON.stringify({
      version: 1,
      teamId,
      botUserId,
      appId: 'A_FAKE_SLACK_APP',
      allowedUsers: ['U0000ADMIN'],
      admins: ['U0000ADMIN'],
      groupSessionMode: 'per_thread',
      hideLocalAddresses: true,
      secretFile,
      displayName: `Offline Slack ${name.toUpperCase()}`,
      managedCore: {
        botId: `local_slack_integration_${name}`,
        cli: 'codex-app',
        backend: 'pty',
        workingDirectory: workspace,
        stateDir,
        port: corePort,
      },
    }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    const configId = createHash('sha256').update(await realpath(configFile)).digest('hex');
    const controlDir = fakeSlackConnectionControlDir(controlRoot, configFile);
    connections.push({
      name,
      teamId,
      botUserId,
      configFile,
      configId,
      connectionDir,
      corePort,
      controlDir,
      seq: 0,
      eventsFile: path.join(controlDir, 'events.ndjson'),
      stateFile: path.join(connectionDir, 'state.json'),
      events: () => lines(path.join(controlDir, 'events.ndjson')),
    });
  }
  const [a, b] = connections;
  await writeFile(path.join(slackRoot, 'fleet-desired.json'), `${JSON.stringify({
    version: 1,
    connections: Object.fromEntries(connections.map(connection => [connection.configId, {
      desired: 'stopped',
      updatedAt: new Date().toISOString(),
    }])),
  }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });

  const fakeAgent = path.join(pluginRoot, 'test', 'integration', 'fixtures', 'fake-agent-cli.mjs');
  const factory = path.join(pluginRoot, 'test', 'integration', 'fixtures', 'fake-gateway-factory.mjs');
  const shellQuote = value => `'${String(value).replace(/'/g, `'\''`)}'`;
  const codex = path.join(bin, 'codex');
  await writeFile(codex, `#!/bin/sh\nexport FAKE_AGENT_LOG=${shellQuote(agentLog)}\nexport FAKE_AGENT_REPLY=${shellQuote('fake-agent-answer:')}\nexec ${shellQuote(selectedNodeBin)} ${shellQuote(fakeAgent)} "$@"\n`, { mode: 0o700 });
  await chmod(codex, 0o700);

  const dashboardTokenFile = path.join(configHome, '.dashboard-token');
  await writeFile(path.join(configHome, 'bots.json'), '[]\n', { mode: 0o600, flag: 'wx' });
  await writeFile(path.join(configHome, '.env'), '', { mode: 0o600, flag: 'wx' });
  await writeFile(dashboardTokenFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  await writeFile(path.join(configHome, '.dashboard-secret'), randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    BOTS_CONFIG: path.join(configHome, 'bots.json'),
    SESSION_DATA_DIR: path.join(configHome, 'data'),
    CODEX_HOME: codexHome,
    BOTMUX_FENCED_RUN: '1',
    BOTMUX_SLACK_ROOT: slackRoot,
    BOTMUX_SLACK_GATEWAY_FACTORY: factory,
    BOTMUX_SLACK_FAKE_CONTROL_DIR: controlRoot,
    BOTMUX_SLACK_FAKE_PER_CONNECTION: '1',
    BOTMUX_SLACK_FAKE_CORE_DIAGNOSTICS: '1',
    BOTMUX_SLACK_CONTROLLER_PORT: String(controllerPort),
    BOTMUX_DASHBOARD_HOST: '127.0.0.1',
    BOTMUX_DASHBOARD_PORT: String(dashboardPort),
    BOTMUX_WEB_PROXY_BASE_PORT: String(webProxyBasePort),
    NO_PROXY: '127.0.0.1,localhost',
    ...(pluginArchive ? { npm_config_offline: 'true' } : {}),
  };
  const core = (args, options = {}) => execute(selectedNodeBin, [coreCli, ...args], { env, cwd: home, ...options });
  let origin = `http://127.0.0.1:${dashboardPort}`;
  let dashboardToken = '';
  async function dashboardSummary() {
    const response = await fetch(`${origin}/api/plugins/dashboard-summaries`, {
      headers: { cookie: `botmux_dashboard_token=${dashboardToken}` },
      signal: AbortSignal.timeout(4_000),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(`Dual Dashboard summary failed with ${response.status}`);
    return body.plugins?.find(plugin => plugin.pluginId === 'slack');
  }

  const descriptorFile = path.join(slackRoot, 'controller.json');
  const tokenFile = path.join(configHome, 'plugins', 'slack', 'private', 'card-actions.token');
  const readDescriptor = async () => JSON.parse(await readFile(descriptorFile, 'utf8'));
  const readGeneration = async connection => {
    const files = (await readdir(connection.connectionDir)).filter(name => /^managed-core-.+\.json$/.test(name));
    assert.equal(files.length, 1, `${connection.name} must have exactly one Core generation record`);
    return JSON.parse(await readFile(path.join(connection.connectionDir, files[0]), 'utf8'));
  };
  const assertLiveGeneration = generation => {
    assert(generation.core?.pid > 1 && generation.gateway?.pid > 1);
    assert(generation.core.processStart && generation.gateway.processStart);
    assert.notEqual(generation.core.pid, generation.gateway.pid);
    process.kill(generation.core.pid, 0);
    process.kill(generation.gateway.pid, 0);
  };

  let daemonStarted = false;
  let serviceStarted = false;
  let stage = 'startup';
  try {
    console.log(`[dual] start isolated Core and install/enable the ${pluginArchive ? 'verified tarball' : 'linked'} Slack plugin`);
    daemonStarted = true;
    await core(['start', '--allow-empty'], { timeoutMs: 120_000 });
    const actualDashboardPort = await waitFor('actual Dashboard port', async () => {
      const value = Number(await readFile(path.join(configHome, '.dashboard-port'), 'utf8').catch(() => ''));
      return value > 0 ? value : undefined;
    });
    origin = `http://127.0.0.1:${actualDashboardPort}`;
    dashboardToken = (await readFile(dashboardTokenFile, 'utf8')).trim();
    await waitFor('Dashboard health', async () => {
      try { return (await fetch(`${origin}/__health`, { signal: AbortSignal.timeout(1_000) })).ok; }
      catch { return false; }
    });
    let installMode = 'link';
    if (pluginArchive) {
      const registryFile = path.join(configHome, 'plugins-registry.json');
      const registry = JSON.parse(await readFile(registryFile, 'utf8').catch(() => '{"revision":0}'));
      const revision = registry.revision ?? 0;
      const packageManifest = JSON.parse(await readFile(path.join(pluginRoot, 'package.json'), 'utf8'));
      const guard = {
        id: 'slack',
        packageName: packageManifest.name,
        version: packageManifest.version,
        expectedState: null,
        authorityDigest: createHash('sha256').update(dashboardToken).digest('hex'),
        expectedRevision: createHash('sha256').update(`plugin-registry-revision:${revision}`).digest('hex'),
        integrity: pluginArchive.integrity,
      };
      await core(['plugin', 'install-verified', `file:${pluginArchive.archive}`, '--guard-json', JSON.stringify(guard)]);
      installMode = 'verified-tarball';
      assert(!existsSync(pluginArchive.lifecycleMarker), 'dual guarded install must not execute the tarball preinstall');
      assert(!existsSync(path.join(configHome, 'plugins', 'slack', 'node_modules')));
      assert(existsSync(path.join(configHome, 'plugins', 'slack', 'dist', 'LICENSE')));
    } else {
      await core(['plugin', 'install', pluginRoot, '--link']);
    }
    await core(['plugin', 'enable', 'slack']);
    const initialStatus = await core(['slack-plugin', 'status', '--json']);
    assert.equal(JSON.parse(initialStatus.stdout).length, 2);

    stage = 'service start and controller descriptor';
    serviceStarted = true;
    await core(['plugin', 'service', 'start', 'slack'], { timeoutMs: 120_000 });
    const descriptor = await waitFor('published controller descriptor', readDescriptor);
    assert.equal(descriptor.endpoint, `http://127.0.0.1:${controllerPort}`);
    assert.equal(descriptor.tokenFile, tokenFile);
    assert(descriptor.pid > 1 && descriptor.processStart);
    process.kill(descriptor.pid, 0);
    const tokenStat = await lstat(tokenFile);
    assert(tokenStat.isFile() && (tokenStat.mode & 0o777) === 0o600, 'controller token file must stay private');
    const tokenValue = await readFile(tokenFile, 'utf8');
    assert(/^[A-Za-z0-9_-]{43,256}$/.test(tokenValue.trim()));

    stage = 'independent CLI starts';
    for (const connection of connections) {
      const started = await core(['slack-plugin', 'start', '--config', connection.configFile, '--json'], { timeoutMs: 120_000 });
      assert.equal(JSON.parse(started.stdout).ok, true, `start ${connection.name}`);
      await waitFor(`${connection.name} Socket Mode connected`, async () =>
        (await connection.events()).some(event => event.type === 'stream_connected'), 90_000);
    }
    const [generationA, generationB] = await Promise.all(connections.map(readGeneration));
    assertLiveGeneration(generationA);
    assertLiveGeneration(generationB);
    const fourPids = [generationA.core.pid, generationA.gateway.pid, generationB.core.pid, generationB.gateway.pid];
    assert.equal(new Set(fourPids).size, 4, 'two connections require separate gateway and dedicated Core processes');
    assert(!fourPids.includes(descriptor.pid), 'gateway/Core processes must be separate from the controller');

    const sortedConfigIds = connections.map(c => c.configId).slice().sort();
    const ranges = new Map();
    for (const [connection, generation] of [[a, generationA], [b, generationB]]) {
      const orderIdx = sortedConfigIds.indexOf(connection.configId);
      ranges.set(connection.name, await actualCoreProxyBase(generation.core.pid, orderIdx));
    }
    assert(Math.abs(ranges.get('a') - ranges.get('b')) >= 100, '100-port proxy ranges must not overlap');

    const summary = await waitFor('two online connections in Dashboard summary', async () => {
      const value = await dashboardSummary();
      return value?.status === 'ok' && value.items?.[0]?.count === 2 && value.items[0].status === 'online' ? value : undefined;
    });
    assert(summary);

    async function send(connection, id) {
      const ts = `${1710000000 + (++connection.seq)}.000100`;
      const marker = `${id}-${connection.name}-unique-payload`;
      const envelope = {
        envelope_id: `env-${id}`,
        type: 'events_api',
        accepts_response_payload: false,
        payload: {
          team_id: connection.teamId,
          api_app_id: 'A_FAKE_SLACK_APP',
          event: {
            type: 'message',
            channel_type: 'im',
            channel: `D0000${connection.name.toUpperCase()}`,
            user: 'U0000ADMIN',
            text: marker,
            ts,
          },
        },
      };
      await publishFakeSlackEnvelope(connection.controlDir, id, envelope);
      const task = await waitFor(`${id} completed`, async () => {
        const state = JSON.parse(await readFile(connection.stateFile, 'utf8').catch(() => '{}'));
        return Object.values(state.tasks ?? {}).find(item => item.message?.messageTs === ts && item.phase === 'done');
      }, 90_000);
      await waitFor(`${id} exact reply`, async () =>
        (await connection.events()).find(event => event.type === 'chat_post_message' && event.text?.includes(marker)));
      await waitFor(`${id} ACK`, async () =>
        (await connection.events()).find(event => event.type === 'stream_ack' && event.envelopeId === `env-${id}`));
      return { task, marker };
    }

    stage = 'initial concurrent turns before any restart';
    const [initialA, initialB] = await Promise.all([send(a, 'dual-a-0'), send(b, 'dual-b-0')]);
    assert.notEqual(initialA.task.sessionId, initialB.task.sessionId);
    assert.notEqual(initialA.task.triggerId, initialB.task.triggerId);

    stage = 'restart A without touching B';
    const restarted = await core(['slack-plugin', 'restart', '--config', a.configFile, '--json'], { timeoutMs: 120_000 });
    assert.equal(JSON.parse(restarted.stdout).ok, true);
    await waitFor('A replacement Stream', async () =>
      (await a.events()).filter(event => event.type === 'stream_connected').length >= 2, 90_000);
    await waitFor('A old fake stopped', async () => (await a.events()).some(event => event.type === 'fake_stopped'));
    const restartedA = await waitFor('A replacement Core generation', async () => {
      const current = await readGeneration(a);
      return current.core?.pid !== generationA.core.pid ? current : undefined;
    });
    assertLiveGeneration(restartedA);
    assert.notEqual(restartedA.gateway.pid, generationA.gateway.pid);
    assertLiveGeneration(await readGeneration(b));
    assert.equal((await readGeneration(b)).core.pid, generationB.core.pid, 'A restart must not replace B Core');

    stage = 'message isolation and session continuation';
    const [turnA, turnB] = await Promise.all([send(a, 'dual-a-1'), send(b, 'dual-b-1')]);
    assert.notEqual(turnA.task.sessionId, turnB.task.sessionId);
    assert.equal(turnA.task.sessionId, initialA.task.sessionId, 'A restart must resume only A session');
    assert.equal(turnB.task.sessionId, initialB.task.sessionId, 'B must retain B session during A restart');
    assert(!JSON.stringify(await a.events()).includes(turnB.marker), 'B payload/reply leaked into A transport');
    assert(!JSON.stringify(await b.events()).includes(turnA.marker), 'A payload/reply leaked into B transport');

    stage = 'stop A without touching B';
    const stoppedA = await core(['slack-plugin', 'stop', '--config', a.configFile, '--json'], { timeoutMs: 120_000 });
    assert.equal(JSON.parse(stoppedA.stdout).ok, true);
    await waitFor('A current fake stopped', async () =>
      (await a.events()).filter(event => event.type === 'fake_stopped').length >= 2, 90_000);
    assert(!(await b.events()).some(event => event.type === 'fake_stopped'), 'A stop must not stop B transport');
    assertLiveGeneration(await readGeneration(b));
    const turnB2 = await send(b, 'dual-b-2');
    assert.equal(turnB2.task.sessionId, turnB.task.sessionId, 'B second turn must continue its own session');

    const stoppedB = await core(['slack-plugin', 'stop', '--config', b.configFile, '--json'], { timeoutMs: 120_000 });
    assert.equal(JSON.parse(stoppedB.stdout).ok, true);
    await waitFor('B fake stopped', async () => (await b.events()).some(event => event.type === 'fake_stopped'), 90_000);
    await waitFor('offline summary after both connection stops', async () => {
      const value = await dashboardSummary();
      return value?.status === 'ok' && value.items?.[0]?.count === 2 && value.items[0].status === 'offline';
    });

    stage = 'service stop and descriptor cleanup';
    await core(['plugin', 'service', 'stop', 'slack'], { timeoutMs: 120_000 });
    serviceStarted = false;
    await waitFor('controller descriptor removed with service', async () => {
      try { await lstat(descriptorFile); return false; }
      catch (error) { return error.code === 'ENOENT'; }
    });
    assert.equal(await readFile(tokenFile, 'utf8'), tokenValue, 'service stop must preserve the host-owned token');

    console.log(JSON.stringify({
      result: 'PASS',
      installMode,
      connections: 2,
      gatewayPids: [restartedA.gateway.pid, generationB.gateway.pid],
      corePids: [restartedA.core.pid, generationB.core.pid],
      proxyRanges: [ranges.get('a'), ranges.get('b')],
      messageIsolation: true,
      stopIsolation: true,
      continuationObserved: true,
      controllerDescriptorDeleted: true,
      tokenFilePreserved: true,
      realSlackAccess: false,
    }, null, 2));
  } finally {
    if (serviceStarted) await core(['plugin', 'service', 'stop', 'slack'], { allowFailure: true, timeoutMs: 60_000 });
    if (daemonStarted) {
      await core(['plugin', 'service', 'stop', '--all'], { allowFailure: true, timeoutMs: 60_000 });
      await core(['stop'], { allowFailure: true, timeoutMs: 60_000 });
    }
  }
}
