import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  dispatchLinqInboundEvent,
  normalizeLinqMessageReceivedData,
} from "./inbound.js";
import { resolveLinqAccount } from "./accounts.js";
const send = vi.hoisted(() => vi.fn(async () => ({})));
const saveMedia = vi.hoisted(() =>
  vi.fn(async () => ({ path: "/fixture/photo.png", contentType: "image/png" })),
);
const startTyping = vi.hoisted(() => vi.fn());
const stopTyping = vi.hoisted(() => vi.fn());
const attachmentUrl = vi.hoisted(() => vi.fn());
const ownMessage = vi.hoisted(() => vi.fn(async () => false));
const MediaFetchError = vi.hoisted(
  () =>
    class extends Error {
      constructor(
        readonly code: string,
        readonly status?: number,
      ) {
        super(code);
      }
    },
);
vi.mock("openclaw/plugin-sdk/media-runtime", () => ({
  MediaFetchError,
  getAgentScopedMediaLocalRoots: () => ["/agent/media"],
  saveRemoteMedia: saveMedia,
}));
vi.mock("./send.js", () => ({
  getAttachmentUrlLinq: attachmentUrl,
  hasJoinedThreadLinq: ownMessage,
  sendMessageLinq: send,
  markAsReadLinq: send,
  startTypingLinq: startTyping,
  stopTypingLinq: stopTyping,
}));
const data = {
  chat: { id: "c1", is_group: false, owner_handle: { handle: "+15555550101" } },
  id: "m1",
  sender_handle: { handle: "+15555550102" },
  direction: "inbound",
  parts: [{ type: "text", value: "hi" }],
  service: "SMS",
};
const cfg = {
  channels: {
    linq: {
      apiToken: "fixture",
      fromPhone: "+15555550101",
      dmPolicy: "allowlist",
      allowFrom: ["+15555550102"],
    },
  },
};
function fixture(allowed = true) {
  const authorization = {
    senderAccess: { allowed, decision: allowed ? "allow" : "deny" },
    commandAccess: { authorized: allowed },
    ingress: { admission: allowed ? "dispatch" : "drop" },
    activationAccess: { shouldSkip: false },
  };
  const context = { SessionKey: "agent:main:linq:direct:+15555550102" };
  const rt = {
    text: { hasControlCommand: vi.fn(() => false) },
    pairing: { readAllowFromStore: vi.fn(async () => []) },
    routing: {
      resolveAgentRoute: vi.fn(() => ({
        agentId: "main",
        sessionKey: context.SessionKey,
      })),
    },
    inbound: {
      ingress: { resolveStable: vi.fn(async () => authorization) },
      buildContext: vi.fn(() => context),
      dispatch: vi.fn(async () => {}),
    },
  };
  return { rt, authorization, context };
}
beforeEach(() => vi.clearAllMocks());
describe("inbound binding", () => {
  const deliver = async (
    value: unknown,
    rt = fixture().rt,
    extra: Record<string, unknown> = {},
  ) => {
    await dispatchLinqInboundEvent({
      cfg,
      account: resolveLinqAccount({ cfg }),
      message: normalizeLinqMessageReceivedData(value)!,
      channelRuntime: rt as never,
      ...extra,
    });
    return rt;
  };
  const body = (rt: ReturnType<typeof fixture>["rt"]) =>
    (rt.inbound.buildContext.mock.calls as any)[0][0].message.bodyForAgent;

  it("passes links to the agent once and in order", async () => {
    const link = { type: "link", value: "https://example.com/a" };
    expect(body(await deliver({ ...data, parts: [link] }))).toBe(link.value);
    expect(
      body(
        await deliver({
          ...data,
          parts: [{ type: "text", value: "see" }, link],
        }),
      ),
    ).toBe("see\nhttps://example.com/a");
    expect(
      body(
        await deliver({
          ...data,
          parts: [{ type: "text", value: "see " + link.value }, link],
        }),
      ),
    ).toBe("see " + link.value);
  });

  it("shows typing for as long as the agent works", async () => {
    vi.useFakeTimers();
    try {
      let finish = () => {};
      const { rt } = fixture();
      rt.inbound.dispatch.mockImplementation(
        () => new Promise<void>((resolve) => (finish = resolve)),
      );
      const done = deliver({ ...data, service: "iMessage" }, rt);
      await vi.advanceTimersByTimeAsync(130_000);
      expect(startTyping).toHaveBeenCalledTimes(3);
      expect(stopTyping).not.toHaveBeenCalled();
      finish();
      await done;
      expect(stopTyping).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(130_000);
      expect(startTyping).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says why a message was ignored", async () => {
    const info = vi.fn();
    for (const patch of [
      { sender_handle: { handle: "first.last@outlook.com" } },
      { chat: { ...data.chat, owner_handle: { handle: "+15555550999" } } },
      { parts: [{ type: "unknown" }] },
    ])
      await deliver({ ...data, ...patch }, undefined, { log: { info } });
    expect(info.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining("not a phone number"),
      expect.stringContaining("different number"),
      expect.stringContaining("no text, link or attachment"),
    ]);
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/outlook|\+1555/);
  });

  it("repeats the same keys when a replayed message sends its replies again", async () => {
    const keys: string[] = [];
    for (let run = 0; run < 2; run++) {
      const rt = await deliver(data);
      const { delivery } = (rt.inbound.dispatch.mock.calls as any)[0][0];
      send.mockClear();
      await delivery.deliver({ text: "one", replyToId: "m0" });
      await delivery.deliver({ text: "two", mediaUrl: "/agent/media/a.png" });
      expect((send.mock.calls as any)[0][2]).toMatchObject({
        replyToMessageId: "m0",
      });
      expect((send.mock.calls as any)[1][2]).toMatchObject({
        mediaUrl: "/agent/media/a.png",
        mediaLocalRoots: ["/agent/media"],
      });
      keys.push(
        (send.mock.calls as any).map((c: any) => c[2].idempotencyKey).join(),
      );
    }
    expect(keys).toEqual(["reply:m1:0,reply:m1:1", "reply:m1:0,reply:m1:1"]);
  });

  it("does not download a saved attachment again while another one is retried", async () => {
    const part = (name: string) => ({
      type: "media",
      url: "https://example.com/" + name,
      mime_type: "image/png",
    });
    const event = { ...data, id: "retry", parts: [part("ok"), part("bad")] };
    // Any file that exists stands in for the saved attachment.
    saveMedia.mockImplementation((async ({ url }: { url: string }) => {
      if (url.endsWith("bad")) throw new Error("HTTP 503");
      return { path: import.meta.filename, contentType: "image/png" };
    }) as never);
    const rt = fixture().rt;
    for (let attempts = 0; attempts < 5; attempts++)
      await expect(
        deliver(event, rt, { previousAttempts: attempts }),
      ).rejects.toThrow(/will retry/);
    await deliver(event, rt, { previousAttempts: 5 });
    const urls = (saveMedia.mock.calls as any).map((c: any) => c[0].url);
    expect(urls.filter((url: string) => url.endsWith("ok"))).toHaveLength(1);
    expect(urls.filter((url: string) => url.endsWith("bad"))).toHaveLength(6);
    expect(rt.inbound.buildContext).toHaveBeenCalledWith(
      expect.objectContaining({
        media: [{ path: import.meta.filename, contentType: "image/png" }],
      }),
    );
    saveMedia.mockImplementation(async () => ({
      path: "/fixture/photo.png",
      contentType: "image/png",
    }));
  });

  it("passes the host's command decision to the turn", async () => {
    for (const authorized of [true, false]) {
      const { rt, authorization } = fixture();
      authorization.commandAccess.authorized = authorized;
      await dispatchLinqInboundEvent({
        cfg,
        account: resolveLinqAccount({ cfg }),
        message: normalizeLinqMessageReceivedData(data)!,
        channelRuntime: rt as never,
      });
      expect(rt.inbound.buildContext).toHaveBeenCalledWith(
        expect.objectContaining({ access: { commands: { authorized } } }),
      );
    }
  });
  it("stages authorized attachments before dispatch and never fetches denied media", async () => {
    const message = normalizeLinqMessageReceivedData({
      ...data,
      parts: [
        {
          type: "media",
          url: "https://example.com/photo.png?private=secret",
          mime_type: "image/png",
        },
      ],
    })!;
    const denied = fixture(false);
    await dispatchLinqInboundEvent({
      cfg,
      account: resolveLinqAccount({ cfg }),
      message,
      channelRuntime: denied.rt as never,
    });
    expect(saveMedia).not.toHaveBeenCalled();
    const allowed = fixture();
    await dispatchLinqInboundEvent({
      cfg,
      account: resolveLinqAccount({ cfg }),
      message,
      channelRuntime: allowed.rt as never,
    });
    expect(saveMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        requireHttps: true,
        maxBytes: 100 * 1024 * 1024,
      }),
    );
    expect(allowed.rt.inbound.buildContext).toHaveBeenCalledWith(
      expect.objectContaining({
        media: [{ path: "/fixture/photo.png", contentType: "image/png" }],
      }),
    );
    saveMedia.mockRejectedValueOnce(
      new Error("https://example.com/photo.png?private=secret") as never,
    );
    allowed.rt.inbound.dispatch.mockClear();
    await expect(
      dispatchLinqInboundEvent({
        cfg,
        account: resolveLinqAccount({ cfg }),
        message,
        channelRuntime: allowed.rt as never,
      }),
    ).rejects.toThrow(
      "Linq inbound attachment could not be staged; pending event will retry",
    );
    expect(allowed.rt.inbound.dispatch).not.toHaveBeenCalled();
  });
  describe("unavailable attachments", () => {
    const saved = { path: "/fixture/photo.png", contentType: "image/png" };
    const run = async (previousAttempts = 0, parts: unknown[] = []) => {
      const { rt } = fixture();
      const log = { warn: vi.fn() };
      await dispatchLinqInboundEvent({
        cfg,
        account: resolveLinqAccount({ cfg }),
        message: normalizeLinqMessageReceivedData({
          ...data,
          parts: [
            ...parts,
            {
              type: "media",
              id: "a1",
              url: "https://example.com/old?private=secret",
              mime_type: "image/png",
            },
          ],
        })!,
        channelRuntime: rt as never,
        previousAttempts,
        log,
      });
      expect(rt.inbound.dispatch).toHaveBeenCalledOnce();
      const [context] = rt.inbound.buildContext.mock.calls[0] as unknown as [
        { message: { rawBody: string }; media: unknown[] },
      ];
      return { body: context.message.rawBody, media: context.media, log };
    };
    // Reset implementations too, so an unused one-time result cannot leak into the next test.
    beforeEach(() => {
      saveMedia.mockReset().mockResolvedValue(saved);
      attachmentUrl.mockReset();
    });

    it("downloads from a fresh URL when the stored one is refused", async () => {
      saveMedia.mockRejectedValueOnce(new MediaFetchError("http_error", 403));
      attachmentUrl.mockResolvedValueOnce("https://example.com/fresh");
      expect(await run()).toMatchObject({
        body: "<media:attachment>",
        media: [saved],
      });
      expect(attachmentUrl).toHaveBeenCalledWith("a1", "fixture", undefined);
      expect(saveMedia).toHaveBeenLastCalledWith(
        expect.objectContaining({ url: "https://example.com/fresh" }),
      );
    });
    it("delivers the text at once when the attachment is gone", async () => {
      saveMedia.mockRejectedValueOnce(new MediaFetchError("http_error", 404));
      attachmentUrl.mockResolvedValueOnce(null);
      const result = await run(0, [{ type: "text", value: "look" }]);
      expect(result.body).toBe("look\n[attachment could not be downloaded]");
      expect(result.media).toEqual([]);
      expect(result.log.warn).toHaveBeenCalledOnce();
      expect(result.log.warn.mock.calls[0][0]).not.toContain("secret");
    });
    it("does not look up or retry a file over the size cap", async () => {
      saveMedia.mockRejectedValueOnce(new MediaFetchError("max_bytes"));
      expect((await run()).body).toBe("[attachment could not be downloaded]");
      expect(attachmentUrl).not.toHaveBeenCalled();
      expect(saveMedia).toHaveBeenCalledOnce();
    });
    it.each([
      ["network", undefined, "fetch_failed"],
      ["server", 503, "http_error"],
      ["rate limit", 429, "http_error"],
    ])("retries a %s failure, then delivers without it", async (_n, status, code) => {
      saveMedia.mockRejectedValue(new MediaFetchError(code, status));
      await expect(run(4)).rejects.toThrow("pending event will retry");
      expect((await run(5)).body).toBe("[attachment could not be downloaded]");
    });
    it("retries when the lookup itself fails", async () => {
      saveMedia.mockRejectedValue(new MediaFetchError("http_error", 403));
      attachmentUrl.mockRejectedValue(new Error("HTTP 500"));
      await expect(run()).rejects.toThrow("pending event will retry");
    });
  });
  it("normalizes current envelopes and keeps an unknown group status unknown", () => {
    expect(normalizeLinqMessageReceivedData(data)).toMatchObject({
      is_group: false,
      chat_id: "c1",
      recipient_phone: "+15555550101",
      from: "+15555550102",
    });
    expect(
      normalizeLinqMessageReceivedData({
        ...data,
        chat: { ...data.chat, is_group: undefined },
      })?.is_group,
    ).toBeUndefined();
    for (const value of [null, {}, [], { parts: null }])
      expect(normalizeLinqMessageReceivedData(value)).toBeNull();
  });
  it("binds host authorization to the exact routed context and durable destination", async () => {
    const { rt, authorization, context } = fixture();
    await dispatchLinqInboundEvent({
      cfg,
      account: resolveLinqAccount({ cfg }),
      message: normalizeLinqMessageReceivedData(data)!,
      channelRuntime: rt as never,
    });
    expect(rt.inbound.ingress.resolveStable).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "default",
        dmPolicy: "allowlist",
        contextBinding: {
          agentId: "main",
          sessionKey: context.SessionKey,
          messageId: "m1",
          inboundEventKind: "user_request",
        },
      }),
    );
    expect(rt.inbound.buildContext).toHaveBeenCalledWith(
      expect.objectContaining({
        channelIngress: authorization,
        reply: expect.objectContaining({ to: "linq:chat:c1" }),
      }),
    );
    expect(rt.inbound.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        ctxPayload: context,
        delivery: expect.objectContaining({ durable: { to: "linq:chat:c1" } }),
      }),
    );
  });
  it("rejects email-only handles before authorization even for an open account", async () => {
    const { rt } = fixture(true);
    await dispatchLinqInboundEvent({
      cfg,
      account: resolveLinqAccount({ cfg }),
      message: {
        ...normalizeLinqMessageReceivedData(data)!,
        from: "first.last@outlook.com",
      },
      channelRuntime: rt as never,
    });
    expect(rt.inbound.ingress.resolveStable).not.toHaveBeenCalled();
    expect(rt.inbound.dispatch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("drops wrong lines, groups, own messages and denied senders before presence or dispatch", async () => {
    for (const patch of [
      { is_group: true },
      { is_group: undefined },
      { from: "first.last@outlook.com" },
      { from: "firstlast@outlook.com" },
      { is_from_me: true },
      { recipient_phone: "+15555550999" },
      {},
    ]) {
      const { rt } = fixture(false);
      await dispatchLinqInboundEvent({
        cfg,
        account: resolveLinqAccount({ cfg }),
        message: { ...normalizeLinqMessageReceivedData(data)!, ...patch },
        channelRuntime: rt as never,
      });
      expect(rt.inbound.dispatch).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  });
});
