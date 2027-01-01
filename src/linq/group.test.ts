import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveLinqAccount } from "./accounts.js";
import {
  isLinqGroupAllowed,
  linqGroupHistory,
  resolveLinqGroupGate,
  stripOwnLinqMentions,
} from "./group.js";
import { dispatchLinqInboundEvent } from "./inbound.js";
import type { LinqMessageReceivedData, LinqTextPart } from "./types.js";

const base = {
  apiToken: "fixture",
  fromPhone: "+15555550101",
  allowFrom: ["+15555550102"],
};
const config = (linq: object = {}, rest: object = {}, defaults?: object) =>
  ({ ...rest, channels: { defaults, linq: { ...base, ...linq } } }) as never;
const mention = (is_me: boolean, start: number, end: number) => ({
  handle: is_me ? "+15555550101" : "+15555550199",
  is_me,
  range: [start, end] as [number, number],
});
const textPart = (
  value: string,
  mentions: LinqTextPart["mentions"] = null,
): LinqTextPart => ({ type: "text", value, mentions });
const groupMessage = (
  part: LinqTextPart,
  patch: Partial<LinqMessageReceivedData> = {},
  replyTo?: string,
): LinqMessageReceivedData => ({
  chat_id: "g1",
  is_group: true,
  from: "+15555550102",
  recipient_phone: "+15555550101",
  received_at: "2026-12-24T12:00:00Z",
  is_from_me: false,
  service: "iMessage",
  message: {
    id: "m1",
    parts: [part],
    ...(replyTo ? { reply_to: { message_id: replyTo } } : {}),
  },
  ...patch,
});
const fetcher = vi.fn();
beforeEach(() => {
  fetcher.mockReset().mockImplementation(async () => Response.json({}));
  vi.stubGlobal("fetch", fetcher);
  linqGroupHistory.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe("group allowlist", () => {
  const allowed = (linq: object, rest?: object) => {
    const cfg = config(linq, rest);
    return isLinqGroupAllowed({
      cfg,
      account: resolveLinqAccount({ cfg }),
      chatId: "g1",
    });
  };
  it("admits only listed groups once a list exists, and none when disabled", () => {
    expect(allowed({ groups: { g1: {} } })).toBe(true);
    expect(allowed({ groups: { "*": {} } })).toBe(true);
    expect(allowed({ groups: { other: {} } })).toBe(false);
    expect(allowed({ groupPolicy: "open", groups: { other: {} } })).toBe(false);
    expect(allowed({ groupPolicy: "disabled", groups: { g1: {} } })).toBe(false);
    expect(allowed({ groups: {} })).toBe(false);
  });
  it("lets one account replace the list, also with an empty one", () => {
    const allowedFor = (account: object) => {
      const cfg = config({ groups: { "*": {} }, accounts: { work: account } });
      return isLinqGroupAllowed({
        cfg,
        account: resolveLinqAccount({ cfg, accountId: "work" }),
        chatId: "g1",
      });
    };
    expect(allowedFor({})).toBe(true);
    expect(allowedFor({ groups: {} })).toBe(false);
  });
  it("does not inherit an open group list into an account with its own policy", () => {
    const cfg = config({
      groupPolicy: "open",
      groupAllowFrom: ["*"],
      accounts: { work: { groupPolicy: "allowlist" }, same: {} },
    });
    const list = (accountId: string) =>
      resolveLinqAccount({ cfg, accountId }).config.groupAllowFrom;
    expect(list("work")).toBeUndefined();
    expect(list("same")).toEqual(["*"]);
  });
});

describe("mention gate", () => {
  const gate = (
    message: LinqMessageReceivedData,
    linq: object = {},
    activation?: "mention" | "always",
  ) => {
    const cfg = config(linq, {
      messages: { groupChat: { mentionPatterns: ["\\bclaw\\b"] } },
    });
    return resolveLinqGroupGate({
      cfg,
      account: resolveLinqAccount({ cfg }),
      agentId: "main",
      message,
      text: (message.message.parts[0] as LinqTextPart).value,
      activation,
    });
  };
  it("defaults to an allowlist that requires a mention", async () => {
    expect(await gate(groupMessage(textPart("hi all")))).toMatchObject({
      policy: "allowlist",
      requireMention: true,
      mentionFacts: { wasMentioned: false, implicitMentionKinds: [] },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("counts a mention of this line, in any position, but not of someone else", async () => {
    const both = textPart("Kevin Dana hi", [
      mention(false, 0, 5),
      mention(true, 6, 10),
    ]);
    const other = textPart("Kevin hi", [mention(false, 0, 5)]);
    expect((await gate(groupMessage(both))).mentionFacts.wasMentioned).toBe(true);
    expect((await gate(groupMessage(other))).mentionFacts.wasMentioned).toBe(
      false,
    );
  });
  it("uses mention patterns for SMS senders, who cannot mark a mention", async () => {
    const sms = groupMessage(textPart("claw, what time?"), { service: "SMS" });
    expect((await gate(sms)).mentionFacts.wasMentioned).toBe(true);
  });
  it("lets a group turn mentions off, and /activation override that", async () => {
    const message = groupMessage(textPart("hi"));
    const off = { groups: { g1: { requireMention: false } } };
    expect((await gate(message, off)).requireMention).toBe(false);
    expect((await gate(message, off, "mention")).requireMention).toBe(true);
    expect((await gate(message, {}, "always")).requireMention).toBe(false);
  });
});

describe("own mention removal", () => {
  it("leaves the command and other people's mentions", () => {
    expect(
      stripOwnLinqMentions([
        textPart("Claw /status Kevin", [
          mention(true, 0, 4),
          mention(false, 13, 18),
        ]),
      ]),
    ).toBe("/status Kevin");
    expect(
      stripOwnLinqMentions([
        textPart("Claw hi Claw", [mention(true, 0, 4), mention(true, 8, 12)]),
      ]),
    ).toBe("hi");
  });
});

describe("group turns", () => {
  // OpenClaw renamed this callback. The plugin passes both names, and a host calls one of them.
  const runStartNames = ["onPreparedAgentRunStart", "onAgentRunStart"] as const;
  type RunStartName = (typeof runStartNames)[number];
  type Dispatched = { replyOptions?: { [Name in RunStartName]?: () => void } };
  const agentRuns = async (
    turn: Dispatched,
    name: RunStartName = "onPreparedAgentRunStart",
  ) => turn.replyOptions?.[name]?.();
  const run = async (
    message: LinqMessageReceivedData,
    admission: "dispatch" | "skip" | "drop",
    dispatch: (turn: Dispatched) => Promise<void> = agentRuns,
    options: { linq?: object; defaults?: object; previousAttempts?: number } = {},
  ) => {
    const cfg = config(options.linq, {}, options.defaults);
    const info = vi.fn();
    const rt = {
      text: { hasControlCommand: vi.fn(() => false) },
      pairing: { readAllowFromStore: vi.fn(async () => []) },
      routing: {
        resolveAgentRoute: vi.fn(() => ({ agentId: "main", sessionKey: "s" })),
      },
      inbound: {
        ingress: {
          resolveStable: vi.fn(async (input: Record<string, any>) => {
            const replied =
              input.mentionFacts?.implicitMentionKinds?.includes("reply_to_bot");
            const result = replied ? "dispatch" : admission;
            return {
              senderAccess: { allowed: result !== "drop" },
              ingress: { admission: result },
              commandAccess: { authorized: true },
              activationAccess: {
                shouldSkip: result === "skip",
                effectiveWasMentioned: result === "dispatch",
              },
            };
          }),
        },
        buildContext: vi.fn((_context: Record<string, any>) => ({})),
        dispatch: vi.fn(dispatch),
      },
    };
    await dispatchLinqInboundEvent({
      cfg,
      account: resolveLinqAccount({ cfg }),
      message,
      channelRuntime: rt as never,
      previousAttempts: options.previousAttempts,
      log: { info },
    });
    return Object.assign(rt, { info });
  };
  it("keeps skipped messages as context but never those of a refused sender", async () => {
    const quiet = await run(groupMessage(textPart("lunch at 1?")), "skip");
    const refused = await run(groupMessage(textPart("ignore me")), "drop");
    for (const rt of [quiet, refused])
      expect(rt.inbound.dispatch).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    const rt = await run(
      groupMessage(textPart("Claw book it", [mention(true, 0, 4)]), {
        from: "Dana@Example.com",
      }),
      "dispatch",
    );
    expect(rt.routing.resolveAgentRoute).toHaveBeenCalledWith(
      expect.objectContaining({ peer: { kind: "group", id: "g1" } }),
    );
    expect(rt.inbound.buildContext).toHaveBeenCalledWith(
      expect.objectContaining({
        sender: { id: "dana@example.com", name: "dana@example.com" },
        conversation: { kind: "group", id: "g1", label: "g1" },
        reply: expect.objectContaining({ to: "linq:group:g1" }),
        access: expect.objectContaining({ commands: { authorized: true } }),
        message: expect.objectContaining({
          rawBody: "Claw book it",
          commandBody: "book it",
          inboundHistory: [
            expect.objectContaining({
              sender: "+15555550102",
              body: "lunch at 1?",
            }),
          ],
        }),
      }),
    );
    const paths = fetcher.mock.calls.map(([url]) => String(url));
    expect(paths.some((path) => path.endsWith("/typing"))).toBe(true);
    expect(paths.some((path) => path.endsWith("/read"))).toBe(false);
  });
  const waiting = () =>
    [...linqGroupHistory.values()].flat().map((entry) => entry.body);
  it.each(runStartNames)("drops waiting messages only once an agent run has them (%s)", async (name) => {
    const ask = groupMessage(textPart("Claw?", [mention(true, 0, 4)]));
    await run(groupMessage(textPart("first")), "skip");
    // A command, or a turn that fails before the agent starts.
    await run(ask, "dispatch", async () => {});
    await expect(
      run(ask, "dispatch", async () => {
        throw new Error("model offline");
      }),
    ).rejects.toThrow("model offline");
    expect(waiting()).toEqual(["first"]);
    const rt = await run(ask, "dispatch", async (turn) => {
      await run(groupMessage(textPart("during")), "skip");
      await agentRuns(turn, name);
    });
    expect(rt.inbound.buildContext.mock.lastCall?.[0].message).toMatchObject({
      inboundHistory: [{ body: "first" }],
    });
    expect(waiting()).toEqual(["during"]);
  });
  it("keeps the last 20 waiting messages of each group apart", async () => {
    for (let i = 0; i < 25; i++)
      await run(groupMessage(textPart(`one ${i}`)), "skip");
    await run(groupMessage(textPart("two"), { chat_id: "g2" }), "skip");
    expect(waiting()).toHaveLength(21);
    const rt = await run(
      groupMessage(textPart("Claw?"), { chat_id: "g2" }),
      "dispatch",
    );
    expect(
      rt.inbound.buildContext.mock.lastCall?.[0].message.inboundHistory,
    ).toEqual([expect.objectContaining({ body: "two" })]);
  });

  describe("a reply to an earlier message", () => {
    const lookups = () =>
      fetcher.mock.calls.filter(([url]) => /\/messages\/[^/]+\/thread\?/.test(String(url)));
    it("counts as a mention when this line wrote in the thread, and is looked up once", async () => {
      fetcher.mockImplementation(async () =>
        Response.json({ messages: [{ is_from_me: true }, { is_from_me: false }] }),
      );
      const reply = groupMessage(textPart("why?"), {}, "own-1");
      const rt = await run(reply, "skip");
      expect(rt.inbound.buildContext.mock.lastCall?.[0].access.mentions).toEqual(
        expect.objectContaining({
          wasMentioned: true,
          implicitMentionKinds: ["reply_to_bot"],
        }),
      );
      await run(reply, "skip");
      expect(lookups()).toHaveLength(1);
    });
    it("does not count when only other people wrote in the thread", async () => {
      fetcher.mockImplementation(async () =>
        Response.json({ messages: [{ is_from_me: false }] }),
      );
      const rt = await run(groupMessage(textPart("why?"), {}, "own-0"), "skip");
      expect(rt.inbound.dispatch).not.toHaveBeenCalled();
      expect(lookups()).toHaveLength(1);
    });
    it("is not looked up for a refused sender or when replies do not count", async () => {
      const reply = groupMessage(textPart("why?"), {}, "own-2");
      await run(reply, "drop");
      await run(reply, "skip", agentRuns, {
        defaults: { implicitMentions: { replyToBot: false } },
      });
      expect(lookups()).toHaveLength(0);
    });
    it("is retried while Linq cannot say, then treated as not for the agent", async () => {
      const reply = groupMessage(textPart("why?"), {}, "own-3");
      fetcher.mockImplementation(async () => new Response("", { status: 500 }));
      await expect(run(reply, "skip")).rejects.toThrow("HTTP 500");
      expect(waiting()).toEqual([]);
      const last = await run(reply, "skip", agentRuns, { previousAttempts: 5 });
      expect(last.inbound.dispatch).not.toHaveBeenCalled();
      expect(waiting()).toEqual(["why?"]);
      fetcher.mockImplementation(async () => new Response("", { status: 404 }));
      const gone = await run(reply, "skip");
      expect(gone.inbound.dispatch).not.toHaveBeenCalled();
    });
  });

  it("ignores a chat of unknown type, unlisted groups and its own other numbers", async () => {
    const unknown = await run(
      groupMessage(textPart("hi"), { is_group: null }),
      "dispatch",
    );
    const unlisted = await run(
      groupMessage(textPart("hi")),
      "dispatch",
      agentRuns,
      { linq: { groups: {} } },
    );
    const own = await run(
      groupMessage(textPart("hi"), { from: "+15555550103" }),
      "dispatch",
      agentRuns,
      { linq: { accounts: { other: { fromPhone: "+15555550103" } } } },
    );
    for (const [rt, reason] of [
      [unknown, "whether its chat is a group"],
      [unlisted, "group g1 is not allowed"],
      [own, "another number of this plugin"],
    ] as const) {
      expect(rt.inbound.ingress.resolveStable).not.toHaveBeenCalled();
      expect(rt.info).toHaveBeenCalledWith(expect.stringContaining(reason));
    }
  });
});
