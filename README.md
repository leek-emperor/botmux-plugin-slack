# botmux-plugin-slack

Standalone Slack Socket Mode IM channel plugin for [Botmux](https://github.com/deepcoldy/botmux) (`id: slack`, `nativeGatewayProtocol: 1`).

This plugin connects Slack workspaces to dedicated local Botmux Core instances over outbound WebSockets (**Slack Socket Mode**) — no public inbound webhook or reverse proxy is required. Each registered Slack bot connection owns an isolated private directory (`0700` / `0600`), its own Botmux Core process, durable write-ahead message state, and thread-aware session routing.

## Capabilities

| Capability | Details |
| --- | --- |
| Outbound Socket Mode | Connects via `apps.connections.open` + WSS (`wss://wss*.slack.com`), handles `hello` handshake and graceful `disconnect` refresh frames |
| Direct Messages & Channels | 1:1 Direct Messages (`im`) trigger directly; public/private channels (`channel`, `group`, `mpim`) trigger on `@bot` mention and reply inside the Slack thread |
| Thread-Aware Sessions | Supports `per_thread` (default, each Slack thread is an isolated coding session), `per_user`, and `shared` channel session modes |
| Fail-Closed Security | Private `0600` credential storage (`O_NOFOLLOW`) or `SLACK_*` env references, explicit User ID allowlist (`allowedUsers`), admin pairing challenge, and local address redaction |
| Built-in Chat Commands | `/status`, `/stop`, `/restart`, `/help`, plus admin `/grant <U...\|@user>`, `/revoke <U...\|@user>`, and `/repo [relative-dir]` |
| Host Dashboard & CLI | `botmux slack setup\|status\|start\|stop\|restart\|logs\|identify` and host-admin dashboard at `#/plugins/slack` |

## Slack App Prerequisites

Create a Slack App at `https://api.slack.com/apps` for your workspace before running `botmux slack setup`:

1. Enable **Socket Mode** and generate an **App-Level Token** (`xapp-...`) with the `connections:write` scope.
2. Under **OAuth & Permissions → Bot Token Scopes**, add:
   - `app_mentions:read` (receive `@bot` mentions in channels)
   - `im:history` (receive 1:1 Direct Messages, also used for admin pairing)
   - `chat:write` (send replies in DMs and channel threads)
3. Under **App Home → Message Tab**, enable **Messages Tab** and check *"Allow users to send Slash commands and messages from the messages tab"* so you can DM the bot during pairing.
4. Under **Event Subscriptions**, enable events and subscribe to **Bot Events**:
   - `message.im`
   - `app_mention`
5. Install the app to your workspace and copy the **Bot User OAuth Token** (`xoxb-...`).

## Installation & Pairing

Requires **Botmux >= 3.86.0** (for native `hc` / `pty` / `tmux` managed-core backend support).

Once listed in `botmux-ai/plugin-market`, install from Botmux:

```bash
botmux plugin install slack
```

Or install directly from the verified GitHub Release (automatically checks the `.tgz.sha512` SRI sidecar and GitHub asset digest):

```bash
botmux plugin install github:leek-emperor/botmux-plugin-slack
```

Run interactive pairing on your host terminal (tokens are read without echo and stored in a `0600` private secret file under `~/.botmux/slack`):

```bash
botmux slack setup
```

During pairing, send the one-time `BOTMUX-ID-...` challenge code to your Slack bot in a 1:1 Direct Message. Your Slack User ID (`U...`) is bound as the initial administrator, and you can start the connection:

```bash
botmux start
botmux slack start --config ~/.botmux/slack/connections/<hash>/config.json
botmux slack status
```

## Documentation

Detailed guides are available in [docs/slack.md](./docs/slack.md), [docs/slack-cli.md](./docs/slack-cli.md), and [docs/slack-core.md](./docs/slack-core.md).

## Development & Verification

```bash
bun install --frozen-lockfile
bun run typecheck
bun run build
bun run validate
bun test
```

To run the full release gate (including browser layout verification and real Botmux Core verified-tarball + dual-connection integration tests against a built Botmux Core checkout):

```bash
BOTMUX_CORE_CHECKOUT=/path/to/botmux bun run test:release
```

## License

[MIT](./LICENSE)
