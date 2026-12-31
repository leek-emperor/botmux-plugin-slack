import { useEffect, useSyncExternalStore } from '../react-runtime.js';
import type { SlackStore } from './slack-store.js';
import { createSlackTranslator, type SlackTranslator } from './slack-i18n.js';
import { slackConnectionLabel, slackStatusKey } from './slack-bot-defaults-card.js';

const defaultTranslate = createSlackTranslator('zh');

export function useSlackConnections(client: SlackStore) {
  const snapshot = useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
  useEffect(() => {
    if (!snapshot.enabled) return;
    if (client.snapshot().loading) void client.refresh();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!client.snapshot().pending.size) void client.refresh();
    }, 5_000);
    return () => clearInterval(timer);
  }, [client, snapshot.enabled]);
  return { ...snapshot, onRefresh: client.refresh, onAction: client.action };
}

export function SlackConnectionsSection({
  client,
  selectedId,
  onSelect,
  tr = defaultTranslate,
}: {
  client: SlackStore;
  selectedId?: string;
  onSelect(id: string): void;
  tr?: SlackTranslator;
}) {
  const snapshot = useSlackConnections(client);
  return (
    <section className="slack-connections" aria-label={tr('slack.connections')}>
      <div className="actions">
        <h2>{tr('slack.connections')}</h2>
        <button type="button" onClick={() => void client.refresh()}>{tr('slack.refresh')}</button>
      </div>
      {snapshot.loading && !snapshot.connections.length ? <p role="status">{tr('slack.loading')}</p> : null}
      {snapshot.error ? <p role="alert">{snapshot.error}</p> : null}
      {!snapshot.loading && !snapshot.error && !snapshot.connections.length ? <p>{tr('slack.empty')}</p> : null}
      <ul>
        {snapshot.connections.map(connection => (
          <li key={connection.id}>
            <button
              type="button"
              data-connection-select={connection.id}
              aria-pressed={selectedId === connection.id}
              onClick={() => onSelect(connection.id)}
            >
              <span>{slackConnectionLabel(connection, tr)}</span>
              <small>{tr(slackStatusKey(connection))}</small>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
