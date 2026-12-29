import { expect, it, vi } from "vitest";
const send = vi.hoisted(() => vi.fn());
vi.mock("./send.js", () => ({ sendMessageLinq: send }));
import { issueLinqPairingChallenge } from "./ingress.js";

it("sends the pairing code again after a failed send, but only once it was delivered", async () => {
  const seen = new Set<string>();
  const challenge = (sender: string) =>
    issueLinqPairingChallenge({
      account: { accountId: "default" } as never,
      channelRuntime: {
        pairing: {
          // Mirrors OpenClaw: a request is "created" only the first time.
          upsertPairingRequest: async ({ id }: { id: string }) => {
            const created = !seen.has(id);
            seen.add(id);
            return { code: "CODE" + id.slice(-1), created };
          },
        },
      } as never,
      sender,
      chatId: "c1",
    });
  send.mockRejectedValueOnce(new Error("HTTP 503"));
  await challenge("+15555550102");
  await challenge("+15555550102");
  await challenge("+15555550102");
  expect(send).toHaveBeenCalledTimes(2);
  const [first, second] = send.mock.calls;
  expect(second[1]).toBe(first[1]);
  expect(second[2].idempotencyKey).toBe(first[2].idempotencyKey);
  await challenge("+15555550103");
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2][2].idempotencyKey).not.toBe(
    first[2].idempotencyKey,
  );
});
