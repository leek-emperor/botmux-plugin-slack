# Dedicated Core & Controller Architecture

`botmux-plugin-slack` follows Botmux's `nativeGatewayProtocol: 1` isolation architecture:

1. **Single Loopback Controller (`127.0.0.1:19364` default)**:
   - Managed by Botmux's plugin host (`mode: "auto"`, `hostAdminOnly: true`).
   - Authenticates requests exclusively with `BOTMUX_PLUGIN_CARD_ACTION_TOKEN` and `x-botmux-plugin-id: slack`.
   - Exposes `/health`, `/botmux/dashboard-summary`, and `/connections/*` for the `#/plugins/slack` dashboard and `botmux slack start|stop|restart`.
2. **Per-Connection Gateway Runner**:
   - Spawned as `node dist/service/runner.js gateway --config <file>` under `~/.botmux/slack/connections/<sha256(teamId:botUserId)>/`.
   - Holds an advisory `gateway.lock` instance lock and records birth-attested runtime evidence in `runtime.json`.
   - Exits with code `78` (`SLACK_GATEWAY_NO_RESTART_EXIT_CODE`) on permanent configuration or credential revocation so the supervisor parks cleanly instead of crash-looping.
3. **Dedicated Botmux Core Child**:
   - Launched solely via the host-supplied `BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH` descriptor from `@botmux-ai/native-gateway-sdk`.
   - Scrubs Slack credential environment variables before child spawn.
   - Allocates non-overlapping 100-port web proxy ranges starting at `21000` (`SLACK_WEB_PROXY_RANGE_START`) and default Core ports starting at `19230`, avoiding port collisions with other IM plugins.
