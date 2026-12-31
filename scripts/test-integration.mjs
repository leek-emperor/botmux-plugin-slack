import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { publishFakeSlackEnvelope } from '../test/integration/fixtures/fake-slack-transport.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = fileURLToPath(import.meta.url);
const isChild = process.argv.includes('--fenced-child');
const tarballMode = process.argv.includes('--tarball') || process.env.BOTMUX_SLACK_INTEGRATION_TARBALL === '1';
const coreCli = process.env.BOTMUX_CORE_CLI
  ?? (process.env.BOTMUX_CORE_CHECKOUT ? path.join(process.env.BOTMUX_CORE_CHECKOUT, 'dist', 'cli.js') : undefined);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function requireAbsoluteFile(file, label) {
  if (!file || !path.isAbsolute(file)) throw new Error(`${label} must be an absolute path.`);
  return lstat(file).then(stat => {
    if (!stat.isFile()) throw new Error(`${label} is not a regular file: ${file}`);
  });
}

async function execute(command, args, options = {}) {
  const { env = process.env, cwd = root, timeoutMs = 90_000, allowFailure = false } = options;
  const child = spawn(command, args, {
    cwd,
    env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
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
    const result = { code, signal, stdout, stderr };
    if (!allowFailure && (code !== 0 || timedOut)) {
      throw new Error(`Command failed${timedOut ? ' after timeout' : ''}: ${path.basename(command)} ${args.join(' ')}\nexit=${code ?? signal}\nstdout=${stdout}\nstderr=${stderr}`);
    }
    return result;
  } finally {
    clearTimeout(timer);
    clearTimeout(hardTimer);
  }
}

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  const { port } = address;
  await new Promise(resolve => server.close(resolve));
  return port;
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
  throw new Error(`Timed out waiting for ${label}`, { cause: lastError });
}

