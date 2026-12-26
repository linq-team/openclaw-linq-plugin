# Contributing

You don't need a Linq account, a phone or any keys to work on this plugin. The tests use a fake Linq API and a fake model.

## Set up

Use Node 24 (24.22.1 or newer).

```bash
npm ci --ignore-scripts
npm test
```

## Test your change

| Command | What it does | Time |
| --- | --- | --- |
| `npm test` | Unit tests | seconds |
| `npm run typecheck` | Type errors | seconds |
| `npm run check` | Everything: types, unit tests, build, and the plugin inside a real OpenClaw | about 3 minutes |

While you work on one behavior, run only the Gateway tests whose name contains some text:

```bash
npm run build
node test/gateway-integration.mjs pairing
```

Where to add a test:

- **One function or decision:** next to the code, as `src/**/*.test.ts`.
- **Something OpenClaw decides or stores**, such as who may send a message or what survives a restart: `test/integration.mjs`.
- **Something a person would notice**, such as a reply that is missing, sent twice or sent to the wrong chat: a scenario in `test/gateway-integration.mjs`. Give each scenario its own chat and sender, because they run at the same time. To show that nothing happened, send another message and wait for its reply. Don't use a fixed wait.

A bug fix should come with a test that fails without the fix.

## Open a pull request

Name it like `fix(linq): keep messages in order`. Say what changed, why and how.

GitHub then runs every test against two versions of OpenClaw: the oldest one the plugin supports and the one in `package-lock.json`. If this is your first contribution, a maintainer has to approve the run. When a Gateway test fails, the Gateway's log and state are attached to the run as `gateway-…`.

This repository is public. Don't put real phone numbers, messages, tokens or webhook secrets in code, tests, logs or issues. Use numbers like `+15555550101`.

## For maintainers

- The checks also run every night against the newest OpenClaw release. A failure there means OpenClaw changed, not the plugin.
- To support a different oldest version, change `peerDependencies.openclaw` and `openclaw.compat.pluginApi` in `package.json`. The checks read the first one.
- The tests can't prove real delivery. Before a release, install the output of `npm pack` in OpenClaw and check on a real phone: a text, a photo and a link in each direction, `/status`, a reply to one of the agent's messages, and a restart of the Gateway.
