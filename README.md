# Linq channel for OpenClaw

An external [OpenClaw](https://github.com/openclaw/openclaw) channel using the [Linq messaging API](https://linqapp.com). Linq hosts the phone infrastructure: no Mac is required on the OpenClaw host. A separate Linq account, paid service, API token and provisioned number are required. This is the `linq` channel, not the local `imessage` channel or an Apple-operated API.

## Requirements and installation

Requires **OpenClaw 2026.10.1 or newer**. Automated package and Gateway checks cover the minimum release; development and live handset verification use 2026.10.9. Earlier hosts either lack required runtime APIs or restrict the durable ingress queue to trusted official plugins. Use a Node version supported by your host.

Install the plugin from ClawHub:

```bash
openclaw plugins install clawhub:@linq/openclaw-linq-plugin
```

Use the full name. ClawHub doesn't find the package without `@linq/`, and without `clawhub:` older OpenClaw versions look for it on npm, where it isn't published.

OpenClaw shows ClawHub's security audit and the plugin's capabilities, and asks you to accept each. In a script, add `--accept-capabilities`.

To try a change that isn't released yet, build the package from a checkout and install it:

```bash
npm ci --ignore-scripts
npm pack
openclaw plugins install ./openclaw-linq-plugin-*.tgz
```

The tarball contains compiled JavaScript, a separate setup entry, the channel manifest, README and license. An arbitrary source checkout is not equivalent to this built artifact. Include plugin id `linq` if your host uses a plugin allowlist. Do not enable two copies.

## Guided setup

Run `openclaw configure --section channels` and select **Linq (Messaging API)**. The wizard:

1. Accepts a masked token or host-managed SecretRef and probes available numbers.
2. Selects the sending phone number in E.164 format.
3. Offers existing HTTPS ingress, path-scoped Tailscale/Cloudflare instructions, or explicit outbound-only mode. It does not start tunnels or expose the Gateway UI.
4. After confirmation, creates/reuses a subscription for **only the selected phone number**, subscribes to `message.received`, `reaction.added` and `reaction.removed`, pins webhook version `2026-02-03`, and saves the signing secret. A forbidden phone-filtered subscription is never silently broadened into account-wide access.

An existing subscription without its secret needs explicit recreation. Shared/multi-number subscriptions are not automatically deleted. A new webhook URL is subscribed before the old subscription is removed; replacing a subscription on the same URL briefly interrupts inbound delivery. If nothing could be changed at Linq, setup keeps the previous settings. Switching to outbound-only asks before removing an owned subscription; failed/shared cleanup preserves existing configuration.

Setup success means **configuration prepared**, not internet reachability verified. Start/reload your Gateway normally, then send a message from an intended sender and verify its response, policy and status. Restrict public reverse-proxy access to the webhook path, not the whole Gateway.

## Manual configuration

Example `openclaw.json` (provide the environment variables and configure SecretRef providers through normal OpenClaw secrets configuration):

```json
{
  "channels": {
    "linq": {
      "enabled": true,
      "apiToken": {
        "source": "env",
        "provider": "default",
        "id": "LINQ_API_TOKEN"
      },
      "fromPhone": "+15555550101",
      "dmPolicy": "pairing",
      "webhookPath": "/linq-webhook",
      "webhookUrl": "https://messages.example.com/linq-webhook?version=2026-02-03",
      "webhookSecret": {
        "source": "env",
        "provider": "default",
        "id": "LINQ_WEBHOOK_SECRET"
      }
    }
  }
}
```

Setting `webhookUrl` manually does not create a remote subscription. Create one in Linq for that exact version-pinned URL, only the selected number, and `message.received`, `reaction.added` and `reaction.removed`; store its signing secret. Inbound startup requires token, `fromPhone` and secret. The route runs on the existing Gateway HTTP server, not a new port. The legacy `webhookHost` field is accepted for migration but unused.

For outbound-only set `inboundEnabled: false`; no webhook route is registered. `fromPhone` remains required for phone-number targets. Use **one** of `apiToken` or `tokenFile`. Literal tokens work, but SecretRefs are preferable. The host resolves env/file/exec SecretRefs; the plugin does not bypass provider policy. Implicit `LINQ_API_TOKEN` fallback is default-account only. An explicitly unreadable or empty token file fails closed.

### Sender policy and upgrades

- `pairing` is the default: unknown direct senders get a host-managed, account-scoped challenge instead of reaching the agent.
- `allowlist` accepts only `allowFrom` entries / approved senders.
- `open` deliberately accepts anyone, even when `allowFrom` is absent. A `"*"` in `allowFrom` does the same under `pairing` and `allowlist`; setup removes it when an account stops being open.
- `disabled` blocks inbound DMs; `enabled: false` disables the whole account.

**Upgrade notice:** an omitted policy no longer implicitly opens the bot to everyone. Explicit old `open` configurations remain open; review that choice. Groups, messages from the bot and messages addressed to another Linq line never enter the direct-message agent route. In direct messages, email-only iMessage sender identities are ignored; only E.164 phone senders are admitted. The log says why a message was ignored. Replies use the provider chat id. Slash commands work for approved senders. When an account is open to anyone, only senders listed in `allowFrom` can run them; a `"*"` entry or an earlier pairing approval does not count.

### Separate conversations

OpenClaw keeps **all direct messages in one conversation by default**, so the agent can repeat what one person said to another. If more than one person can text the number, set:

```json
{ "session": { "dmScope": "per-account-channel-peer" } }
```

Setup asks about this when it has not been decided yet, and the Gateway logs a warning when several people share a conversation. The setting applies to every OpenClaw channel.

### Group chats

The agent joins a group when someone adds the Linq number to it. Groups follow OpenClaw's [shared group rules](https://docs.openclaw.ai/channels/groups):

- **Who can trigger it:** `groupPolicy` defaults to `allowlist`, which accepts senders in `groupAllowFrom`, or the senders named in `allowFrom` when that is unset. Opening direct messages (`dmPolicy: "open"`, a `"*"` in `allowFrom`) and pairing approvals never open groups. `groupPolicy: "open"` or a `"*"` in `groupAllowFrom` accepts any member; `disabled` ignores groups. Messages from the plugin's other numbers are ignored, so two agents cannot answer each other forever. Entries can be phone numbers or Apple ID emails.
- **Which groups:** setting `groups` limits the agent to the listed Linq chat ids. Use `"*"` for every group; an empty list allows none. The log names the chat id of a group it ignores.
- **When it replies:** when it is mentioned, when someone replies in a thread where it has written, or when the text matches a configured `mentionPatterns` entry. SMS and RCS members cannot send a real mention, so give them a pattern. Set `requireMention: false` on a group, or have an owner (`commands.ownerAllowFrom`) send `/activation always` in it, to answer every allowed message. Once `commands.ownerAllowFrom` is set, OpenClaw runs slash commands for those owners only, on every channel.
- **What it sees:** messages from allowed senders that did not trigger a reply are included as context with the next one, up to `historyLimit` (default 20, which is also the most OpenClaw shows; `0` turns it off). A slash command leaves them for the next question. Messages from other members are never passed to the agent. This context is held in memory and is lost on restart.
- **Which tools:** `tools` limits what the agent can use in a group, and `toolsBySender` does so for one member, for example `"id:+15555550102"`. A member's own setting replaces the group's, so repeat what should stay denied.

```json
{
  "channels": {
    "linq": {
      "groupPolicy": "allowlist",
      "groupAllowFrom": ["+15555550102", "dana@example.com"],
      "groups": {
        "*": { "requireMention": true, "tools": { "deny": ["exec"] } }
      }
    }
  },
  "messages": { "groupChat": { "mentionPatterns": ["\\bclaw\\b"] } }
}
```

Each group has its own session, separate from direct messages. To send to a group, use `linq:group:<chat_id>`.

### Multiple accounts

Use `channels.linq.accounts.<id>` and set `defaultAccount` to an existing id. Each inbound account needs a distinct `fromPhone`, `webhookPath`, subscription and signing secret. Duplicate paths fail startup. A number configured at the top level keeps working next to named accounts, unless a named account uses that number or has none of its own. Accounts inherit every top-level setting they do not set, including `dmPolicy`; an account with its own stricter `dmPolicy` does not inherit a `"*"` in `allowFrom`. Account ids ignore letter case. Explicit account credentials override the base credential source. Avoid a base signing secret across different subscriptions. Named accounts do not inherit the implicit environment-token fallback. Pairing, queues and outgoing account selection are scoped.

## Sending and capabilities

Targets: `linq:+15555550102`, `linq:chat:<chat_id>`, `linq:<accountId>:+15555550102`, or `linq:<accountId>:chat:<chat_id>`.

| Feature                                  | Support                                                           |
| ---------------------------------------- | ----------------------------------------------------------------- |
| Direct text and links                    | Incoming/outgoing; iMessage/RCS/SMS selection is Linq’s           |
| Incoming media                           | Authorized HTTPS media staged in the host store for agent input                      |
| Outgoing media                           | HTTPS URLs or host-authorized local files                         |
| Local media upload                       | Linq attachment negotiation and guarded upload; 100 MiB local cap |
| Quoted replies                           | Provider message-id references                                    |
| Read/typing                              | Best-effort, authorized iMessage conversations only; typing also in groups, for as long as the agent works |
| Reactions                                | The agent can add and remove its own, and hears about those on its messages; see [Reactions](#reactions) |
| Sender policy/routing                    | Stable host ingress and account-scoped pairing                    |
| Webhook persistence/replay/restart       | Host SQLite ingress queue                                         |
| Durable final replies                    | Host message adapter, receipts, fences and idempotency keys       |
| Group chats                              | Mention-gated text and media; no read receipts (Linq limitation)  |
| Sending mentions, managing group members | **Not implemented**                                               |
| Edit, unsend, placing stickers           | **Not implemented**; not advertised                               |
| Native voice notes, calls, live location | **Not implemented**; ordinary audio files may be media            |

Provider plan, recipient, file-size, format, throughput and outbound engagement limits still apply. Inbound attachments use the host SSRF guard, a 100 MiB per-file cap, a 30-second deadline and local staging before agent dispatch. A temporary download failure is retried for up to six attempts; a permanent one (deleted, refused or over the cap) is not. Either way the message is then delivered with a note in place of the attachment, so later messages in that chat are not held up. Local files must pass host media-root/read policy. Uploads use the host SSRF guard; no Linq bearer token goes to the upload host. Remote media must be reachable by Linq. Attachment URLs do not expire by default. On Linq's opt-in ephemeral tier they last 15 minutes and the file is removed after roughly 24–48 hours; the plugin requests a fresh URL when one is refused.

### Reactions

The agent can react with the `react` action of OpenClaw's `message` tool. Without a `messageId` the reaction goes to the message it is answering. ❤️ 👍 👎 😂 ‼️ ❓ become iMessage tapbacks, and any other single emoji is sent as it is. `remove: true` takes one reaction back, and an empty emoji takes back all of the agent's own.

When someone who may message the agent reacts to one of its messages, the agent reads about it with the next message. A reaction never starts an answer by itself. In a group, reactions of allowed members count without a mention.

A webhook subscription made by an older version only receives messages. When the Gateway starts, the plugin adds the two reaction events to it, if it has exactly this account's `webhookUrl` and only its `fromPhone`. Its signing secret stays the same. Without a `webhookUrl` in the configuration, add `reaction.added` and `reaction.removed` to the subscription in Linq yourself.

## Delivery and security

Only Standard Webhooks `webhook-id`, `webhook-timestamp` and `webhook-signature` authentication is accepted. Signatures cover original bytes with five-minute timestamp tolerance. Bodies are capped at 1 MiB with a five-second read deadline. No unsigned/legacy-header fallback.

For valid messages, HTTP 200 is withheld until the full envelope is durably admitted. Storage failure returns a retryable error. Event ids deduplicate in-flight/completed events within host standard retention; per-chat lanes preserve queued ordering and pending work resumes after restart. Unsupported event types are safely ignored. This is at-least-once processing with deduplication, **not end-to-end exactly-once** across provider/network/model failures.

Outgoing sends use provider idempotency keys and real receipts. Server errors, timeouts and network failures are retried up to five times over about 15 seconds; 429 responses are retried as Retry-After asks. Every retry repeats the same key, so Linq returns the original message instead of sending a second one. A reply interrupted by a Gateway crash is sent again with that same key after the restart; OpenClaw waits about a minute before it does. Other refusals are surfaced with Linq's error code. Linq refuses a first message to a new number when it contains a link or is a reply. Presence failure does not fail a valid message.

Linq operates the messaging endpoint and can process content. iMessage transport encryption does not hide content from that provider; SMS has different security properties. Durable ingress stores envelopes under OpenClaw state: apply normal host storage/retention safeguards.

## Development and verification

See [CONTRIBUTING.md](./CONTRIBUTING.md) to set up, test and send a change. GitHub runs these checks on every pull request.

`npm run check` typechecks, runs unit/HTTP fixtures, builds, and exercises the released host loader, registered runtime, SQLite queue and sender policies in independent processes. `test/integration.mjs` deliberately exits after durable ACK and verifies recovery/replay in a new process. It uses private temporary state and fixture credentials, not your Gateway.

`test/gateway-integration.mjs` starts the actual Gateway with an isolated config and a deterministic model/provider fixture. It covers signed delivery, replay, sender denial, photos, links, attachment outages, failed sends, a Gateway crash during a send, message order, commands on an open account, separate conversations, inherited account policy and pairing. Pass part of a scenario name to run only that one, for example `node test/gateway-integration.mjs pairing`. This is synthetic pipeline proof, not real provider or handset delivery.

The Gateway test packs the plugin and runs that package. Set `LINQ_PACKAGE_ROOT` to an installed/extracted tarball’s absolute root to make both integration tests use it instead. To try a change by hand, install the output of `npm pack`: with `plugins.load.paths` pointing at a checkout, OpenClaw cannot render `/status`. The harness locates version-specific host loader internals only for verification; production imports use public SDK subpaths.

Tests do not establish real Linq permissions, provisioning, public webhook reachability, Apple availability, carrier delivery or live media-format support. See [VERIFICATION.md](https://github.com/linq-team/openclaw-linq-plugin/blob/main/VERIFICATION.md) for the text and photo tests on a real phone from November 2, 2026, before group chats and reactions.

## License

MIT. Builds on the original plugin and contributions from Dallin Romney and Peter Steinberger.