async function readJsonLines(file) {
  const text = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const complete = text.endsWith('\n') ? text : text.slice(0, text.lastIndexOf('\n') + 1);
  return complete.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function runFencedChild() {
  assert.equal(process.env.BOTMUX_FENCED_RUN, '1', 'integration child must run inside Core fenced-run');
  assert(coreCli, 'BOTMUX_CORE_CLI is required in the fenced child');
  await requireAbsoluteFile(coreCli, 'BOTMUX_CORE_CLI');
  const home = process.env.HOME;
  assert(home && path.isAbsolute(home), 'fenced HOME must be absolute');
  const testRoot = await mkdtemp(path.join(home, 'slack-plugin-integration-'));
  const configHome = path.join(home, '.botmux');
  const slackRoot = path.join(configHome, 'slack');
  const controlDir = path.join(testRoot, 'fake-slack');
  const workspace = path.join(testRoot, 'workspace');
  const bin = path.join(testRoot, 'bin');
  const codexHome = path.join(testRoot, 'codex-home');
  const eventsFile = path.join(controlDir, 'events.ndjson');
  const events = () => readJsonLines(eventsFile);
  const agentLog = path.join(testRoot, 'fake-agent.ndjson');
  for (const directory of [testRoot, configHome, slackRoot, controlDir, workspace, bin, codexHome]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }

  const teamId = 'T0123456789';
  const botUserId = 'U012345BOT0';
  const connectionKey = `${teamId}:${botUserId}`;
  const connectionDir = path.join(slackRoot, 'connections', createHash('sha256').update(connectionKey).digest('hex'));
  const secretDir = path.join(connectionDir, 'secrets');
  const stateDir = path.join(connectionDir, 'core-data');
  for (const directory of [path.dirname(connectionDir), connectionDir, secretDir, stateDir]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }
  const secretFile = path.join(secretDir, 'integration.secret');
  await writeFile(secretFile, `${JSON.stringify({
    appToken: 'xapp-1-FAKEAPP-1234567890',
    botToken: 'xoxb-FAKEBOT-1234567890',
  })}\n`, { mode: 0o600, flag: 'wx' });
  await chmod(secretFile, 0o600);

  let corePort = await freePort();
  while (corePort >= 21_000 && corePort < 21_200) corePort = await freePort();
  let dashboardPort = await freePort();
  while (dashboardPort === corePort) dashboardPort = await freePort();
  let webProxyBasePort = await freePort();
  while ([corePort, dashboardPort].includes(webProxyBasePort)) webProxyBasePort = await freePort();
  let controllerPort = await freePort();
  while ([corePort, dashboardPort, webProxyBasePort].includes(controllerPort)) controllerPort = await freePort();

  const configFile = path.join(connectionDir, 'config.json');
  const config = {
    version: 1,
    teamId,
    botUserId,
    appId: 'A_FAKE_SLACK_APP',
    allowedUsers: ['U012345ADMIN'],
    admins: ['U012345ADMIN'],
    groupSessionMode: 'per_thread',
    hideLocalAddresses: true,
    secretFile,
    displayName: 'Offline Slack integration',
    managedCore: {
      botId: 'local_slack_integration',
      cli: 'codex-app',
      backend: 'pty',
      workingDirectory: workspace,
      stateDir,
      port: corePort,
    },
  };
  await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await chmod(configFile, 0o600);
  const configId = createHash('sha256').update(await realpath(configFile)).digest('hex');
  await writeFile(path.join(slackRoot, 'fleet-desired.json'), `${JSON.stringify({
    version: 1,
    connections: { [configId]: { desired: 'stopped', updatedAt: new Date().toISOString() } },
  }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });

  const fixture = path.join(root, 'test', 'integration', 'fixtures', 'fake-agent-cli.mjs');
  const factory = path.join(root, 'test', 'integration', 'fixtures', 'fake-gateway-factory.mjs');
  const nodeBin = process.env.BOTMUX_NODE_BIN ?? 'node';
  const shellQuote = value => `'${String(value).replace(/'/g, `'\''`)}'`;
  const codex = path.join(bin, 'codex');
  await writeFile(codex, `#!/bin/sh\nexport FAKE_AGENT_LOG=${shellQuote(agentLog)}\nexport FAKE_AGENT_REPLY=${shellQuote('fake-agent-answer:')}\nexec ${shellQuote(nodeBin)} ${shellQuote(fixture)} "$@"\n`, { mode: 0o700 });
  await chmod(codex, 0o700);

  let dashboardToken = randomBytes(32).toString('hex');
  await writeFile(path.join(configHome, 'bots.json'), '[]\n', { mode: 0o600, flag: 'wx' });
  await writeFile(path.join(configHome, '.env'), '', { mode: 0o600, flag: 'wx' });
  await writeFile(path.join(configHome, '.dashboard-token'), dashboardToken, { mode: 0o600, flag: 'wx' });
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
    BOTMUX_SLACK_FAKE_CONTROL_DIR: controlDir,
    BOTMUX_SLACK_FAKE_CORE_DIAGNOSTICS: '1',
    BOTMUX_SLACK_CONTROLLER_PORT: String(controllerPort),
    BOTMUX_DASHBOARD_HOST: '127.0.0.1',
    BOTMUX_DASHBOARD_PORT: String(dashboardPort),
    BOTMUX_WEB_PROXY_BASE_PORT: String(webProxyBasePort),
    NO_PROXY: '127.0.0.1,localhost',
    ...(tarballMode ? { npm_config_offline: 'true' } : {}),
  };
  const core = (args, options = {}) => execute(nodeBin, [coreCli, ...args], { env, ...options });
  let origin = `http://127.0.0.1:${dashboardPort}`;
  const dashboard = async route => {
    const response = await fetch(`${origin}${route}`, {
      headers: { cookie: `botmux_dashboard_token=${dashboardToken}` },
      signal: AbortSignal.timeout(4_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`Dashboard ${route} returned ${response.status}: ${text.slice(0, 512)}`);
    return text ? JSON.parse(text) : {};
  };

  let daemonStarted = false;
  let serviceStarted = false;
  let tarballEvidence;
  let lifecycleMarker;
  let tarballInstall;
  let stage = 'start isolated Core';
  try {
    console.log('[integration] start isolated Core with empty bot configuration');
    daemonStarted = true;
    await core(['start', '--allow-empty'], { timeoutMs: 120_000 });
    const boundDashboardPort = await waitFor('actual Dashboard port record', async () => {
      const value = Number(await readFile(path.join(configHome, '.dashboard-port'), 'utf8').catch(() => ''));
      return Number.isInteger(value) && value > 0 && value <= 65_535 ? value : undefined;
    });
    origin = `http://127.0.0.1:${boundDashboardPort}`;
    dashboardToken = (await readFile(path.join(configHome, '.dashboard-token'), 'utf8')).trim();
    assert(dashboardToken, 'Core must publish a Dashboard host-admin token');
    await waitFor('Dashboard health', async () => {
      try { return (await fetch(`${origin}/__health`, { signal: AbortSignal.timeout(1_000) })).ok; }
      catch { return false; }
    });

    stage = 'install and enable plugin';
    let installArgs;
    if (tarballMode) {
      stage = 'package and verify self-contained tarball';
      const packageWork = path.join(testRoot, 'package-work');
      const staging = path.join(packageWork, 'package');
      await mkdir(staging, { recursive: true, mode: 0o700 });
      await cp(path.join(root, 'dist'), path.join(staging, 'dist'), { recursive: true });
      await cp(path.join(root, 'docs'), path.join(staging, 'docs'), { recursive: true });
      for (const name of ['README.md', 'LICENSE', 'plugin.json']) {
        await cp(path.join(root, name), path.join(staging, name));
      }
      const publishedManifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
      assert.equal(Object.keys(publishedManifest.dependencies ?? {}).length, 0,
        'offline tarball must not resolve production dependencies');
      lifecycleMarker = path.join(testRoot, 'unexpected-lifecycle-hook');
      const lifecycleCode = `require("node:fs").writeFileSync(${JSON.stringify(lifecycleMarker)},"unexpected")`;
      publishedManifest.scripts = {
        ...(publishedManifest.scripts ?? {}),
        preinstall: `node -e ${shellQuote(lifecycleCode)}`,
      };
      await writeFile(path.join(staging, 'package.json'), JSON.stringify(publishedManifest), { mode: 0o600 });
      const packed = await execute('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', packageWork], {
        cwd: staging,
        env,
      });
      const packResult = JSON.parse(packed.stdout)[0];
      assert(packResult?.filename, 'npm pack must return the real tarball filename');
      const rootPackDir = path.join(packageWork, 'root-pack');
      await mkdir(rootPackDir, { recursive: true, mode: 0o700 });
      const rootPacked = await execute('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', rootPackDir], {
        cwd: root,
        env,
      });
      const rootResult = JSON.parse(rootPacked.stdout)[0];
      const paths = value => (value?.files ?? []).map(file => file.path).sort();
      assert.deepEqual(paths(packResult), paths(rootResult),
        'adversarial staging and the real repository npm pack must contain identical files');
      assert(rootResult?.size <= 1024 * 1024, 'repository tarball must stay within the 1 MiB budget');
      const archive = path.join(packageWork, packResult.filename);
      const archiveBytes = await readFile(archive);
      const integrity = `sha512-${createHash('sha512').update(archiveBytes).digest('base64')}`;
      const registryFile = path.join(configHome, 'plugins-registry.json');
      const registry = JSON.parse(await readFile(registryFile, 'utf8').catch(() => '{"revision":0}'));
      const revision = registry.revision ?? 0;
      const guard = {
        id: 'slack',
        packageName: publishedManifest.name,
        version: publishedManifest.version,
        expectedState: null,
        authorityDigest: createHash('sha256').update(dashboardToken).digest('hex'),
        expectedRevision: createHash('sha256').update(`plugin-registry-revision:${revision}`).digest('hex'),
        integrity,
      };
      const tampered = path.join(packageWork, 'tampered.tgz');
      const tamperedBytes = Buffer.from(archiveBytes);
      tamperedBytes[tamperedBytes.length - 1] ^= 1;
      await writeFile(tampered, tamperedBytes, { mode: 0o600 });
      const rejected = await core(['plugin', 'install-verified', `file:${tampered}`, '--guard-json', JSON.stringify(guard)], {
        allowFailure: true,
      });
      assert.notEqual(rejected.code, 0, 'a one-byte tarball mutation must be rejected');
      assert.match(`${rejected.stdout}\n${rejected.stderr}`, /plugin_confirmed_archive_mismatch/);
      const afterReject = JSON.parse(await readFile(registryFile, 'utf8').catch(() => '{"plugins":{}}'));
      assert.equal(afterReject.plugins?.slack, undefined, 'SRI rejection must not register the plugin');
      assert(!existsSync(lifecycleMarker), 'rejected install must not run lifecycle hooks');
      installArgs = ['plugin', 'install-verified', `file:${archive}`, '--guard-json', JSON.stringify(guard)];
      tarballInstall = { archive, integrity, lifecycleMarker };
      tarballEvidence = {
        installMode: 'verified-tarball',
        archiveBytes: archiveBytes.length,
        offline: true,
        tamperRejected: true,
      };
    } else {
      installArgs = ['plugin', 'install', root];
      if (process.env.BOTMUX_SLACK_INTEGRATION_LINK !== '0') installArgs.push('--link');
    }
    await core(installArgs);
    if (tarballMode) {
      const installedHome = path.join(configHome, 'plugins', 'slack');
      assert(!existsSync(path.join(installedHome, 'node_modules')), 'non-link install must not require node_modules');
      const entries = ['service/index.js', 'service/runner.js', 'cli/index.js', 'dashboard/index.js']
        .map(file => path.join(installedHome, 'dist', file));
      await execute(nodeBin, ['--input-type=module', '-e',
        'const { pathToFileURL } = await import("node:url"); for (const file of process.argv.slice(1)) await import(pathToFileURL(file).href);',
        ...entries], { env });
      assert(!existsSync(lifecycleMarker), 'guarded install must suppress preinstall');
      tarballEvidence = { ...tarballEvidence, lifecycleSuppressed: true, entrypointsImported: entries.length };
    }
    await core(['plugin', 'enable', 'slack']);

    stage = 'execute plugin CLI';
    const help = await core(['slack-plugin', '--help']);
    assert.match(help.stdout, /slack/i);
    const cliStatus = await core(['slack-plugin', 'status', '--json']);
    const listed = JSON.parse(cliStatus.stdout);
    assert(Array.isArray(listed) && listed.length === 1, 'plugin CLI must discover the isolated connection');

    stage = 'start plugin service';
    serviceStarted = true;
    await core(['plugin', 'service', 'start', 'slack'], { timeoutMs: 120_000 });
    const connectionStart = await core(['slack-plugin', 'start', '--config', configFile, '--json'], { timeoutMs: 120_000 });
    assert.equal(JSON.parse(connectionStart.stdout).ok, true, 'plugin CLI start must succeed through the real controller');

    await waitFor('fake Socket Mode connection', async () => (await events()).some(event => event.type === 'stream_connected'), 90_000);

    stage = 'Dashboard summary';
    const aggregate = await waitFor('Slack Dashboard summary', async () => {
      const body = await dashboard('/api/plugins/dashboard-summaries');
      return body.plugins?.find(plugin => plugin.pluginId === 'slack' && plugin.status === 'ok' && Array.isArray(plugin.items));
    });
    assert(aggregate.items.length >= 1, 'Slack summary must contain at least one connection item');

    stage = 'signed Core identity';
    const generationFiles = (await readdir(connectionDir)).filter(name => /^managed-core-.+\.json$/.test(name));
    assert.equal(generationFiles.length, 1, 'one managed-core generation record is required');
    const generation = JSON.parse(await readFile(path.join(connectionDir, generationFiles[0]), 'utf8'));
    assert(Number.isInteger(generation.core?.pid) && generation.core.pid > 1);
    assert(Number.isInteger(generation.gateway?.pid) && generation.gateway.pid > 1);
    assert.notEqual(generation.core.pid, generation.gateway.pid);

    stage = 'restart connection through plugin CLI';
    const connectionRestart = await core(['slack-plugin', 'restart', '--config', configFile, '--json'], { timeoutMs: 120_000 });
    assert.equal(JSON.parse(connectionRestart.stdout).ok, true);
    await waitFor('replacement fake Socket Mode connection', async () =>
      (await events()).filter(event => event.type === 'stream_connected').length >= 2, 90_000);
    const restartedGeneration = await waitFor('replacement managed-core generation', async () => {
      const files = (await readdir(connectionDir)).filter(name => /^managed-core-.+\.json$/.test(name));
      if (files.length !== 1) return undefined;
      const current = JSON.parse(await readFile(path.join(connectionDir, files[0]), 'utf8'));
      return current.core?.pid && current.core.pid !== generation.core.pid ? current : undefined;
    });
    const restartedAggregate = await waitFor('restarted Slack Dashboard summary', async () => {
      const body = await dashboard('/api/plugins/dashboard-summaries');
      return body.plugins?.find(plugin => plugin.pluginId === 'slack' && plugin.status === 'ok'
        && plugin.items?.some(item => item.status === 'online'));
    });

    stage = 'channel thread mention and reply';
    const threadRootTs = '1710000100.000100';
    const envelope = {
      envelope_id: 'env-integration-turn-1',
      type: 'events_api',
      accepts_response_payload: false,
      payload: {
        team_id: teamId,
        api_app_id: 'A_FAKE_SLACK_APP',
        event: {
          type: 'app_mention',
          channel_type: 'channel',
          channel: 'C012345DEV',
          user: 'U012345ADMIN',
          text: `<@${botUserId}> hello from the isolated Slack integration`,
          ts: threadRootTs,
        },
      },
    };
    await publishFakeSlackEnvelope(controlDir, '001-turn', envelope);
    const stateFile = path.join(connectionDir, 'state.json');
    const task = await waitFor('persisted completed turn', async () => {
      const state = JSON.parse(await readFile(stateFile, 'utf8').catch(() => '{}'));
      return Object.values(state.tasks ?? {}).find(item => item.message?.messageTs === threadRootTs && item.phase === 'done');
    }, 90_000);
    assert(task.sessionId && task.triggerId, 'completed task must retain exact session and trigger IDs');
    const reply = await waitFor('fake Slack thread reply', async () => {
      const entries = await events();
      return entries.find(event =>
        event.type === 'chat_post_message'
        && event.channel === 'C012345DEV'
        && event.threadTs === threadRootTs
        && event.text?.includes('fake-agent-answer:'));
    });
    assert(reply.text.includes('hello from the isolated Slack integration'));
    const ack = await waitFor('Slack Socket Mode ACK', async () =>
      (await events()).find(event => event.type === 'stream_ack' && event.envelopeId === 'env-integration-turn-1'));
    assert(ack, 'accepted envelope must be acknowledged');

    const finalEvents = await events();
    assert(!finalEvents.some(event => event.type === 'blocked_request' || event.type === 'fake_error'));

    stage = 'stop connection and plugin service';
    const connectionStop = await core(['slack-plugin', 'stop', '--config', configFile, '--json'], { timeoutMs: 120_000 });
    assert.equal(JSON.parse(connectionStop.stdout).ok, true);
    await waitFor('both gateway generations stopped', async () =>
      (await events()).filter(event => event.type === 'fake_stopped').length >= 2, 90_000);
    await core(['plugin', 'service', 'stop', 'slack'], { timeoutMs: 120_000 });
    serviceStarted = false;

    console.log(JSON.stringify({
      result: 'PASS',
      dashboardItems: restartedAggregate.items.length,
      corePid: restartedGeneration.core.pid,
      gatewayPid: restartedGeneration.gateway.pid,
      previousCorePid: generation.core.pid,
      triggerId: task.triggerId,
      sessionId: task.sessionId,
      threadTs: reply.threadTs,
      replyObserved: true,
      ...(tarballEvidence ?? {}),
      realSlackAccess: false,
    }, null, 2));
  } catch (error) {
    const recentEvents = await events().catch(() => []);
    console.error(`[integration] failed during ${stage}`);
    console.error(`[integration] recent fake events: ${JSON.stringify(recentEvents.slice(-20))}`);
    for (const name of ['core-out.log', 'core-err.log', 'state.json']) {
      const log = await readFile(path.join(connectionDir, name), 'utf8').catch(() => '');
      if (log) console.error(`[integration] ${name} tail:\n${log.slice(-8_000)}`);
    }
    throw error;
  } finally {
    if (serviceStarted) await core(['plugin', 'service', 'stop', 'slack'], { allowFailure: true, timeoutMs: 60_000 });
    if (daemonStarted) {
      await core(['plugin', 'service', 'stop', '--all'], { allowFailure: true, timeoutMs: 60_000 });
      await core(['stop'], { allowFailure: true, timeoutMs: 60_000 });
    }
  }
  return tarballInstall;
}

