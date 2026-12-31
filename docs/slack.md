# Slack Channel Guide

`botmux-plugin-slack` connects a Slack App to a dedicated local Botmux Core instance over Slack Socket Mode (`nativeGatewayProtocol: 1`).

## Required Slack Scopes & Events

Configure your Slack App at `https://api.slack.com/apps`:

| Token / Feature | Required Setting | Purpose |
| --- | --- | --- |
| Socket Mode App-Level Token (`xapp-...`) | `connections:write` | Opens outbound WSS connections via `apps.connections.open` |
| Bot User OAuth Token (`xoxb-...`) | `chat:write`, `im:history`, `app_mentions:read` | Verifies bot identity (`auth.test`), receives DMs and `@bot` mentions, and posts replies (`chat.postMessage`) |
| App Home | Enable Messages Tab + allow user messages | Required so administrators and allowed users can DM the bot |
| Event Subscriptions (Bot Events) | `message.im`, `app_mention` | Delivers 1:1 DMs and channel mentions over Socket Mode |

To use the bot inside a public or private Slack channel, invite the bot to that channel first (`/invite @your-bot`) and mention it (`@your-bot ...`).

## Channel Session Modes

Each connection configures `groupSessionMode` for channel conversations (`channel`, `group`, `mpim`):

- `per_thread` (default): Every Slack thread (`thread_ts`, or the root mention's `ts`) maps to its own isolated Botmux Core session, and replies are always posted inside that thread. Mentioning `@bot` again inside the same thread continues the same coding session, while a new top-level channel mention starts a fresh session.
- `per_user`: Each Slack user (`U...`) gets their own session per channel, while replies still stay tidy inside threads.
- `shared`: All authorized users in the same channel share a single session.

1:1 Direct Messages (`im`) do not require `@bot` mentions. Top-level DMs share a per-user direct session, while threaded replies inside a DM route to that DM thread.

## Security Boundaries

- Plaintext tokens are never accepted on CLI flags, written into `config.json`, returned in Dashboard DTOs, or logged.
- Credentials live either in a `0600` regular file (`O_NOFOLLOW`, verified owner UID) under `~/.botmux/slack/connections/<sha256>/secrets/` or in `SLACK_*` environment variables scrubbed before spawning the managed Core process.
- Only Slack User IDs listed in `allowedUsers` are admitted; all other users, bots (`bot_id`), message edits/deletions, and foreign-team events are ignored before Core dispatch.
- Outbound replies chunk cleanly on UTF-8 code-point boundaries (`<= 3000` bytes per message), redact local `localhost` / `127.0.0.1` URLs by default (`hideLocalAddresses: true`), and never auto-replay ambiguous network failures (`uncertain` state requires explicit `/restart`).
