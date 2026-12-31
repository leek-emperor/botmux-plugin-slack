import { useEffect, useRef, useState, useSyncExternalStore } from '../react-runtime.js';
import type {
  SlackConfigPatchDto,
  SlackConfigViewDto,
  SlackConnectionDto,
  SlackGroupSessionMode,
  SlackLogsDto,
  SlackLogSource,
} from '../../im/slack/contract/dashboard-dto.js';
import { slackErrorCode, type SlackStore } from './slack-store.js';
import { createSlackTranslator, type SlackTranslator } from './slack-i18n.js';

const defaultTranslate = createSlackTranslator('zh');

export function slackStatusKey(connection: Pick<SlackConnectionDto, 'connection' | 'gateway'>): string {
  return `slack.connection.${connection.gateway === 'unknown' ? 'unknown' : connection.connection}`;
}

export function slackConnectionLabel(
  connection: Pick<SlackConnectionDto, 'configuration' | 'label'>,
  tr: (key: string) => string,
): string {
  return connection.configuration === 'invalid' ? tr('slack.invalidLabel') : connection.label;
}

export function slackErrorText(code: string, tr: (key: string) => string): string {
  const key = `slack.error.${code}`;
  const text = tr(key);
  return text === key ? tr('slack.error.slack_request_failed') : text;
}

export function slackFailureText(reason: string | undefined, tr: (key: string) => string): string {
  const key = `slack.failure.${reason ?? 'unknown'}`;
  const text = tr(key);
  return text === key ? tr('slack.failure.unknown') : text;
}

export function slackRuntimeReasonText(reason: string | undefined, tr: (key: string) => string): string {
  if (!reason) return '';
  const key = `slack.runtimeReason.${reason}`;
  const text = tr(key);
  return text === key ? tr('slack.failure.unknown') : text;
}

export function slackConfigPatch(config: SlackConfigViewDto, users: string): SlackConfigPatchDto {
  return {
    revision: config.revision,
    displayName: config.displayName,
    cli: config.cli,
    backend: config.backend,
    model: config.model,
    workingDirectory: config.workingDirectory,
    groupSessionMode: config.groupSessionMode,
    hideLocalAddresses: config.hideLocalAddresses,
    allowedUsers: [...new Set(users.split(/\r?\n/).map(value => value.trim()).filter(Boolean))],
  };
}

export function confirmSlackDiscard(tr: SlackTranslator): boolean {
  return typeof window !== 'undefined' && typeof window.confirm === 'function'
    ? window.confirm(`${tr('slack.discardTitle')}\n${tr('slack.discard')}`)
    : false;
}

