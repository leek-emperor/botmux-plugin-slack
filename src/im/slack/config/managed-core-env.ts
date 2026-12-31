import { resolve } from 'node:path';
import {
  NativeGatewayManagedCoreSettingsError,
  nativeGatewayManagedCoreEnvironment,
  type NativeGatewayManagedCoreSettingsInput,
} from '@botmux-ai/native-gateway-sdk';
import type { SlackRuntimeManagedCoreSettings } from '../contract/runtime-config.js';
import { slackWebProxyBasePortForCorePorts } from './core-port-ranges.js';

export interface SlackManagedCoreConfig {
  managedCore?: SlackRuntimeManagedCoreSettings;
  appTokenEnv?: string;
  botTokenEnv?: string;
}

export function slackSecretEnvNames(config: Pick<SlackManagedCoreConfig, 'appTokenEnv' | 'botTokenEnv'>): string[] {
  const names: string[] = [];
  if (config.appTokenEnv) names.push(config.appTokenEnv);
  if (config.botTokenEnv) names.push(config.botTokenEnv);
  return names;
}

export function slackNativeCoreSettings(
  config: SlackManagedCoreConfig,
): NativeGatewayManagedCoreSettingsInput {
  const settings = config.managedCore;
  if (!settings) throw new NativeGatewayManagedCoreSettingsError('slack_managed_core_required');
  return {
    botId: settings.botId,
    cli: settings.cli,
    backend: settings.backend,
    workingDirectory: resolve(settings.workingDirectory),
    stateDir: resolve(settings.stateDir),
    port: settings.port,
    ...(settings.model ? { model: settings.model } : {}),
    webProxyBasePort: settings.webProxyBasePort ?? slackWebProxyBasePortForCorePorts([settings.port]),
  };
}

export function slackManagedCoreEnvironment(
  config: SlackManagedCoreConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return nativeGatewayManagedCoreEnvironment(
    slackNativeCoreSettings(config),
    baseEnv,
    slackSecretEnvNames(config),
  );
}
