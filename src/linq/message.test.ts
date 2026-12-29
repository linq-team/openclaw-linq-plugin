import { describe, expect, it, vi } from "vitest";
import { linqMessageAdapter, toLinqOutboundDeliveryResult } from "./message.js";

describe("Linq delivery receipts", () => {
  it("preserves provider message and conversation identity", () => {
    const result = toLinqOutboundDeliveryResult(
      {
        messageId: "msg_1",
        chatId: "chat_1",
        target: "linq:chat:chat_1",
        accountId: "default",
        fromPhone: "+15557654321",
        traceId: "trace_1",
      },
      "text",
    );

    expect(result).toMatchObject({
      channel: "linq",
      messageId: "msg_1",
      target: { kind: "chat", id: "chat_1" },
      receipt: {
        primaryPlatformMessageId: "msg_1",
        platformMessageIds: ["msg_1"],
        parts: [{ kind: "text", raw: { conversationId: "chat_1" } }],
      },
    });
  });

  it("sends with a key a replay repeats, and allows a replay only then", async () => {
    const fetcher = vi.fn(async () =>
      Response.json({ message: { id: "m1" }, chat_id: "c1" }),
    );
    vi.stubGlobal("fetch", fetcher);
    const send = () =>
      linqMessageAdapter.send!.text!({
        cfg: { channels: { linq: { apiToken: "fixture" } } },
        to: "linq:chat:c1",
        text: "hello",
        deliveryQueueId: "queue-1",
        deliveryPartIndex: 1,
      } as never);
    await send();
    await send();
    const keys = fetcher.mock.calls.map(
      ([, init]: any) => JSON.parse(init.body).message.idempotency_key,
    );
    expect(keys).toEqual(["queue-1:1", "queue-1:1"]);
    vi.unstubAllGlobals();

    const { reconcileUnknownSend } = linqMessageAdapter.durableFinal!;
    const status = async (payloads: unknown[]) =>
      (await reconcileUnknownSend!({ payloads } as never))?.status;
    expect(await status([{ text: "a" }])).toBe("not_sent");
    expect(await status([{ text: "a" }, { text: "b" }])).toBe("unresolved");
  });
});
