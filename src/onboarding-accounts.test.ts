import { afterEach, describe, expect, it, vi } from "vitest";
import type { WizardPrompter } from "openclaw/plugin-sdk/setup";
import { linqOnboardingAdapter } from "./onboarding.js";

const oldPhone = "+15555550101";
const newPhone = "+15555550103";
const oldUrl = "https://messages.example.com/linq-webhook?version=2026-02-03";

type Subscription = { id: string; target_url: string; phone_numbers: string[] };

/** A small stand-in for Linq's webhook subscriptions, recording what setup changed. */
function linq(subscriptions: Subscription[], fail?: "create" | "delete") {
  const log: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname.replace("/api/partner/v3", "");
      const method = init?.method ?? "GET";
      if (path === "/phone_numbers")
        return Response.json({
          phone_numbers: [oldPhone, newPhone].map((phone_number) => ({
            phone_number,
          })),
        });
      if (method === "POST") {
        log.push("create");
        if (fail === "create") return new Response("", { status: 500 });
        const body = JSON.parse(String(init?.body));
        const created = { ...body, id: "created", is_active: true };
        subscriptions.push(created);
        return Response.json({ ...created, signing_secret: "new-secret" });
      }
      if (method === "PUT") {
        const id = path.split("/").pop();
        log.push("update " + id);
        const entry = subscriptions.find((each) => each.id === id)!;
        return Response.json(
          Object.assign(entry, JSON.parse(String(init?.body))),
        );
      }
      if (method === "DELETE") {
        const id = path.split("/").pop();
        log.push("delete " + id);
        if (fail === "delete") return new Response("", { status: 500 });
        subscriptions.splice(
          subscriptions.findIndex((entry) => entry.id === id),
          1,
        );
        return new Response(null, { status: 204 });
      }
      return Response.json({
        subscriptions: subscriptions.map((entry) => ({
          is_active: true,
          subscribed_events: ["message.received"],
          ...entry,
        })),
      });
    }),
  );
  return log;
}

async function configure(params: {
  config: Record<string, unknown>;
  account?: string;
  phone: string;
  mode: "existing" | "outbound-only";
  url?: string;
  confirm?: (message: string) => boolean;
  session?: Record<string, unknown>;
}) {
  const initialValues: Record<string, unknown> = {};
  const confirms: Array<{ message: string; initialValue?: boolean }> = [];
  const prompter = {
    note: vi.fn(async () => {}),
    confirm: vi.fn(
      async (prompt: { message: string; initialValue?: boolean }) => {
        confirms.push(prompt);
        return params.confirm?.(prompt.message) ?? true;
      },
    ),
    select: vi.fn(async ({ message }: { message: string }) =>
      message === "Linq sender phone number" ? params.phone : params.mode,
    ),
    text: vi.fn(
      async (prompt: { message: string; initialValue?: string }) => {
        initialValues[prompt.message] = prompt.initialValue;
        return prompt.message === "Public webhook URL"
          ? params.url
          : prompt.initialValue;
      },
    ),
  } as unknown as WizardPrompter;
  const { cfg } = await linqOnboardingAdapter.configure({
    cfg: {
      ...(params.session ? { session: params.session } : {}),
      channels: { linq: params.config },
    } as never,
    prompter,
    runtime: {} as never,
    accountOverrides: params.account ? { linq: params.account } : {},
    shouldPromptAccountIds: false,
    forceAllowFrom: false,
  });
  return {
    cfg,
    linq: cfg.channels!.linq as Record<string, any>,
    initialValues,
    confirms,
  };
}

const configured = {
  enabled: true,
  apiToken: "token",
  fromPhone: oldPhone,
  webhookPath: "/linq-webhook",
  webhookUrl: oldUrl,
  webhookSecret: "old-secret",
};
const oldSubscription = () => ({
  id: "old",
  target_url: oldUrl,
  phone_numbers: [oldPhone],
});

afterEach(() => vi.unstubAllGlobals());

describe("direct-message policy", () => {
  const { setPolicy, getCurrent, resolveConfigKeys } =
    linqOnboardingAdapter.dmPolicy!;
  const cfg = {
    channels: {
      linq: {
        apiToken: "token",
        fromPhone: oldPhone,
        allowFrom: [oldPhone],
        dmPolicy: "disabled",
        accounts: { Sales: { fromPhone: newPhone } },
      },
    },
  } as never;

  it.each(["pairing", "allowlist", "disabled"] as const)(
    "removes public access when going from open to %s",
    (policy) => {
      const open = setPolicy(cfg, "open");
      expect(open.channels!.linq!.allowFrom).toEqual([oldPhone, "*"]);
      const closed = setPolicy(open, policy);
      expect(closed.channels!.linq).toMatchObject({
        dmPolicy: policy,
        allowFrom: [oldPhone],
      });
    },
  );

  it("changes only the selected account", () => {
    expect(getCurrent(cfg, "sales")).toBe("disabled");
    const open = setPolicy(cfg, "open", "sales");
    expect(open.channels!.linq).toMatchObject({
      dmPolicy: "disabled",
      allowFrom: [oldPhone],
      accounts: { Sales: { dmPolicy: "open", allowFrom: [oldPhone, "*"] } },
    });
    expect(getCurrent(open, "sales")).toBe("open");
    expect(resolveConfigKeys!(open, "sales").policyKey).toBe(
      "channels.linq.accounts.Sales.dmPolicy",
    );
  });

  it("removes a wildcard the account inherits", () => {
    const inherited = {
      channels: { linq: { allowFrom: ["*"], accounts: { sales: {} } } },
    } as never;
    expect(
      setPolicy(inherited, "pairing", "sales").channels!.linq!.accounts!.sales,
    ).toEqual({ dmPolicy: "pairing", allowFrom: [] });
  });
});