if (isChild) {
  const tarballInstall = await runFencedChild();
  const { runSlackDualConnectionIntegration } = await import('../test/integration/dual-connection.mjs');
  const childNodeBin = process.env.BOTMUX_NODE_BIN ?? 'node';
  await runSlackDualConnectionIntegration({
    coreCli,
    pluginRoot: root,
    nodeBin: childNodeBin,
    ...(tarballInstall ? { pluginArchive: tarballInstall } : {}),
  });
} else {
  const checkout = process.env.BOTMUX_CORE_CHECKOUT;
  if (!checkout || !path.isAbsolute(checkout)) {
    if (process.env.BOTMUX_REQUIRE_CORE_INTEGRATION === '1') {
      throw new Error('Set BOTMUX_CORE_CHECKOUT to an absolute, prebuilt Core checkout containing scripts/fenced-run.ts.');
    }
    console.log(JSON.stringify({
      result: 'SKIP',
      reason: 'BOTMUX_CORE_CHECKOUT not set; heavy Core fenced integration requires a prebuilt Core checkout',
    }));
    process.exit(0);
  }
  const bunBin = process.env.BOTMUX_BUN ?? (typeof Bun !== 'undefined' ? process.execPath : 'bun');
  const resolvedCoreCli = coreCli ?? path.join(checkout, 'dist', 'cli.js');
  const fence = path.join(checkout, 'scripts', 'fenced-run.ts');
  await requireAbsoluteFile(fence, 'Core fenced-run');
  await requireAbsoluteFile(resolvedCoreCli, 'Core CLI');
  console.log('[integration] build and validate current plugin');
  await execute(bunBin, [path.join(root, 'scripts', 'build.ts')]);
  await execute(bunBin, [path.join(root, 'scripts', 'validate.ts')]);
  console.log('[integration] enter one isolated Core fenced-run');
  const nodeBin = process.env.BOTMUX_NODE_BIN ?? 'node';
  const defaultHcBin = path.join(os.homedir(), '.botmux', 'bin', 'herdr-core');
  const hcTestBin = process.env.BOTMUX_HC_TEST_BIN || (existsSync(defaultHcBin) ? defaultHcBin : undefined);
  const result = await execute(bunBin, [fence, '--', nodeBin, script, '--fenced-child', ...(tarballMode ? ['--tarball'] : [])], {
    cwd: checkout,
    env: {
      ...process.env,
      BOTMUX_CORE_CHECKOUT: checkout,
      BOTMUX_CORE_CLI: resolvedCoreCli,
      ...(hcTestBin ? { BOTMUX_HC_TEST_BIN: hcTestBin } : {}),
    },
    timeoutMs: 8 * 60_000,
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
}
