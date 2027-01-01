// Synthetic end-to-end fixture: real Gateway, agent/model pipeline and channel delivery.
// No Linq account, public tunnel or handset is involved.
//
// Every message carries a unique marker, and the fixture model answers "Reply to <marker>".
// That ties each reply to the message that caused it, so no check depends on a fixed wait:
// "nothing happened" is proven by sending an allowed message afterwards in the same chat,
// which the Gateway handles strictly after the earlier one.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const openclaw = path.join(root, "node_modules/openclaw/openclaw.mjs");
const home = await mkdtemp(path.join(tmpdir(), "linq-gateway-proof-"));
const listen = (server) =>
  new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let output = "";
async function waitFor(what, check, seconds = Number(process.env.WAIT ?? 60)) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${what}\n${output.slice(-6000)}`);
    await sleep(50);
  }
}

/**
 * Lays the plugin out as `openclaw plugins install` does. A source checkout behaves differently:
 * OpenClaw refuses parts of a plugin folder that has its own full node_modules.
 */
async function installPackedPlugin() {
  const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const packed = run("npm", [
    "pack",
    "--ignore-scripts",
    "--silent",
    "--pack-destination",
    home,
  ]).trim();
  run("tar", ["xzf", path.join(home, packed), "-C", home]);
  const target = path.join(home, "package");
  const modules = path.join(target, "node_modules");
  const { dependencies } = JSON.parse(
    await readFile(path.join(target, "package.json"), "utf8"),
  );
  for (const name of Object.keys(dependencies))
    await cp(path.join(root, "node_modules", name), path.join(modules, name), {
      recursive: true,
      dereference: true,
    });
  await symlink(path.dirname(openclaw), path.join(modules, "openclaw"));
  return target;
}
const packageRoot =
  process.env.LINQ_PACKAGE_ROOT ?? (await installPackedPlugin());

// ---- Linq and model fixture
// One allowed sender per scenario: a person has one conversation with the agent, whatever the chat.
const members = Object.fromEntries(
  [
    "basic",
    "media",
    "outage",
    "flaky",
    "burst",
    "commands",
    "apart",
    "crash",
    "inherits",
    "group",
    "groupReply",
    "groupTools",
    "groupOwner",
    "groupOpen",
    "reactions",
    "groupReactions",
  ].map((name, index) => [name, "+155555502" + String(index).padStart(2, "0")]),
);
const stranger = "+15555550999";
/** Requests the model received, as text, with the marker each one answers. */
const modelRequests = [];
let modelImages = 0;
/** Every send attempt, and the messages Linq accepted (one per idempotency key, like Linq). */
const attempts = [];
const accepted = [];
/**
 * chat id -> how the next attempts fail: "503" refuses, "drop" accepts and loses the answer,
 * "hang" accepts and never answers.
 */
const failures = new Map();
/** Message id -> the messages of its thread, oldest first. */
const threads = new Map();
const joinThread = (message, repliedTo) => {
  const thread = threads.get(repliedTo) ?? [];
  thread.push(message);
  threads.set(message.id, thread);
};
/** Messages whose thread the plugin asked Linq for, and what Linq answers each time. */
const lookups = [];
const lookupAnswers = {
  "sent-before-restart": ["hang", 500, "ours"],
  "from-someone-else": ["theirs"],
  deleted: [404],
};
/** What Linq knows about each chat and message, and the reactions it accepted. */
const chats = new Map();
const messages = new Map();
const reactions = [];
/** The webhook subscription of the default account, as an older version of the plugin made it. */
const subscription = {
  id: "older",
  is_active: true,
  subscribed_events: ["message.received"],
  target_url: "https://messages.example.com/linq-default",
  phone_numbers: ["+15555550101"],
};
const ranFile = (mark) => path.join(home, "ran-" + mark);
const textOf = (content) =>
  typeof content === "string"
    ? content
    : (content ?? []).map((part) => part.text ?? "").join("\n");
const fixture = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
  const json = (value, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const send = /^\/api\/partner\/v3\/chats\/([^/]+)\/messages$/.exec(req.url);
  const lookup = /^\/api\/partner\/v3\/messages\/([^/]+)\/thread$/.exec(
    req.url,
  );
  const reaction = /^\/api\/partner\/v3\/messages\/([^/]+)\/reactions$/.exec(
    req.url,
  );
  const [, kind, id] =
    /^\/api\/partner\/v3\/(chats|messages)\/([^/]+)$/.exec(req.url) ?? [];
  const found =
    req.method === "GET" &&
    { chats, messages }[kind]?.get(decodeURIComponent(id));
  if (req.url === "/v1/chat/completions") {
    const prompt = body.messages ?? [];
    // OpenClaw adds context around the message that can quote older ones, so take the newest marker.
    const marker = prompt
      .filter((m) => m.role === "user")
      .flatMap((m) => textOf(m.content).match(/MARK-[a-z0-9-]+/g) ?? [])
      .sort((a, b) => a.split("-").at(-1) - b.split("-").at(-1))
      .at(-1);
    modelRequests.push({
      marker,
      text: prompt.map((m) => textOf(m.content)).join("\n"),
      sinceLastAnswer: prompt
        .slice(prompt.findLastIndex((m) => m.role === "assistant") + 1)
        .map((m) => textOf(m.content))
        .join("\n"),
    });
    modelImages += prompt
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((part) => part.image_url?.url?.startsWith("data:image/")).length;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    // A message named "exec" makes the model run a command that leaves a file behind, and one
    // named "react" makes it react to that message.
    const tool = {
      exec: ["exec", { command: `touch "${ranFile(marker)}"` }],
      react: [
        // How OpenClaw offers tools that an agent rarely needs.
        "tool_call",
        { id: "message", args: { action: "react", emoji: "🎉" } },
      ],
    }[marker?.split("-")[1]];
    const runs =
      tool &&
      modelRequests.filter((entry) => entry.marker === marker).length === 1;
    const call = {
      index: 0,
      id: "call-" + modelRequests.length,
      type: "function",
      function: {
        name: tool?.[0],
        arguments: JSON.stringify(tool?.[1]),
      },
    };
    for (const [delta, finish_reason] of runs
      ? [
          [{ role: "assistant", tool_calls: [call] }, null],
          [{}, "tool_calls"],
        ]
      : [
          [{ role: "assistant", content: "Reply to " + marker }, null],
          [{}, "stop"],
        ])
      res.write(
        "data: " +
          JSON.stringify({
            id: "fixture-completion",
            object: "chat.completion.chunk",
            created: 1,
            model: "fixture",
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n",
      );
    res.end("data: [DONE]\n\n");
  } else if (req.url === "/api/partner/v3/phone_numbers") {
    json({ phone_numbers: [{ phone_number: "+15555550101" }] });
  } else if (send) {
    const chat = decodeURIComponent(send[1]);
    const { parts, idempotency_key: key, reply_to } = body.message;
    const text = parts.map((part) => part.value ?? "").join("\n");
    attempts.push({ chat, key, text });
    const failure = failures.get(chat)?.shift();
    if (failure === "503") return json({ error: {} }, 503);
    let message = accepted.find(
      (entry) => entry.chat === chat && entry.key === key,
    );
    if (!message) {
      message = { chat, key, text, id: "reply-" + accepted.length };
      accepted.push(message);
      messages.set(message.id, { chat_id: chat, is_from_me: true, parts });
      joinThread({ id: message.id, is_from_me: true }, reply_to?.message_id);
    }
    if (failure === "drop") return req.socket.destroy();
    if (failure === "hang") return;
    json({ message: { id: message.id }, chat_id: chat });
  } else if (lookup) {
    const id = decodeURIComponent(lookup[1]);
    lookups.push(id);
    const answer = lookupAnswers[id]?.shift();
    if (answer === "hang") return;
    if (typeof answer === "number") return json({ error: {} }, answer);
    const thread = threads.get(id) ?? [{ id, is_from_me: answer === "ours" }];
    json({ messages: thread.toReversed(), next_cursor: null });
  } else if (req.url === "/api/partner/v3/webhook-subscriptions") {
    json({ subscriptions: [subscription] });
  } else if (
    req.method === "PUT" &&
    req.url === "/api/partner/v3/webhook-subscriptions/older"
  ) {
    json(Object.assign(subscription, body));
  } else if (found) {
    json(found);
  } else if (reaction) {
    reactions.push({ message: decodeURIComponent(reaction[1]), ...body });
    json({ status: "accepted" }, 202);
  } else {
    // Read receipts and typing are optional; the plugin must work without them.
    res.writeHead(404).end();
  }
});
await listen(fixture);
const base = "http://127.0.0.1:" + fixture.address().port;

// ---- Gateway
const preload = path.join(home, "provider-fixture.mjs");
await writeFile(
  preload,
  `const original = globalThis.fetch;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url === 'https://example.com/photo.png') return new Response(png, { headers: { 'content-type': 'image/png' } });
  if (url === 'https://example.com/down.png') return new Response('', { status: 503 });
  if (url === 'https://example.com/gone.png') return new Response('', { status: 404 });
  return original(url.startsWith('https://api.linqapp.com/') ? ${JSON.stringify(base)} + new URL(url).pathname : input, init);
};
globalThis.fetch.mock = {};`,
);
const accounts = {
  // The top-level number, which must keep working next to the named accounts.
  default: {
    fromPhone: "+15555550101",
    dmPolicy: "allowlist",
    webhookUrl: "https://messages.example.com/linq-default",
  },
  // Capital letters: OpenClaw itself calls this account "open".
  Open: { fromPhone: "+15555550103", dmPolicy: "open" },
  pair: { fromPhone: "+15555550104", dmPolicy: "pairing", allowFrom: [] },
  // No policy of its own, so the top-level allowlist applies.
  inherits: { fromPhone: "+15555550106" },
};
for (const [id, account] of Object.entries(accounts)) {
  account.webhookPath = "/linq-" + id.toLowerCase();
  account.webhookSecret = "whsec_" + randomBytes(32).toString("base64");
  account.allowFrom ??= Object.values(members);
}
const { default: topLevel, ...named } = accounts;
await mkdir(path.join(home, "workspace"));
const configPath = path.join(home, "openclaw.json");
const env = {
  ...process.env,
  OPENCLAW_STATE_DIR: path.join(home, "state"),
  OPENCLAW_CONFIG_PATH: configPath,
};
delete env.LINQ_API_TOKEN;
const configFor = (port) => ({
  gateway: {
    mode: "local",
    bind: "loopback",
    port,
    auth: { mode: "token", token: randomBytes(24).toString("hex") },
    controlUi: { enabled: false },
  },
  logging: {
    level: "warn",
    consoleLevel: "warn",
    file: path.join(home, "gateway.log"),
  },
  session: { dmScope: "per-account-channel-peer" },
  // Once owners are listed, OpenClaw runs commands for owners only.
  commands: {
    ownerAllowFrom: [members.groupOwner, members.group, members.commands].map(
      (phone) => "linq:" + phone,
    ),
  },
  messages: { groupChat: { mentionPatterns: ["\\bclaw\\b"] } },
  plugins: {
    allow: ["linq"],
    load: { paths: [packageRoot] },
    entries: { linq: { enabled: true } },
  },
  channels: {
    linq: {
      apiToken: "fixture-not-a-credential",
      ...topLevel,
      groups: {
        "*": {
          tools: { deny: ["exec"] },
          toolsBySender: {
            ["id:" + members.groupTools]: { deny: ["write"] },
          },
        },
      },
      accounts: named,
    },
  },
  agents: {
    defaults: {
      workspace: path.join(home, "workspace"),
      skipBootstrap: true,
      model: { primary: "linq-fixture/fixture" },
      heartbeat: { every: "0m" },
    },
  },
  models: {
    providers: {
      "linq-fixture": {
        baseUrl: base + "/v1",
        apiKey: "fixture",
        api: "openai-completions",
        models: [
          {
            id: "fixture",
            name: "Deterministic channel fixture",
            input: ["text", "image"],
            reasoning: false,
            contextWindow: 32000,
            maxTokens: 1024,
          },
        ],
      },
    },
  },
});
let gateway;
let origin;
async function stopGateway(signal = "SIGTERM") {
  if (!gateway || gateway.exitCode !== null || gateway.signalCode) return;
  const exited = new Promise((resolve) => gateway.once("exit", resolve));
  gateway.kill(signal);
  const timer = setTimeout(() => gateway.kill("SIGKILL"), 5000);
  await exited;
  clearTimeout(timer);
}
/**
 * Starts on a free port. Another process can take that port first, so try again if so.
 * A restart keeps its config and port, as a real one does.
 */
async function startGateway({ restart = false } = {}) {
  for (let attempt = 1; ; attempt++) {
    if (!restart) {
      const reservation = createServer();
      await listen(reservation);
      const { port } = reservation.address();
      await new Promise((resolve) => reservation.close(resolve));
      await writeFile(configPath, JSON.stringify(configFor(port)));
      origin = "http://127.0.0.1:" + port;
    }
    const started = output.length;
    gateway = spawn(
      process.execPath,
      ["--import", preload, openclaw, "gateway", "run"],
      { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    for (const stream of [gateway.stdout, gateway.stderr])
      stream.on("data", (data) => (output += data));
    const deadline = Date.now() + 90_000;
    while (
      gateway.exitCode === null &&
      Date.now() < deadline &&
      !output.includes("blocked plugin candidate")
    ) {
      const ready = await Promise.all(
        Object.values(accounts).map(({ webhookPath }) =>
          fetch(origin + webhookPath).then(
            async (response) => {
              await response.arrayBuffer();
              return response.status === 405;
            },
            () => false,
          ),
        ),
      );
      if (ready.every(Boolean)) return;
      await sleep(100);
    }
    const portTaken = /EADDRINUSE|already in use/i.test(output.slice(started));
    await stopGateway();
    if (!portTaken || attempt === 3)
      throw new Error("Gateway did not start\n" + output.slice(-6000));
  }
}

// ---- Messages
let nextEvent = 0;
const marker = (name) => `MARK-${name}-${++nextEvent}`;
async function post(
  chat,
  text,
  {
    account = "default",
    from = members[chat],
    signed = true,
    id = "event-" + ++nextEvent,
    parts = [],
    group = false,
    mention = false,
    replyTo,
  } = {},
) {
  const { fromPhone } = accounts[account];
  // iMessage points a reply at the first message of its thread.
  const threadStart = threads.get(replyTo)?.[0].id ?? replyTo;
  joinThread({ id, is_from_me: false }, replyTo);
  chats.set(chat, {
    is_group: group,
    handles: [
      { handle: fromPhone, is_me: true },
      { handle: from, is_me: false },
    ],
  });
  messages.set(id, { chat_id: chat, is_from_me: false, parts: [] });
  await deliver(account, id, signed, "message.received", {
    id,
    chat: { id: chat, is_group: group, owner_handle: { handle: fromPhone } },
    sender_handle: { handle: from },
    parts: [
      ...(text
        ? [
            {
              type: "text",
              value: (mention ? "Dana " : "") + text,
              mentions: mention
                ? [{ handle: fromPhone, is_me: true, range: [0, 4] }]
                : null,
            },
          ]
        : []),
      ...parts,
    ],
    ...(threadStart ? { reply_to: { message_id: threadStart } } : {}),
    direction: "inbound",
    service: group ? "iMessage" : "SMS",
  });
}
async function deliver(account, id, signed, event_type, data) {
  const { webhookPath, webhookSecret } = accounts[account];
  const body = JSON.stringify({
    webhook_version: "2026-02-03",
    event_id: id,
    event_type,
    data,
  });
  let status;
  // Like Linq, deliver again when the Gateway asks for it, for example while an account restarts.
  for (let attempt = 0; attempt < 40; attempt++) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac(
      "sha256",
      Buffer.from(webhookSecret.slice("whsec_".length), "base64"),
    )
      .update(id + "." + timestamp + "." + body)
      .digest("base64");
    status = await fetch(origin + webhookPath, {
      method: "POST",
      body,
      headers: signed
        ? {
            "webhook-id": id,
            "webhook-timestamp": timestamp,
            "webhook-signature": "v1," + signature,
          }
        : {},
    }).then(
      async (response) => {
        await response.text();
        return response.status;
      },
      () => 503,
    );
    if (status !== 503 && status !== 404) break;
    await sleep(500);
  }
  assert.equal(status, signed ? 200 : 401);
}
/** Someone puts a reaction on a message, or takes it off again. */
const reactTo = (message, chat, from, custom_emoji, event = "added") =>
  deliver("default", "event-" + ++nextEvent, true, "reaction." + event, {
    chat_id: chat,
    message_id: message,
    reaction_type: "custom",
    custom_emoji,
    is_from_me: false,
    from_handle: { handle: from },
  });
const sentTo = (chat) =>
  accepted.filter((entry) => entry.chat === chat).map((entry) => entry.text);
const replyTo = (chat, mark) =>
  waitFor(`the reply to ${mark}`, () =>
    accepted.find((entry) => entry.chat === chat && entry.text.includes(mark)),
  );
/** Sends an ordinary message and returns the model request that answered it. */
async function ask(chat, name, options) {
  const mark = marker(name);
  await post(chat, mark, options);
  await replyTo(chat, mark);
  return modelRequests.find((request) => request.marker === mark);
}
const reachedModel = (mark) =>
  modelRequests.some((request) => request.text.includes(mark));
const isStatus = (text) => /fixture/i.test(text) && !/Reply to/.test(text);

const scenarios = {
  async "signed delivery, replay and sender denial"() {
    const unsigned = marker("unsigned");
    await post("basic", unsigned, { signed: false });
    const first = marker("first");
    await post("basic", first, { id: "same-event" });
    await replyTo("basic", first);
    await post("basic", first, { id: "same-event" });
    const denied = marker("denied");
    await post("basic", denied, { from: stranger });
    await ask("basic", "after");
    assert.equal(sentTo("basic").length, 2, "only two messages get a reply");
    assert(!reachedModel(unsigned) && !reachedModel(denied));
  },
  async "a named account inherits the top-level policy"() {
    const inherits = { account: "inherits" };
    const denied = marker("denied");
    await post("inherits", denied, { ...inherits, from: stranger });
    await ask("inherits", "listed", { ...inherits, from: members.inherits });
    assert.equal(sentTo("inherits").length, 1, "a stranger gets no answer");
    assert(!reachedModel(denied));
  },
  async "photos and links reach the model"() {
    await ask("media", "photo", {
      parts: [
        {
          type: "media",
          url: "https://example.com/photo.png",
          mime_type: "image/png",
        },
      ],
    });
    assert(modelImages > 0, "the model receives usable image bytes");
    const mark = marker("link");
    await post("media", "", {
      parts: [{ type: "link", value: "https://example.com/" + mark }],
    });
    await replyTo("media", mark);
  },
  async "an unavailable attachment does not hold up the chat"() {
    const media = (name) => ({
      parts: [
        {
          type: "media",
          url: `https://example.com/${name}.png`,
          mime_type: "image/png",
        },
      ],
    });
    const down = marker("down");
    await post("outage", down, media("down"));
    const next = marker("next");
    await post("outage", next);
    // The agent may answer both at once, since the second one is already waiting.
    const { text } = await waitFor(
      "the message after the attachment outage",
      () => modelRequests.find((request) => request.marker === next),
      150,
    );
    await replyTo("outage", next);
    const positions = [down, "[attachment could not be downloaded]", next].map(
      (part) => text.indexOf(part),
    );
    assert(positions.every((position) => position >= 0));
    assert.deepEqual(
      positions,
      positions.toSorted((a, b) => a - b),
    );
    await ask("outage", "gone", media("gone"));
  },
  async "a failed send recovers without a duplicate"() {
    failures.set("flaky", ["503", "503"]);
    await ask("flaky", "refused");
    // Linq accepted this one, but the answer was lost on the way back.
    failures.set("flaky", ["drop"]);
    await ask("flaky", "lost");
    const keys = await waitFor("every attempt", () => {
      const seen = attempts.filter((attempt) => attempt.chat === "flaky");
      return seen.length === 5 && seen.map((attempt) => attempt.key);
    });
    assert.equal(new Set(keys).size, 2, "every retry repeats the same key");
    assert.equal(sentTo("flaky").length, 2, "each reply arrives exactly once");
  },
  async "messages in one burst keep their order"() {
    const marks = [];
    await ask("burst", "start");
    // Ids sort backwards, which decides the order whenever timestamps are equal.
    for (const id of ["z", "y", "x", "w"]) {
      const mark = marker("burst-" + id);
      marks.push(mark);
      await post("burst", mark, { id: "burst-" + id });
    }
    await replyTo("burst", marks.at(-1));
    const text = modelRequests.findLast(
      (request) => request.marker === marks.at(-1),
    ).text;
    const positions = marks.map((mark) => text.indexOf(mark));
    assert(positions.every((position) => position >= 0));
    assert.deepEqual(
      positions,
      positions.toSorted((a, b) => a - b),
    );
  },
  async "on an open account only listed senders run commands"() {
    const open = { account: "Open" };
    await ask("open-stranger", "chat", { ...open, from: stranger });
    await post("open-stranger", "/status", { ...open, from: stranger });
    await ask("open-stranger", "after", { ...open, from: stranger });
    assert(
      !sentTo("open-stranger").some(isStatus),
      "a stranger's command gets no status",
    );
    const member = { ...open, from: members.commands };
    await post("open-member", "/status", member);
    await waitFor("the /status answer", () =>
      sentTo("open-member").some(isStatus),
    );
    await ask("open-member", "after", member);
    assert.equal(
      sentTo("open-member").length,
      2,
      "the model does not answer a command as well",
    );
  },
  async "people and accounts do not share a conversation"() {
    const secret = marker("secret");
    const from = members.apart;
    await post("apart-a", secret, { from });
    await replyTo("apart-a", secret);
    const open = { account: "Open" };
    for (const [chat, options] of [
      ["apart-b", { ...open, from: "+15555550998" }],
      ["apart-c", { ...open, from }],
    ])
      assert(
        !(await ask(chat, "other", options)).text.includes(secret),
        `${chat} must not see the other conversation`,
      );
    assert((await ask("apart-a", "same", { from })).text.includes(secret));
  },
  async "a group hears the agent only when it is addressed"() {
    const from = members.group;
    const say = { group: true, from };
    const ask1 = { ...say, mention: true };
    await post("group", "CONTEXT-lunch at one?", say);
    const refused = marker("refused");
    await post("group", refused, { ...ask1, from: stranger });
    // Another number of this plugin; answering it could go on forever.
    await post("group", refused, { ...ask1, from: accounts.pair.fromPhone });
    // A command runs without the agent, so the waiting message stays for the next question.
    await post("group", "/status", ask1);
    await waitFor("the /status answer", () => sentTo("group").some(isStatus));
    await post("group-2", "CONTEXT-elsewhere", say);
    const first = await ask("group", "first", ask1);
    assert(first.text.includes("CONTEXT-lunch"), "waiting messages are shown");
    assert(!first.text.includes("CONTEXT-elsewhere"), "groups stay separate");
    const second = await ask("group", "second", ask1);
    // Newer OpenClaw versions keep the first question, with its waiting messages, in the conversation.
    assert(
      !second.sinceLastAnswer.includes("CONTEXT-lunch"),
      "but only once",
    );
    await ask("group", "claw-by-name", say);
    assert.equal(sentTo("group").length, 4);
    assert(!reachedModel(refused));
    // The same person's direct conversation is a different one.
    const direct = await ask("group-direct", "direct", { from });
    assert(!direct.text.includes("MARK-first"));
  },
  async "a reply to the agent counts as a mention"() {
    const from = members.groupReply;
    const say = { group: true, from };
    const mark = marker("start");
    await post("replies", mark, { ...say, mention: true });
    const { id } = await replyTo("replies", mark);
    // The agent's answer is in the thread of the message it answered, so these point at that one.
    await ask("replies", "to-the-agent", { ...say, replyTo: id });
    await ask("replies", "to-the-agent-again", { ...say, replyTo: id });
    assert.equal(
      lookups.length,
      1,
      "a thread with the agent is looked up once",
    );
    for (const other of ["from-someone-else", "deleted"])
      await post("replies", "CONTEXT-" + other, { ...say, replyTo: other });
    // Linq does not answer at first; the message must wait, not be dropped.
    const late = await ask("replies", "late", {
      ...say,
      replyTo: "sent-before-restart",
    });
    assert(late.text.includes("CONTEXT-from-someone-else"));
    assert(late.text.includes("CONTEXT-deleted"));
    assert.equal(sentTo("replies").length, 4);
    assert.equal(
      lookups.filter((entry) => entry === "sent-before-restart").length,
      3,
    );
    await post("replies", "CONTEXT-stranger", {
      ...say,
      from: stranger,
      replyTo: "never-looked-up",
    });
    await ask("replies", "end", { ...say, mention: true });
    assert(!lookups.includes("never-looked-up"));
  },
  async "group tool settings apply, also per member"() {
    const say = { group: true, mention: true };
    // The tools offered to the model prove little: newer OpenClaw versions list a denied tool
    // and refuse it when it is used.
    const ran = async (chat, options) =>
      existsSync(ranFile((await ask(chat, "exec", options)).marker));
    assert(await ran("tools-direct", { from: members.groupTools }));
    assert(!(await ran("tools", { ...say, from: members.group })));
    assert(
      await ran("tools", { ...say, from: members.groupTools }),
      "a member's own setting replaces the one of the group",
    );
  },
  async "opening direct messages does not open groups"() {
    const open = { account: "Open", group: true, mention: true };
    const refused = marker("refused");
    await post("open-group", refused, { ...open, from: stranger });
    await ask("open-group", "listed", { ...open, from: members.groupOpen });
    // Linq can leave out whether a chat is a group. Then nobody is answered.
    const unknown = marker("unknown");
    await post("unknown-chat", unknown, {
      ...open,
      group: null,
      from: members.groupOpen,
    });
    await ask("unknown-chat", "known", { ...open, from: members.groupOpen });
    assert.equal(sentTo("open-group").length, 1);
    assert.equal(sentTo("unknown-chat").length, 1);
    assert(!reachedModel(refused) && !reachedModel(unknown));
  },
  async "the agent reacts, and hears about reactions to its own messages"() {
    const group = { group: true, mention: true, from: members.groupReactions };
    const theirs = "message-with-reaction";
    await ask("reactions", "react", { id: theirs });
    await ask("reactions-group", "react", { ...group, id: "in-group" });
    for (const message of [theirs, "in-group"])
      assert.deepEqual(
        reactions.filter((entry) => entry.message === message),
        [{ message, operation: "add", type: "custom", custom_emoji: "🎉" }],
      );
    const talk = async (chat, options, from) => {
      const { id } = await replyTo(
        chat,
        (await ask(chat, "talk", options)).marker,
      );
      const before = modelRequests.length;
      await reactTo(id, chat, from, "🦊");
      await reactTo(id, chat, from, "🦊", "removed");
      await reactTo(id, chat, from, "🦊");
      await reactTo(id, chat, stranger, "🐍");
      await reactTo(options.id, chat, from, "🐢"); // on their own message
      const { text } = await ask(chat, "after", { ...options, id: undefined });
      assert.deepEqual(
        [...text.matchAll(/reaction (added|removed): 🦊/gu)].map(
          ([, how]) => how,
        ),
        ["added", "removed", "added"],
      );
      assert.doesNotMatch(text, /🐍|🐢/u);
      const own = modelRequests
        .slice(before)
        .filter(({ text }) => text.includes("🦊"));
      assert.equal(own.length, 1, "a reaction alone does not wake the agent");
    };
    await talk("reactions", { id: "talk-direct" }, members.reactions);
    await talk("reactions-group", { ...group, id: "talk-group" }, group.from);
    assert.equal(sentTo("reactions").length, 3, "a reaction gets no answer");
    assert.equal(sentTo("reactions-group").length, 3);
  },
  async "a webhook made by an older version gets reactions at startup"() {
    const { subscribed_events, ...rest } = await waitFor(
      "the updated subscription",
      () => subscription.subscribed_events.length > 1 && subscription,
    );
    assert.deepEqual(subscribed_events, [
      "message.received",
      "reaction.added",
      "reaction.removed",
    ]);
    assert.deepEqual(rest, {
      id: "older",
      is_active: true,
      target_url: accounts.default.webhookUrl,
      phone_numbers: [accounts.default.fromPhone],
    });
  },
  async "an owner can make a group answer everything"() {
    const say = { group: true, from: members.groupOwner };
    await post("activation", "/activation always", { ...say, mention: true });
    await waitFor("the /activation answer", () => sentTo("activation").length);
    await ask("activation", "no-mention", say);
  },
  async "pairing survives a failed code and ends in access"() {
    const pair = { account: "pair", from: "+15555550105" };
    failures.set("pairing", Array(5).fill("503"));
    const early = marker("early");
    await post("pairing", early, pair);
    await waitFor(
      "the failed pairing code",
      () => !failures.get("pairing").length,
    );
    await post("pairing", marker("again"), pair);
    const challenge = await waitFor("the pairing code", () =>
      sentTo("pairing").find((text) => text.includes("Pairing code")),
    );
    assert(!reachedModel(early), "no access before approval");
    const code = /pairing approve\s+.*?\b([A-Z0-9]{8})\b/.exec(challenge)?.[1];
    assert(code, "unexpected challenge: " + challenge);
    const approval = spawnSync(
      process.execPath,
      [openclaw, "pairing", "approve", "linq", code, "--account", "pair"],
      { cwd: home, env, encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(approval.status, 0, approval.stdout + approval.stderr);
    await ask("pairing", "approved", pair);
  },
};

/** Runs after the others, because it kills the Gateway. */
async function crashDuringSend() {
  failures.set("crash", ["hang"]);
  const mark = marker("crash");
  await post("crash", mark);
  await replyTo("crash", mark);
  await stopGateway("SIGKILL");
  await startGateway({ restart: true });
  // OpenClaw waits a minute before it takes over a send that another process may still own.
  const tries = await waitFor(
    "the reply to be sent again",
    () => {
      const seen = attempts.filter((attempt) => attempt.chat === "crash");
      return seen.length > 1 && seen;
    },
    150,
  );
  assert.equal(tries[1].key, tries[0].key, "the replay repeats the same key");
  await ask("crash", "after");
  assert.equal(sentTo("crash").length, 2, "each reply arrives exactly once");
}

// Optional: run only the scenarios whose name contains this text.
const only = process.argv[2] ?? "";
for (const name of Object.keys(scenarios))
  if (!name.includes(only)) delete scenarios[name];

let passed = false;
try {
  await startGateway();
  const results = await Promise.allSettled(
    Object.entries(scenarios).map(async ([name, run]) => {
      const started = Date.now();
      await run();
      console.log(
        `PASS ${name} (${Math.round((Date.now() - started) / 1000)}s)`,
      );
    }),
  );
  const failed = Object.keys(scenarios).filter((name, index) => {
    if (results[index].status === "fulfilled") return false;
    console.error(`FAIL ${name}\n`, results[index].reason);
    return true;
  });
  assert.deepEqual(failed, []);
  // OpenClaw warns before it removes something that the plugin uses.
  const deprecated = /Plugin (SDK|linq): .* is deprecated.*/;
  assert(
    !deprecated.test(output),
    "the plugin uses something that OpenClaw will remove: " +
      output.match(deprecated)?.[0],
  );
  if ("a crash during a send".includes(only)) {
    await crashDuringSend();
    console.log("PASS a crash during a send");
  }
  passed = true;
  console.log("PASS real Gateway with a synthetic provider and model");
} finally {
  await stopGateway();
  fixture.closeAllConnections();
  await new Promise((resolve) => fixture.close(resolve));
  if (passed) await rm(home, { recursive: true, force: true });
  else
    console.error(
      "Kept for inspection: " + home,
      JSON.stringify({ attempts, models: modelRequests.map((r) => r.marker) }),
    );
}