describe("a webhook made by an older version", () => {
  const rerun = async (confirm: boolean) => {
    const subscriptions = [oldSubscription()];
    const log = linq(subscriptions);
    const result = await configure({
      config: configured,
      phone: oldPhone,
      mode: "existing",
      url: oldUrl,
      confirm: (message) => !message.startsWith("Add reactions") || confirm,
    });
    return { log, subscriptions, account: result.linq };
  };
  it("gets reactions added and keeps its secret", async () => {
    const { log, subscriptions, account } = await rerun(true);
    expect(log).toEqual(["update old"]);
    expect(subscriptions).toEqual([
      {
        ...oldSubscription(),
        subscribed_events: [
          "message.received",
          "reaction.added",
          "reaction.removed",
        ],
      },
    ]);
    expect(account.webhookSecret).toBe("old-secret");
  });
  it("still works as it is", async () => {
    const { log, account } = await rerun(false);
    expect(log).toEqual([]);
    expect(account).toMatchObject(configured);
  });
});

describe("changing the number", () => {
  it("removes the old number's webhook when going outbound-only", async () => {
    const subscriptions = [oldSubscription()];
    const log = linq(subscriptions);
    const result = await configure({
      config: configured,
      phone: newPhone,
      mode: "outbound-only",
    });
    expect(log).toEqual(["delete old"]);
    expect(result.linq).toMatchObject({
      fromPhone: newPhone,
      inboundEnabled: false,
    });
  });

  it("keeps the old settings when the webhook could not be removed", async () => {
    linq([oldSubscription()]);
    const declined = await configure({
      config: configured,
      phone: newPhone,
      mode: "outbound-only",
      confirm: (message) => !message.startsWith("Delete"),
    });
    expect(declined.linq).toMatchObject(configured);
    linq([oldSubscription()], "delete");
    const failed = await configure({
      config: configured,
      phone: newPhone,
      mode: "outbound-only",
    });
    expect(failed.linq).toMatchObject(configured);
  });

  it("does not reuse the old number's signing secret", async () => {
    const subscriptions = [
      { ...oldSubscription(), id: "new", phone_numbers: [newPhone] },
    ];
    const log = linq(subscriptions);
    const result = await configure({
      config: configured,
      phone: newPhone,
      mode: "existing",
      url: oldUrl,
    });
    expect(log).toEqual(["delete new", "create"]);
    expect(result.linq.webhookSecret).toBe("new-secret");
  });
});

describe("changing the webhook URL", () => {
  const url = "https://new.example.com/linq-webhook?version=2026-02-03";
  it("creates the new subscription before removing the old one", async () => {
    const log = linq([oldSubscription()]);
    const result = await configure({
      config: configured,
      phone: oldPhone,
      mode: "existing",
      url,
    });
    expect(log).toEqual(["create", "delete old"]);
    expect(result.linq).toMatchObject({
      webhookUrl: url,
      webhookSecret: "new-secret",
    });
  });
  it("keeps the working setup when the new subscription fails", async () => {
    const subscriptions = [oldSubscription()];
    const log = linq(subscriptions, "create");
    const result = await configure({
      config: configured,
      phone: oldPhone,
      mode: "existing",
      url,
    });
    expect(log).toEqual(["create"]);
    expect(subscriptions).toHaveLength(1);
    expect(result.linq).toMatchObject(configured);
  });
});

describe("adding a second account", () => {
  it("leaves the first account's webhook alone and suggests a separate path", async () => {
    const subscriptions = [oldSubscription()];
    const log = linq(subscriptions);
    const result = await configure({
      config: { ...configured, dmPolicy: "disabled" },
      account: "work",
      phone: newPhone,
      mode: "existing",
      url: "https://messages.example.com/linq-webhook-work?version=2026-02-03",
    });
    expect(log).toEqual(["create"]);
    expect(result.initialValues["Local webhook path"]).toBe(
      "/linq-webhook-work",
    );
    expect(result.linq).toMatchObject({
      ...configured,
      dmPolicy: "disabled",
      accounts: {
        work: { fromPhone: newPhone, webhookSecret: "new-secret" },
      },
    });
    // Setup must not loosen the policy the account inherits.
    expect(result.linq.accounts.work).not.toHaveProperty("dmPolicy");
  });
});

describe("separate conversations", () => {
  const url = oldUrl;
  const run = (
    config: Record<string, unknown>,
    options: { session?: Record<string, unknown>; answer?: boolean } = {},
  ) => {
    linq([oldSubscription()]);
    return configure({
      config: { ...configured, ...config },
      phone: oldPhone,
      mode: "existing",
      url,
      session: options.session,
      confirm: (message) =>
        message.startsWith("Keep a separate") ? options.answer !== false : true,
    });
  };
  const question = (result: Awaited<ReturnType<typeof run>>) =>
    result.confirms.find(({ message }) => message.startsWith("Keep a separate"));

  it("asks, and suggests yes only when several people can message", async () => {
    const open = await run({ dmPolicy: "open" });
    expect(question(open)?.initialValue).toBe(true);
    expect(open.cfg.session?.dmScope).toBe("per-account-channel-peer");
    const personal = await run({ allowFrom: [newPhone] }, { answer: false });
    expect(question(personal)?.initialValue).toBe(false);
    expect(personal.cfg.session?.dmScope).toBe("main");
  });
  it("never changes a choice already made", async () => {
    const result = await run(
      { dmPolicy: "open" },
      { session: { dmScope: "main" } },
    );
    expect(question(result)).toBeUndefined();
    expect(result.cfg.session?.dmScope).toBe("main");
  });
});
