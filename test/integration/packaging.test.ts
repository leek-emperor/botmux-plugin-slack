import { describe, expect, it } from 'bun:test';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const rootDir = resolve(import.meta.dirname, '..', '..');
const PACKAGING_TIMEOUT_MS = 180_000;

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('missing free port');
  const port = addr.port;
  await new Promise<void>(r => server.close(() => r()));
  return port;
}

function runCmd(
  bin: string,
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise(resolvePromise => {
    const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
    delete env.npm_config_dry_run;
    delete env.NPM_CONFIG_DRY_RUN;
    env.npm_config_cache ??= join(tmpdir(), 'slack-pack-npm-cache');
    execFile(
      bin,
      args,
      {
        cwd: opts.cwd,
        env,
        timeout: opts.timeoutMs ?? 90_000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const exitCode = err && typeof (err as { code?: unknown }).code === 'number'
          ? (err as { code: number }).code
          : err ? 1 : 0;
        resolvePromise({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

async function waitForFile(file: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fsp.access(file);
      return;
    } catch {
      await new Promise(r => setTimeout(r, 100));
    }
  }
  throw new Error(`Timed out waiting for ${file}`);
}

describe('Slack tarball packaging, self-containment, and Node + Bun runtime compatibility', () => {
  it(
    'packs via npm pack, installs with --ignore-scripts into a clean temp dir, and runs standalone dist under Node and Bun',
    async () => {
      const tmp = await fsp.mkdtemp(join(tmpdir(), 'slack-pack-test-'));
      try {
        const packRes = await runCmd('npm', ['pack', '--pack-destination', tmp, '--json'], { cwd: rootDir });
        expect(packRes.exitCode, `npm pack failed: ${packRes.stderr}`).toBe(0);
        const packInfo = JSON.parse(packRes.stdout) as Array<{ filename: string; size: number }>;
        const tgzName = packInfo[0]?.filename;
        expect(tgzName, 'npm pack must emit a tarball filename').toBeTruthy();
        if (!tgzName) throw new Error('npm pack did not emit a tarball filename');
        expect(packInfo[0]!.size).toBeLessThan(1024 * 1024);
        const tgzPath = join(tmp, tgzName);

        const tarList = await runCmd('tar', ['-tzf', tgzPath], { cwd: tmp });
        expect(tarList.exitCode, `tar -tzf failed: ${tarList.stderr}`).toBe(0);
        const entries = tarList.stdout.split(/\r?\n/).filter(Boolean);
        for (const expected of [
          'package/package.json',
          'package/plugin.json',
          'package/README.md',
          'package/LICENSE',
          'package/docs/slack.md',
          'package/dist/package.json',
          'package/dist/service/index.js',
          'package/dist/service/runner.js',
          'package/dist/cli/index.js',
          'package/dist/cli/commands.json',
          'package/dist/dashboard/index.js',
          'package/dist/dashboard/summary.json',
          'package/dist/LICENSE',
          'package/dist/.build-boundary.json',
          'package/dist/licenses/ws.txt',
          'package/dist/licenses/zod.txt',
          'package/dist/licenses/botmux-ai--native-gateway-sdk.txt',
          'package/dist/types/src/service/index.d.ts',
          'package/dist/botmux-build/stamp',
        ]) {
          expect(entries.includes(expected), `tarball must contain ${expected}`).toBeTruthy();
        }
        expect(entries.some(e => e.includes('node_modules'))).toBe(false);
        expect(entries.some(e => e.startsWith('package/src/'))).toBe(false);

        const tgzBytes = await fsp.readFile(tgzPath);
        const sri = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`;
        expect(sri).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);

        const installDir = join(tmp, 'install-target');
        await fsp.mkdir(installDir, { recursive: true });
        await fsp.writeFile(
          join(installDir, 'package.json'),
          JSON.stringify({ name: 'tarball-consumer', private: true, version: '1.0.0' }),
        );
        const inst = await runCmd(
          'npm',
          ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', tgzPath],
          { cwd: installDir, timeoutMs: PACKAGING_TIMEOUT_MS },
        );
        expect(inst.exitCode, `npm install tarball failed: ${inst.stderr}`).toBe(0);

        const installedPkg = join(installDir, 'node_modules', 'botmux-plugin-slack');
        const isolatedDist = join(tmp, 'isolated-dist');
        await fsp.cp(join(installedPkg, 'dist'), isolatedDist, { recursive: true });

        const topPkgs = await fsp.readdir(join(installDir, 'node_modules'));
        expect(topPkgs.filter(p => !p.startsWith('.'))).toEqual(['botmux-plugin-slack']);

        const svc = (await import(pathToFileURL(join(isolatedDist, 'service', 'index.js')).href)) as {
          default: { mode: string; pm2: { script: string } };
        };
        expect(svc.default.mode).toBe('auto');
        expect(svc.default.pm2.script).toBe('./service/runner.js');
        const cli = (await import(pathToFileURL(join(isolatedDist, 'cli', 'index.js')).href)) as {
          default: Record<string, unknown>;
        };
        expect(typeof (cli.default['slack-plugin'] ?? cli.default.slack)).toBe('object');

        const nodeProbe = await runCmd(
          'node',
          [
            '--input-type=module',
            '-e',
            [
              `const svc = (await import(${JSON.stringify(join(isolatedDist, 'service', 'index.js'))})).default;`,
              `const cli = (await import(${JSON.stringify(join(isolatedDist, 'cli', 'index.js'))})).default;`,
              `const dash = await import(${JSON.stringify(join(isolatedDist, 'dashboard', 'index.js'))});`,
              `if (svc.mode !== 'auto' || svc.pm2.script !== './service/runner.js') process.exit(2);`,
              `if (typeof cli['slack-plugin'] !== 'object' && typeof cli.slack !== 'object') process.exit(3);`,
              `if (typeof dash.default !== 'function') process.exit(4);`,
              `console.log('NODE_OK');`,
            ].join(' '),
          ],
          { cwd: tmp, timeoutMs: 60_000 },
        );
        expect(nodeProbe.exitCode, `Node probe failed: ${nodeProbe.stderr}`).toBe(0);
        expect(nodeProbe.stdout.includes('NODE_OK')).toBe(true);

        const runnerHome = join(tmp, 'runner-home');
        const dataRoot = join(runnerHome, '.botmux', 'slack');
        const pluginHome = join(runnerHome, '.botmux', 'plugins', 'slack');
        await fsp.mkdir(runnerHome, { recursive: true, mode: 0o700 });
        const port = await freePort();
        const runner = spawn('node', [join(isolatedDist, 'service', 'runner.js')], {
          cwd: tmp,
          env: {
            ...process.env,
            HOME: runnerHome,
            PORT: String(port),
            BOTMUX_SLACK_CONTROLLER_PORT: String(port),
            BOTMUX_SLACK_ROOT: dataRoot,
            BOTMUX_PLUGIN_ID: 'slack',
            BOTMUX_PLUGIN_CARD_ACTION_TOKEN: 'a'.repeat(43),
            BOTMUX_PLUGIN_HOME: pluginHome,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let runnerErr = '';
        runner.stderr?.on('data', c => {
          runnerErr = (runnerErr + String(c)).slice(-8192);
        });
        try {
          const descriptor = join(dataRoot, 'controller.json');
          const earlyExit = new Promise<string>(resolveP => {
            runner.on('exit', code => resolveP(`runner exited early code=${code} stderr=${runnerErr}`));
          });
          const readiness = waitForFile(descriptor, 60_000).then(() => 'ready' as const);
          const outcome = await Promise.race([readiness, earlyExit]);
          if (outcome !== 'ready') throw new Error(outcome);
          const desc = JSON.parse(await fsp.readFile(descriptor, 'utf8')) as {
            endpoint: string;
            pid: number;
            tokenFile: string;
          };
          expect(desc.endpoint.startsWith('http://127.0.0.1:')).toBe(true);
          expect(desc.pid).toBe(runner.pid);
          expect(desc.tokenFile).toContain('card-actions.token');

          const healthUrl = `${desc.endpoint}/health`;
          const anonHealth = await fetch(healthUrl, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
          expect(anonHealth?.status).toBe(401);
          const controllerToken = 'a'.repeat(43);
          const healthRes = await fetch(healthUrl, {
            signal: AbortSignal.timeout(5_000),
            headers: {
              Authorization: `Bearer ${controllerToken}`,
              'X-Botmux-Plugin-Id': 'slack',
            },
          }).catch(() => undefined);
          expect(healthRes?.status).toBe(200);
          expect(JSON.stringify(desc)).not.toContain(controllerToken);

          const closed = new Promise<number | null>(resolveP => runner.on('close', code => resolveP(code)));
          runner.kill('SIGTERM');
          const code = await Promise.race([
            closed,
            new Promise<null>(resolveP => setTimeout(() => resolveP(null), 15_000)),
          ]);
          expect(code, `runner should exit 0 on SIGTERM; stderr=${runnerErr}`).toBe(0);
        } finally {
          if (runner.exitCode === null && runner.signalCode === null) {
            runner.kill('SIGKILL');
          }
        }
      } finally {
        await fsp.rm(tmp, { recursive: true, force: true });
      }
    },
    PACKAGING_TIMEOUT_MS,
  );

  it('defines Bun 1.5 CI and GitHub Release SHA-512 sidecar publishing cleanly', async () => {
    const ci = await fsp.readFile(join(rootDir, '.github', 'workflows', 'ci.yml'), 'utf8');
    expect(ci.includes('oven-sh/setup-bun@v2')).toBe(true);
    expect(ci.includes('bun-version: 1.5.0')).toBe(true);
    expect(ci.includes('bun install --frozen-lockfile')).toBe(true);
    expect(ci.includes('bun run test')).toBe(true);

    const pub = await fsp.readFile(join(rootDir, '.github', 'workflows', 'publish.yml'), 'utf8');
    expect(pub.includes('bun-version: 1.5.0')).toBe(true);
    expect(pub.includes('.sha512')).toBe(true);
    expect(pub.includes('gh release create')).toBe(true);

    const pkg = JSON.parse(await fsp.readFile(join(rootDir, 'package.json'), 'utf8')) as {
      publishConfig?: { registry?: string };
    };
    expect(pkg.publishConfig?.registry).toBe('https://registry.npmjs.org/');
  });
});
