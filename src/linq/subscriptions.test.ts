import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addInboundWebhookEvents,
  createLinqWebhookSubscription,
  deleteLinqWebhookSubscription,
  findLinqWebhookSubscription,
  findReplaceableLinqWebhookSubscriptions,
  listLinqWebhookSubscriptions,
} from "./subscriptions.js";
import { linqPlugin } from "../channel.js";

describe("Linq webhook subscriptions", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("lists existing webhook subscriptions", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          subscriptions: [
            {
              id: "sub_1",
              is_active: true,
              subscribed_events: ["message.received"],
              target_url: "https://agent.example.com/linq-webhook",
            },
          ],
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(listLinqWebhookSubscriptions("token")).resolves.toHaveLength(
      1,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.linqapp.com/api/partner/v3/webhook-subscriptions",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer token" }),
      }),
    );
  });

  it("matches subscriptions by URL and selected phone number", () => {
    const subscription = {
      id: "sub_1",
      is_active: true,
      subscribed_events: ["message.received"],
      target_url: "https://agent.example.com/linq-webhook",
      phone_numbers: ["+15551112222"],
    };

    expect(
      findLinqWebhookSubscription(
        [subscription],
        "https://agent.example.com/linq-webhook",
        "+15551112222",
      ),
    ).toBe(subscription);
    expect(
      findLinqWebhookSubscription(
        [subscription],
        "https://agent.example.com/linq-webhook",
        "+15553334444",
      ),
    ).toBeUndefined();
  });

  it("does not adopt account-wide subscriptions for a selected line", () => {
    const subscription = {
      id: "sub_1",
      is_active: true,
      subscribed_events: ["message.received"],
      target_url: "https://agent.example.com/linq-webhook",
      phone_numbers: null,
    };

    expect(
      findLinqWebhookSubscription(
        [subscription],
        "https://agent.example.com/linq-webhook",
        "+15551112222",
      ),
    ).toBeUndefined();
  });

  it("ignores inactive subscriptions and subscriptions missing inbound events", () => {
    const base = {
      id: "sub_1",
      target_url: "https://agent.example.com/linq-webhook",
      phone_numbers: ["+15551112222"],
    };

    expect(
      findLinqWebhookSubscription(
        [
          {
            ...base,
            is_active: false,
            subscribed_events: ["message.received"],
          },
          {
            ...base,
            id: "sub_2",
            is_active: true,
            subscribed_events: ["reaction.received"],
          },
        ],
        "https://agent.example.com/linq-webhook",
        "+15551112222",
      ),
    ).toBeUndefined();
  });

  it("selects stale active inbound subscriptions for replacement", () => {
    const current = {
      id: "current",
      is_active: true,
      subscribed_events: ["message.received"],
      target_url: "https://agent.example.com/current",
      phone_numbers: ["+15550000000"],
    };
    const staleSameUrl = {
      id: "stale-same-url",
      is_active: true,
      subscribed_events: ["message.received"],
      target_url: "https://agent.example.com/current",
      phone_numbers: ["+15551112222"],
    };
    const staleOldUrl = {
      id: "stale-old-url",
      is_active: true,
      subscribed_events: ["message.received"],
      target_url: "https://agent.example.com/old",
      phone_numbers: ["+15551112222"],
    };
    const unrelated = {
      id: "unrelated",
      is_active: true,
      subscribed_events: ["message.received"],
      target_url: "https://agent.example.com/other",
      phone_numbers: ["+15551112222"],
    };

    expect(
      findReplaceableLinqWebhookSubscriptions(
        [current, staleSameUrl, staleOldUrl, unrelated],
        {
          targetUrl: "https://agent.example.com/current",
          phoneNumber: "+15550000000",
          previousTargetUrl: "https://agent.example.com/old",
          previousPhoneNumber: "+15551112222",
        },
      ).map((subscription) => subscription.id),
    ).toEqual(["stale-same-url", "stale-old-url"]);
  });

  describe("a subscription made by an older version", () => {
    const targetUrl = "https://agent.example.com/linq-webhook";
    const phoneNumber = "+15551112222";
    const older = {
      id: "older",
      is_active: true,
      subscribed_events: ["message.received", "call.ended"],
      target_url: targetUrl,
      phone_numbers: [phoneNumber],
    };
    const update = async (
      subscriptions: object[],
      abortSignal?: AbortSignal,
    ) => {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
        Response.json(init?.method === "PUT" ? {} : { subscriptions }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const added = await addInboundWebhookEvents({
        token: "token",
        targetUrl,
        phoneNumber,
        abortSignal,
      });
      const changes = fetchMock.mock.calls
        .filter(([, init]) => init?.method)
        .map(([url, init]) => [
          init?.method,
          url.split("/").at(-1),
          JSON.parse(String(init?.body)),
        ]);
      return { added, changes };
    };
    it("gets reactions and keeps its other events", async () => {
      expect(await update([older])).toEqual({
        added: true,
        changes: [
          [
            "PUT",
            "older",
            {
              subscribed_events: [
                "message.received",
                "call.ended",
                "reaction.added",
                "reaction.removed",
              ],
            },
          ],
        ],
      });
    });
    it("is left alone when it is complete, not clearly ours, or the Gateway stops", async () => {
      const complete = {
        ...older,
        subscribed_events: [
          "message.received",
          "reaction.added",
          "reaction.removed",
        ],
      };
      for (const other of [
        complete,
        { ...older, is_active: false },
        { ...older, target_url: "https://other.example.com/linq-webhook" },
        { ...older, phone_numbers: null },
        { ...older, phone_numbers: [phoneNumber, "+15553334444"] },
        { ...older, subscribed_events: ["message.sent"] },
      ])
        expect(await update([other])).toEqual({ added: false, changes: [] });
      expect(await update([older], AbortSignal.abort())).toEqual({
        added: false,
        changes: [],
      });
    });
  });

  it("creates inbound webhook subscriptions and returns the signing secret", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          id: "sub_2",
          is_active: true,
          subscribed_events: ["message.received"],
          target_url: "https://agent.example.com/linq-webhook",
          phone_numbers: ["+15551112222"],
          signing_secret: "secret_1",
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const created = await createLinqWebhookSubscription({
      token: "token",
      targetUrl: "https://agent.example.com/linq-webhook",
      phoneNumber: "+15551112222",
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.linqapp.com/api/partner/v3/webhook-subscriptions",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          subscribed_events: [
            "message.received",
            "reaction.added",
            "reaction.removed",
          ],
          target_url: "https://agent.example.com/linq-webhook",
          phone_numbers: ["+15551112222"],
        }),
      }),
    );
    expect(created.signing_secret).toBe("secret_1");
  });

  it("does not widen phone scope after a provider permission denial", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: { code: 2006, message: "private error" } }),
          { status: 403 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      createLinqWebhookSubscription({
        token: "token",
        targetUrl: "https://agent.example.com/linq-webhook",
        phoneNumber: "+15551112222",
      }),
    ).rejects.toThrow("HTTP 403");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("deletes webhook subscriptions by id", async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      deleteLinqWebhookSubscription({
        token: "token",
        subscriptionId: "sub_1",
      }),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.linqapp.com/api/partner/v3/webhook-subscriptions/sub_1",
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({ Authorization: "Bearer token" }),
      }),
    );
  });
});

describe("Linq secret contract", () => {
  it("declares API token and webhook signing secret as configurable secret targets", () => {
    const ids =
      linqPlugin.secrets?.secretTargetRegistryEntries?.map(
        (entry) => entry.id,
      ) ?? [];

    expect(ids).toContain("channels.linq.apiToken");
    expect(ids).toContain("channels.linq.webhookSecret");
    expect(ids).toContain("channels.linq.accounts.*.apiToken");
    expect(ids).toContain("channels.linq.accounts.*.webhookSecret");
  });
});
