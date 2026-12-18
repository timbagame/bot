# Timba Wrapped deployment

## Automatic runtime

The normal bot image starts the bot and its Wrapped child. The existing Podman auto-update timer pulls the published bot image. The child serves port 8787 inside timba.network. Do not publish it on the host. No additional service, server checkout, user list, database export, group ID, share key file or extra bot token is needed. No changes to the Oracle image or host Quadlet are required.

The parent opens games.sqlite read-only and reads existing Telegram mappings and confirmed tip rows. It rechecks the signed Telegram identity, queries the configured Oracle /indexer/api/player-games with the existing credential, and computes the recap. A missing or ambiguous mapping never selects an arbitrary wallet. Up to six cold lookups run concurrently. Successful wallet results expire after five minutes. Incomplete responses fail instead of silently truncating results. USD requires usable prices from Oracle. Test under realistic load before announcing to a large audience.

The child receives a public bot ID, public origin, port and a fresh signing key. No Telegram or Oracle token is passed in its environment. Both processes share the bot container and filesystem. This is not an OS security boundary. The bot alone prepares Telegram shares. Never expose the internal API or Oracle directly.

## One-time routing and registration

Route https://wrapped.timba.cc/ exclusively to the Wrapped listener at http://bot:8787 using the existing private network. Keep the launch page until the origin passes checks. Never proxy the bot internal port or Oracle. Disable caching and sensitive request logging. Verify the home page loads app.mjs and an unsigned JSON POST to /api/open with the matching Origin returns 401. Verify /internal/completed returns 404. A Coming soon page alone does not indicate readiness.

In BotFather select /newapp, @playtimbabot, Timba Wrapped, the supplied description and 640x360 photo, /empty, https://wrapped.timba.cc/ and short name wrapped. If already registered, verify the existing URL. Open https://t.me/playtimbabot/wrapped?startapp=wrapped_2026 from two real accounts and check distinct totals, share and download. Confirm an unmapped account sees no personal data.

## Launch

An authorized bot administrator sends /wrappedlaunch privately, taps Choose group, selects a group where the bot can send photos, verifies the preview and confirms Publish to group. Test a private group first. No broadcast is sent on deploy. Pin manually. Each group and year is reserved before sending. Inspect uncertain deliveries before attempting recovery. To pause, restore the launch page and unpin the announcement. Preserve the announcement ledger.
