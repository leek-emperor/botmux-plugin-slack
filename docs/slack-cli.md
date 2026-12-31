# Slack CLI Reference

The plugin registers `botmux slack` (and alias `botmux slack-plugin`).

## Commands

```bash
# Interactive setup and admin DM pairing (tokens are hidden)
botmux slack setup

# Check registered connections, desired state, and live phase
botmux slack status
botmux slack status --json

# Lifecycle operations via the local plugin controller
botmux slack start <member-name-or-config-id>
botmux slack stop <member-name-or-config-id>
botmux slack restart <member-name-or-config-id>
botmux slack start --config ~/.botmux/slack/connections/<hash>/config.json

# Run a single connection in the foreground
botmux slack --config ~/.botmux/slack/connections/<hash>/config.json

# Read bounded gateway or dedicated Core logs (1..2000 lines)
botmux slack logs --config ~/.botmux/slack/connections/<hash>/config.json --lines 100
botmux slack logs --config ~/.botmux/slack/connections/<hash>/config.json --core --lines 200

# Verify a Slack user's identity into a new 0600 file without modifying allowlists
botmux slack identify --config ~/.botmux/slack/connections/<hash>/config.json --output ./verified-user.json
botmux slack identify --secret-file ./slack-secrets.json --output ./verified-user.json
botmux slack identify --app-token-env SLACK_APP_TOKEN --bot-token-env SLACK_BOT_TOKEN --output ./verified-user.json
```

## In-Chat Slash Commands

Authorized Slack users can send commands in Direct Messages or by mentioning `@bot /command` in a channel:

- `/status`: Inspect whether the current route is idle, running a turn, or holding an unconfirmed result.
- `/stop`: Request cancellation of the active turn on this route (initiator or admin).
- `/restart`: Unbind the current route so the next message starts a fresh session.
- `/help` (or `/commands`): List available commands.
- `/grant <U0123ABC|@user>`: (Admin only) Add a Slack User ID to `allowedUsers` via locked CAS update.
- `/revoke <U0123ABC|@user>`: (Admin only) Remove a non-admin Slack User ID from `allowedUsers` and immediately revoke active turns.
- `/repo [relative-path]`: View or switch the route's working subdirectory within the configured `workingDirectory` root (admin required on shared/per-thread channel routes).
