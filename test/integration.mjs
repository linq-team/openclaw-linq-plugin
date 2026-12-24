// Runs only in a disposable environment. Uses the actual released host loader/SQLite queue.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
const root = fileURLToPath(new URL("../", import.meta.url));
const stage = process.argv[2];
if (!stage) {
  const home = await mkdtemp(path.join(tmpdir(), "linq-proof-"));
  for (const phase of ["package", "setup", "secrets", "admit", "recover", "policy"]) {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), phase],
      {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          OPENCLAW_STATE_DIR: path.join(home, "state"),
          LINQ_PROOF_HOME: home,
        },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    process.stdout.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    assert.equal(result.status, 0, phase + " failed");
  }
  console.log(
    "PASS real host loader, durable ACK/crash/replay, sender policies and provenance",
  );
} else {
  const dist = path.join(root, "node_modules/openclaw/dist");
  const loaderName = (await readdir(dist)).find(
    (name) => name.startsWith("loader-runtime-load-") && name.endsWith(".mjs"),
  );
  assert(loaderName, "pinned host loader must be present");
  const loader = Object.values(
    await import(pathToFileURL(path.join(dist, loaderName))),
  ).find(
    (value) =>
      typeof value === "function" && value.name === "loadOpenClawPlugins",
  );
  assert(loader);
  const home = process.env.LINQ_PROOF_HOME;
  const pluginRoot = process.env.LINQ_PACKAGE_ROOT ?? root;
  const fixture = path.join(home, "fixture");
  await mkdir(fixture, { recursive: true });
  await writeFile(
    path.join(fixture, "package.json"),
    JSON.stringify({
      name: "linq-host-fixture",
      type: "module",
      openclaw: { extensions: ["./index.js"] },
    }),
  );
  await writeFile(
    path.join(fixture, "openclaw.plugin.json"),
    await readFile(path.join(root, "openclaw.plugin.json")),
  );
  await writeFile(
    path.join(fixture, "index.js"),
    "export default {id:'linq',register(api){globalThis[Symbol.for('linq.proof.runtime')]=api.runtime}};",
  );
  const cfg = {
    plugins: {
      allow: ["linq"],
      entries: { linq: { enabled: true } },
      load: {
        paths: [["package", "setup", "secrets"].includes(stage) ? pluginRoot : fixture],
      },
    },
    channels: {
      linq: {
        apiToken: "fixture-not-a-credential",
        fromPhone: "+15555550101",
        dmPolicy: "allowlist",
        allowFrom: ["+15555550102"],
        inboundEnabled: false,
      },
    },
  };
  if (stage === "setup") cfg.channels = {};
  if (stage === "secrets") {
    await readFile(path.join(pluginRoot, "dist/secret-contract-api.js"));
    cfg.channels.linq.apiToken = { source: "env", provider: "default", id: "LINQ_PROOF_TOKEN" };
    cfg.channels.linq.webhookSecret = { source: "env", provider: "default", id: "LINQ_PROOF_WEBHOOK" };
    cfg.channels.linq.inboundEnabled = true;
    // The pinned host's private harness boundary; plugin code uses only public SDKs.
    let prepare;
    for (const name of await readdir(dist)) {
      if (!name.endsWith(".mjs")) continue;
      const source = await readFile(path.join(dist, name), "utf8");
      if (!source.includes("async function prepareSecretsRuntimeSnapshot(")) continue;
      prepare = Object.values(await import(pathToFileURL(path.join(dist, name)))).find(
        (value) => typeof value === "function" && value.name === "prepareSecretsRuntimeSnapshot",
      );
      if (prepare) break;
    }
    assert(prepare, "pinned host secrets runtime must be present");
    const snapshot = await prepare({ config: cfg, env: { ...process.env, LINQ_PROOF_TOKEN: "fixture-token", LINQ_PROOF_WEBHOOK: "fixture-webhook" }, includeAuthStoreRefs: false });
    assert.equal(snapshot.config.channels.linq.apiToken, "fixture-token");
    assert.equal(snapshot.config.channels.linq.webhookSecret, "fixture-webhook");
    assert.equal(cfg.channels.linq.apiToken.source, "env", "source config retains SecretRef");
    console.log("PASS packed pre-runtime SecretRef discovery and materialization");
    process.exit(0);
  }
  const registry = loader({
    config: cfg,
    ...(stage === "setup"
      ? {
          channelPluginLoadIntent: "setup",
          includeSetupOnlyChannelPlugins: true,
          forceSetupOnlyChannelPlugins: true,
        }
      : {}),
    onlyPluginIds: ["linq"],
    cache: false,
  });
  assert.equal(
    registry.plugins.find((p) => p.id === "linq")?.status,
    "loaded",
    JSON.stringify(registry.diagnostics),
  );
  if (stage === "setup") {
    assert.equal(registry.channelSetups[0].plugin.id, "linq");
    assert.equal(registry.channels.length, 0);
    console.log("PASS cold setup without credentials or runtime registration");
  } else if (stage === "package") {
    assert.equal(registry.channels[0].plugin.id, "linq");
    assert.equal(registry.channels[0].plugin.capabilities.reactions, false);
    assert.equal(
      JSON.stringify(registry.channels[0].plugin.capabilities.chatTypes),
      '["direct","group"]',
    );
    console.log(
      "PASS built package loaded from neutral cwd: " +
        registry.plugins[0].source,
    );
  } else {
    const rt = globalThis[Symbol.for("linq.proof.runtime")];
    assert(rt);
    const { createLinqIngress, createLinqHttpHandler } = await import(
      pathToFileURL(path.join(root, "dist/src/linq/gateway.js"))
    );
    const event = {
      webhook_version: "2026-02-03",
      event_id: "durable-e1",
      event_type: "message.received",
      data: {
        chat: {
          id: "chat1",
          is_group: false,
          owner_handle: { handle: "+15555550101" },
        },
        sender_handle: { handle: "+15555550102" },
        id: "m1",
        parts: [{ type: "text", value: "fixture message" }],
        service: "SMS",
        direction: "inbound",
      },
    };
    if (stage === "admit" || stage === "recover") {
      const queue = rt.state.openChannelIngressQueue({ accountId: "default" });
      let deliveries = 0;
      const monitor = createLinqIngress({
        queue,
        deliver: async (received) => {
          assert.deepEqual(received, event);
          if (stage === "admit") await new Promise(() => {}); // Process killed after durable ACK, before completion.
          deliveries++;
        },
        onError: (error) => console.error(error),
      });
      monitor.ensureQueueAvailable();
      monitor.start();
      if (stage === "admit") {
        const key = Buffer.alloc(32, 4);
        const body = JSON.stringify(event);
        const timestamp = String(Math.floor(Date.now() / 1000));
        const handler = createLinqHttpHandler({
          path: "/linq",
          secret: "whsec_" + key.toString("base64"),
          admit: (value) => monitor.admit(value),
        });
        const server = createServer(handler);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const url = "http://127.0.0.1:" + server.address().port + "/linq";
        const signature = createHmac("sha256", key)
          .update("delivery1." + timestamp + "." + body)
          .digest("base64");
        for (let i = 0; i < 2; i++) {
          const response = await fetch(url, {
            method: "POST",
            body,
            headers: {
              "webhook-id": "delivery1",
              "webhook-timestamp": timestamp,
              "webhook-signature": "v1," + signature,
            },
          });
          assert.equal(response.status, 200);
          await response.text();
        }
        assert.equal(
          (await queue.listPending()).length +
            (await queue.listClaims()).length,
          1,
          "ACK must refer to one durable event",
        );
        console.log(
          "PASS signed HTTP ACK only after durable append; duplicate coalesced",
        );
        process.exit(0); // Deliberate crash: no queue/monitor cleanup.
      } else {
        for (let i = 0; i < 100 && deliveries === 0; i++)
          await new Promise((resolve) => setTimeout(resolve, 100));
        await monitor.waitForIdle();
        assert.equal(deliveries, 1, "pending event survived process exit");
        const replay = await monitor.admit(event);
        assert.equal(replay.queueResult.duplicate, true);
        await monitor.waitForIdle();
        assert.equal(deliveries, 1, "completed replay did not dispatch");
        await monitor.stop();
        assert.equal(
          (await queue.listPending()).length +
            (await queue.listClaims()).length,
          0,
        );
        console.log(
          "PASS SQLite restart recovery and completed replay suppression",
        );
        // Ids sort backwards and the clock stands still, so only arrival order can be right.
        const order = [];
        let release;
        const held = new Promise((resolve) => (release = resolve));
        const burst = createLinqIngress({
          queue: rt.state.openChannelIngressQueue({ accountId: "order" }),
          deliver: async ({ event_id }) => {
            if (event_id === "first") await held;
            order.push(event_id);
          },
          onError: (error) => console.error(error),
        });
        const realNow = Date.now;
        const frozen = realNow();
        burst.start();
        await burst.admit({ ...event, event_id: "first" });
        Date.now = () => frozen;
        const ids = ["z", "y", "x", "w"];
        await Promise.all(
          ids.map((event_id) => burst.admit({ ...event, event_id })),
        );
        Date.now = realNow;
        release();
        for (let i = 0; i < 100 && order.length <= ids.length; i++)
          await new Promise((resolve) => setTimeout(resolve, 100));
        await burst.stop();
        assert.deepEqual(order, ["first", ...ids]);
        console.log("PASS arrival order within one millisecond");
      }
    } else {
      const { authorizeLinqSender } = await import(
        pathToFileURL(path.join(root, "dist/src/linq/ingress.js"))
      );
      const { resolveLinqAccount } = await import(
        pathToFileURL(path.join(root, "dist/src/linq/accounts.js"))
      );
      for (const [policy, sender, allowed] of [
        ["allowlist", "+15555550102", true],
        ["allowlist", "+15555550999", false],
        ["disabled", "+15555550102", false],
        ["open", "+15555550999", true],
        ["pairing", "+15555550999", false],
      ]) {
        const config = {
          ...cfg,
          channels: { linq: { ...cfg.channels.linq, dmPolicy: policy } },
        };
        const binding = {
          agentId: "main",
          sessionKey: "agent:main:linq:direct:" + sender,
          messageId: "policy-" + policy,
          inboundEventKind: "user_request",
        };
        const result = await authorizeLinqSender({
          cfg: config,
          account: resolveLinqAccount({ cfg: config }),
          channelRuntime: rt.channel,
          sender,
          text: "hi",
          contextBinding: binding,
        });
        assert.equal(result.senderAccess.allowed, allowed, policy);
        if (allowed) {
          const ctx = rt.channel.inbound.buildContext({
            channelIngress: result,
            channel: "linq",
            accountId: "default",
            messageId: binding.messageId,
            from: "linq:" + sender,
            sender: { id: sender },
            conversation: { kind: "direct", id: sender },
            route: {
              agentId: "main",
              accountId: "default",
              routeSessionKey: binding.sessionKey,
              dispatchSessionKey: binding.sessionKey,
            },
            reply: { to: "linq:chat:c1" },
            message: { rawBody: "hi", commandBody: "hi" },
          });
          assert.equal(ctx.SessionKey, binding.sessionKey);
        }
      }
      const member = "+15555550102";
      const stranger = "+15555550999";
      for (const [name, settings, sender, authorized, approved = []] of [
        ["allowlist, listed", { dmPolicy: "allowlist" }, member, true],
        ["allowlist, stranger", { dmPolicy: "allowlist" }, stranger, false],
        ["pairing, approved", { dmPolicy: "pairing" }, stranger, true, [stranger]],
        ["pairing, stranger", { dmPolicy: "pairing" }, stranger, false],
        ["open, listed", { dmPolicy: "open" }, member, true],
        ["open, stranger", { dmPolicy: "open" }, stranger, false],
        ["open, no list", { dmPolicy: "open", allowFrom: undefined }, stranger, false],
        ["open, wildcard", { dmPolicy: "open", allowFrom: ["*"] }, stranger, false],
        ["allowlist, wildcard", { dmPolicy: "allowlist", allowFrom: ["*"] }, stranger, false],
        ["allowlist, wildcard and listed", { dmPolicy: "allowlist", allowFrom: ["*", member] }, member, true],
      ]) {
        const config = {
          ...cfg,
          channels: { linq: { ...cfg.channels.linq, ...settings } },
        };
        const result = await authorizeLinqSender({
          cfg: config,
          account: resolveLinqAccount({ cfg: config }),
          channelRuntime: {
            ...rt.channel,
            pairing: {
              ...rt.channel.pairing,
              readAllowFromStore: async () => approved,
            },
          },
          sender,
          text: "/status",
        });
        assert.equal(result.commandAccess.authorized, authorized, name);
      }
      const { linqOnboardingAdapter } = await import(
        pathToFileURL(path.join(root, "dist/src/onboarding.js"))
      );
      for (const accountId of ["default", "sales"]) {
        let config = {
          ...cfg,
          channels: {
            linq: {
              ...cfg.channels.linq,
              accounts: {
                Sales: { fromPhone: "+15555550103", dmPolicy: "pairing" },
              },
            },
          },
        };
        for (const [policy, allowed] of [
          ["open", true],
          ["pairing", false],
          ["open", true],
          ["allowlist", false],
        ]) {
          config = linqOnboardingAdapter.dmPolicy.setPolicy(
            config,
            policy,
            accountId,
          );
          for (const id of ["default", "sales"]) {
            const { senderAccess } = await authorizeLinqSender({
              cfg: config,
              account: resolveLinqAccount({ cfg: config, accountId: id }),
              channelRuntime: rt.channel,
              sender: stranger,
              text: "hi",
            });
            const expected = id === accountId && allowed;
            assert.equal(
              senderAccess.allowed,
              expected,
              `${id} after setting ${accountId} to ${policy}`,
            );
          }
        }
      }
      console.log("PASS setup closes an open account again, one at a time");
      console.log(
        "PASS actual host command decisions: named senders only, also on open accounts",
      );
      const mentioned = { canDetectMention: true, wasMentioned: true };
      const unmentioned = { canDetectMention: true, wasMentioned: false };
      for (const [name, settings, sender, mentionFacts, text, admission] of [
        ["mention", {}, member, mentioned, "hi", "dispatch"],
        ["no mention", {}, member, unmentioned, "hi", "skip"],
        ["stranger", {}, stranger, mentioned, "hi", "drop"],
        ["stranger, no mention", {}, stranger, unmentioned, "hi", "drop"],
        ["stranger, open DMs", { dmPolicy: "open" }, stranger, mentioned, "hi", "drop"],
        ["stranger, open groups", { groupPolicy: "open" }, stranger, mentioned, "hi", "dispatch"],
        ["stranger command, open groups", { groupPolicy: "open" }, stranger, mentioned, "/reset", "drop"],
        ["member command, no mention", {}, member, unmentioned, "/status", "dispatch"],
        ["wildcard group list", { groupAllowFrom: ["*"] }, stranger, mentioned, "hi", "dispatch"],
        ["wildcard group list, command", { groupAllowFrom: ["*"] }, stranger, mentioned, "/reset", "drop"],
        ["wildcard DM list", { allowFrom: ["*"] }, stranger, mentioned, "hi", "drop"],
        ["wildcard DM list, command", { allowFrom: ["*"] }, stranger, mentioned, "/reset", "drop"],
        ["named sender next to a wildcard DM list", { allowFrom: ["*", member] }, member, mentioned, "hi", "dispatch"],
        ["wildcard list, named command", { groupAllowFrom: ["*", member], allowFrom: [] }, member, mentioned, "/reset", "dispatch"],
        ["wildcard list, groups disabled", { groupPolicy: "disabled", groupAllowFrom: ["*"] }, member, mentioned, "hi", "drop"],
        ["own list", { groupAllowFrom: [stranger] }, stranger, mentioned, "hi", "dispatch"],
        ["own list excludes DM sender", { groupAllowFrom: [stranger] }, member, mentioned, "hi", "drop"],
        ["email", { groupAllowFrom: ["Dana@Example.com"] }, "dana@example.com", mentioned, "hi", "dispatch"],
        ["reply to bot", {}, member, { ...unmentioned, implicitMentionKinds: ["reply_to_bot"] }, "hi", "dispatch"],
        ["empty list", { allowFrom: [] }, member, mentioned, "hi", "drop"],
      ]) {
        const config = {
          ...cfg,
          channels: { linq: { ...cfg.channels.linq, ...settings } },
        };
        const account = resolveLinqAccount({ cfg: config });
        const result = await authorizeLinqSender({
          cfg: config,
          account,
          // The stranger is approved for direct messages, which must not carry into groups.
          channelRuntime: {
            ...rt.channel,
            pairing: {
              ...rt.channel.pairing,
              readAllowFromStore: async () => [stranger],
            },
          },
          sender,
          text,
          group: {
            chatId: "g1",
            policy: account.config.groupPolicy ?? "allowlist",
            requireMention: true,
            mentionFacts,
          },
        });
        assert.equal(result.ingress.admission, admission, "group: " + name);
        assert.equal(
          result.activationAccess.shouldSkip,
          admission === "skip",
          "only an allowed sender is kept as context: " + name,
        );
      }
      console.log("PASS actual host group sender, mention and command decisions");
      console.log(
        "PASS actual host pairing/allowlist/open/disabled decisions and bound context",
      );
    }
  }
}