function useSlackDirtyGuard(dirty: boolean, tr: SlackTranslator): void {
  useEffect(() => {
    if (!dirty || typeof window === 'undefined') return;
    let previousHash = window.location.hash;
    let restoring = false;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    const click = (event: MouseEvent) => {
      const target = event.target;
      const anchor = target && typeof target === 'object' && 'closest' in target
        ? (target as Element).closest('a[href]')
        : null;
      if (anchor && !confirmSlackDiscard(tr)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const hashChange = () => {
      if (restoring) {
        restoring = false;
        return;
      }
      const next = window.location.hash;
      if (next === previousHash) return;
      if (confirmSlackDiscard(tr)) previousHash = next;
      else {
        restoring = true;
        window.location.hash = previousHash;
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    window.addEventListener('hashchange', hashChange);
    if (typeof document !== 'undefined') document.addEventListener('click', click, true);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      window.removeEventListener('hashchange', hashChange);
      if (typeof document !== 'undefined') document.removeEventListener('click', click, true);
    };
  }, [dirty, tr]);
}

export function SlackBotDefaultsCard({
  connection,
  client,
  tr = defaultTranslate,
  onDirtyChange,
}: {
  connection: SlackConnectionDto;
  client: SlackStore;
  tr?: SlackTranslator;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const access = useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
  const [config, setConfig] = useState<SlackConfigViewDto>();
  const [users, setUsers] = useState('');
  const [baseline, setBaseline] = useState<{ config: SlackConfigViewDto; users: string }>();
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const sequence = useRef(0);
  const savingRef = useRef(false);
  const [logs, setLogs] = useState<SlackLogsDto>();
  const [logSource, setLogSource] = useState<SlackLogSource>('gateway');
  const [logLines, setLogLines] = useState(100);
  const [logsBusy, setLogsBusy] = useState(false);
  const [logsError, setLogsError] = useState<string>();
  const logSequence = useRef(0);

  useEffect(() => {
    const seq = ++sequence.current;
    const current = () =>
      seq === sequence.current && client.snapshot().enabled && client.snapshot().epoch === access.epoch;
    setConfig(undefined);
    setUsers('');
    setBaseline(undefined);
    setError(undefined);
    setSaved(false);
    setSaving(false);
    savingRef.current = false;
    setLogs(undefined);
    setLogsError(undefined);
    setLogsBusy(false);
    logSequence.current++;
    if (access.enabled && connection.configuration === 'ready') {
      void client.config(connection.id).then(result => {
        if (!current()) return;
        const initialUsers = result.allowedUsers.join('\n');
        setConfig(result);
        setUsers(initialUsers);
        setBaseline({ config: result, users: initialUsers });
      }).catch(reason => {
        if (current()) setError(slackErrorCode(reason));
      });
    }
    return () => {
      sequence.current++;
      logSequence.current++;
    };
  }, [client, connection.id, connection.configuration, access.enabled, access.epoch, reload]);

  const row = access.connections.find(item => item.id === connection.id) ?? connection;
  const readonly = row.notice === 'sandbox_readonly';
  const dirty = Boolean(
    access.enabled
    && !readonly
    && config
    && baseline
    && (config.displayName !== baseline.config.displayName
      || config.model !== baseline.config.model
      || config.workingDirectory !== baseline.config.workingDirectory
      || config.cli !== baseline.config.cli
      || config.backend !== baseline.config.backend
      || config.groupSessionMode !== baseline.config.groupSessionMode
      || config.hideLocalAddresses !== baseline.config.hideLocalAddresses
      || users !== baseline.users),
  );
  useSlackDirtyGuard(dirty, tr);
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  if (!access.enabled) return null;
  const pending = access.pending.has(row.id) || !!row.operation;

  const save = async () => {
    if (!config || savingRef.current || readonly) return;
    const seq = sequence.current;
    const current = () =>
      seq === sequence.current && client.snapshot().enabled && client.snapshot().epoch === access.epoch;
    const patch = slackConfigPatch(config, users);
    if (config.admins.some(id => !patch.allowedUsers!.includes(id))) {
      setError('slack_admins_required');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setSaved(false);
    setError(undefined);
    try {
      const result = await client.patch(row.id, patch);
      if (!current()) return;
      const savedUsers = result.allowedUsers.join('\n');
      setConfig(result);
      setUsers(savedUsers);
      setBaseline({ config: result, users: savedUsers });
      setSaved(true);
    } catch (reason) {
      if (current()) setError(slackErrorCode(reason));
    } finally {
      if (current()) {
        savingRef.current = false;
        setSaving(false);
      }
    }
  };

  const readLogs = async () => {
    const seq = ++logSequence.current;
    const current = () =>
      seq === logSequence.current && client.snapshot().enabled && client.snapshot().epoch === access.epoch;
    setLogsBusy(true);
    setLogsError(undefined);
    setLogs(undefined);
    try {
      const result = await client.logs(row.id, logSource, logLines);
      if (current()) setLogs(result);
    } catch (reason) {
      if (current()) setLogsError(slackErrorCode(reason));
    } finally {
      if (current()) setLogsBusy(false);
    }
  };

  const update = <K extends keyof SlackConfigViewDto>(key: K, value: SlackConfigViewDto[K]) => {
    setConfig(current => (current ? { ...current, [key]: value } : current));
    setSaved(false);
  };

  const reloadConfig = () => {
    if (!dirty || confirmSlackDiscard(tr)) setReload(value => value + 1);
  };

  const displayLabel = slackConnectionLabel(row, tr);
  const envLabel = [config?.appTokenEnvName, config?.botTokenEnvName].filter(Boolean).join(' + ');
  return (
    <article className="slack-profile" data-connection-id={row.id}>
      <header>
        <h2 data-bot-name>{displayLabel}</h2>
        <p>{tr('provider.slack')} · <code>{row.teamIdHint}</code> / <code>{row.botUserIdHint}</code></p>
        <span
          className={`tag ${row.connection === 'connected' ? 'tag-ok' : ''}`}
          data-slack-status={row.connection}
        >
          {tr(slackStatusKey(row))}
        </span>
      </header>
      <p className="hint-warn">{tr('slack.singleInstance')}</p>
      <section className="bd-tile" aria-label={tr('slack.status')}>
        <h3>{tr('slack.status')}</h3>
        <dl className="slack-facts">
          <dt>{tr('slack.gateway')}</dt><dd>{tr(`slack.gateway.${row.gateway}`)}</dd>
          <dt>{tr('slack.ownership')}</dt><dd>{tr(`slack.ownership.${row.ownership}`)}</dd>
          <dt>{tr('slack.restart')}</dt><dd data-slack-restart={row.restartState}>{tr(`slack.restart.${row.restartState}`)}</dd>
        </dl>
        {row.configuration === 'invalid' ? <p role="alert">{tr('slack.invalid')}</p> : null}
        {row.notice ? <p className="hint-warn">{tr(`slack.notice.${row.notice}`)}</p> : null}
        {row.message === 'waiting_for_legacy' ? <p role="status">{tr('slack.waitingForLegacy')}</p> : null}
        {row.notRunning ? (
          <p>{tr(`slack.notRunning.${row.notRunning.cause}`)} {row.notRunning.exitCode != null ? `(${row.notRunning.exitCode})` : ''}</p>
        ) : null}
        {row.operation ? (
          <p role="status" data-slack-operation={row.operation.state}>
            {tr(`slack.action.${row.operation.action}`)} · {tr(`slack.operation.${row.operation.state}`)}
          </p>
        ) : null}
        {row.lastFailure ? <p role="alert">{tr('slack.lastFailure')}: {slackFailureText(row.lastFailure.reason, tr)}</p> : null}
        {row.lastRuntimeReason ? <p>{tr('slack.runtimeReason')}: {slackRuntimeReasonText(row.lastRuntimeReason, tr)}</p> : null}
        {access.error ? <p role="alert">{slackErrorText(access.error, tr)}</p> : null}
        <div className="actions">
          {(['start', 'stop', 'restart'] as const).map(action => (
            <button
              type="button"
              key={action}
              data-slack-action={action}
              disabled={pending || readonly || !(action === 'start' ? row.canStart : action === 'stop' ? row.canStop : row.canRestart)}
              onClick={() => void client.action(row.id, action)}
            >
              {tr(`slack.action.${action}`)}
            </button>
          ))}
          <button type="button" onClick={() => void client.refresh()}>{tr('slack.refresh')}</button>
        </div>
      </section>
      <section className="bd-tile" aria-label={tr('slack.config')}>
        <h3>{tr('slack.config')}</h3>
        {row.configuration === 'ready' && !config && !error ? <p role="status">{tr('slack.loading')}</p> : null}
        {config ? (
          <form onSubmit={event => { event.preventDefault(); void save(); }}>
            <fieldset disabled={saving || readonly}>
              {(['displayName', 'model', 'workingDirectory'] as const).map(key => (
                <div className="bd-row" key={key}>
                  <label>
                    <span>{tr(`slack.field.${key}`)}</span>
                    <input type="text" name={key} value={config[key]} onChange={event => update(key, event.currentTarget.value)} />
                  </label>
                </div>
              ))}
              <div className="bd-row">
                <label>
                  <span>{tr('slack.field.cli')}</span>
                  <select name="cli" value={config.cli} onChange={event => update('cli', event.currentTarget.value)}>
                    {config.availableClis.map(cli => <option key={cli} value={cli}>{cli}</option>)}
                  </select>
                </label>
              </div>
              <div className="bd-row">
                <label>
                  <span>{tr('slack.field.backend')}</span>
                  <select name="backend" value={config.backend} onChange={event => update('backend', event.currentTarget.value as 'pty' | 'tmux')}>
                    {config.availableBackends.map(backend => <option key={backend} value={backend}>{backend}</option>)}
                  </select>
                </label>
              </div>
              <div className="bd-row">
                <label>
                  <span>{tr('slack.field.groupSessionMode')}</span>
                  <select
                    name="groupSessionMode"
                    value={config.groupSessionMode}
                    onChange={event => update('groupSessionMode', event.currentTarget.value as SlackGroupSessionMode)}
                  >
                    <option value="per_thread">{tr('slack.mode.per_thread')}</option>
                    <option value="per_user">{tr('slack.mode.per_user')}</option>
                    <option value="shared">{tr('slack.mode.shared')}</option>
                  </select>
                </label>
              </div>
              <div className="bd-row">
                <label>
                  <span>{tr('slack.field.hideLocalAddresses')}</span>
                  <input
                    type="checkbox"
                    name="hideLocalAddresses"
                    checked={config.hideLocalAddresses}
                    onChange={event => update('hideLocalAddresses', event.currentTarget.checked)}
                  />
                </label>
              </div>
              <div className="bd-row">
                <label>
                  <span>{tr('slack.field.allowedUsers')}</span>
                  <textarea
                    name="allowedUsers"
                    rows={4}
                    value={users}
                    onChange={event => { setUsers(event.currentTarget.value); setSaved(false); }}
                  />
                </label>
              </div>
              <p>{tr('slack.admins')}: {config.admins.join(', ')}</p>
              <p className="bd-section-note">{tr('slack.restartHelp')}</p>
              <button type="submit" className="primary" data-slack-save>{tr('slack.save')}</button>
            </fieldset>
            <dl className="slack-facts">
              <dt>{tr('slack.credential')}</dt><dd>{tr(`slack.credential.${config.credentialSource}`)} {envLabel}</dd>
              <dt>{tr('slack.identityHint')}</dt><dd>{config.teamIdHint} / {config.botUserIdHint}</dd>
              <dt>{tr('slack.corePort')}</dt><dd>{config.managedCorePort}</dd>
            </dl>
          </form>
        ) : null}
        {saved ? <p role="status">{tr('slack.saved')}</p> : null}
        {error ? <p role="alert">{slackErrorText(error, tr)}</p> : null}
        {row.configuration === 'ready' ? (
          <button type="button" disabled={saving} onClick={reloadConfig}>{tr('slack.reloadConfig')}</button>
        ) : null}
      </section>
      <section className="bd-tile" aria-label={tr('slack.logs')}>
        <h3>{tr('slack.logs')}</h3>
        <div className="actions">
          <label>
            {tr('slack.logSource')}{' '}
            <select
              name="logSource"
              value={logSource}
              onChange={event => {
                logSequence.current++;
                setLogs(undefined);
                setLogsError(undefined);
                setLogsBusy(false);
                setLogSource(event.currentTarget.value as SlackLogSource);
              }}
            >
              <option value="gateway">{tr('slack.gateway')}</option>
              <option value="core">{tr('slack.core')}</option>
            </select>
          </label>
          <label>
            {tr('slack.logLines')}{' '}
            <input
              type="number"
              name="logLines"
              min={1}
              max={2000}
              value={logLines}
              onChange={event => {
                logSequence.current++;
                setLogs(undefined);
                setLogsError(undefined);
                setLogsBusy(false);
                setLogLines(Math.max(1, Math.min(2000, Number(event.currentTarget.value) || 100)));
              }}
            />
          </label>
          <button type="button" disabled={logsBusy} data-slack-read-logs onClick={() => void readLogs()}>
            {tr('slack.readLogs')}
          </button>
        </div>
        {logsError ? <p role="alert">{slackErrorText(logsError, tr)}</p> : null}
        {logs?.sandboxHint ? <p>{tr('slack.notice.sandbox_readonly')}</p> : null}
        {logs ? (['out', 'err'] as const).map(stream => (
          <div key={stream}>
            <h4>{stream === 'out' ? 'stdout' : 'stderr'} · {tr(`slack.log.${logs.streams[stream].status}`)}</h4>
            {logs.streams[stream].truncated ? <p>{tr('slack.log.truncated')}</p> : null}
            <pre className="slack-log">{logs.streams[stream].text}</pre>
          </div>
        )) : null}
      </section>
    </article>
  );
}
