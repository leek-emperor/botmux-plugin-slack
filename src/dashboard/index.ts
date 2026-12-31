import {
  configureSlackReact,
  h,
  useEffect,
  useState,
  useSyncExternalStore,
  type SlackReact,
} from './react-runtime.js';
import {
  bindSlackStore,
  slackStore,
  unbindSlackStore,
} from './web/slack-store.js';
import type { SlackServiceFetch } from './web/slack-api.js';
import {
  confirmSlackDiscard,
  SlackBotDefaultsCard,
} from './web/slack-bot-defaults-card.js';
import { SlackConnectionsSection } from './web/slack-connections-section.js';
import {
  createSlackTranslator,
  type SlackLocale,
} from './web/slack-i18n.js';

export interface SlackPluginDashboardProps {
  pluginId: string;
  api: { react: SlackReact; serviceFetch: SlackServiceFetch };
  locale?: SlackLocale;
}

export default function SlackPluginDashboard({
  pluginId,
  api,
  locale,
}: SlackPluginDashboardProps) {
  configureSlackReact(api.react);
  const [selectedId, setSelectedId] = useState<string>();
  const [dirty, setDirty] = useState(false);
  const snapshot = useSyncExternalStore(slackStore.subscribe, slackStore.snapshot, slackStore.snapshot);
  const detectedLocale = locale ?? (typeof document !== 'undefined'
    && document.documentElement.lang.toLowerCase().startsWith('en') ? 'en' : 'zh');
  const tr = createSlackTranslator(detectedLocale);

  useEffect(() => {
    if (pluginId !== 'slack') return;
    bindSlackStore(api.serviceFetch);
    slackStore.setAccess(true, 1);
    void slackStore.refresh();
    return () => {
      setDirty(false);
      unbindSlackStore();
    };
  }, [api.serviceFetch, pluginId]);

  const selected = snapshot.connections.find(row => row.id === selectedId) ?? snapshot.connections[0];
  const select = (id: string) => {
    if (id === selected?.id) return;
    if (dirty && !confirmSlackDiscard(tr)) return;
    setDirty(false);
    setSelectedId(id);
  };

  return h('main', { className: 'slack-plugin-page', 'data-plugin-route': '#/plugins/slack' },
    h('h1', null, tr('slack.title')),
    pluginId !== 'slack' ? h('p', { role: 'alert' }, tr('slack.error.slack_not_found')) : null,
    pluginId === 'slack' ? h('div', { className: 'slack-plugin-layout' },
      h(SlackConnectionsSection, {
        client: slackStore,
        selectedId: selected?.id,
        onSelect: select,
        tr,
      }),
      selected ? h(SlackBotDefaultsCard, {
        key: selected.id,
        connection: selected,
        client: slackStore,
        tr,
        onDirtyChange: setDirty,
      }) : null,
    ) : null,
  );
}
