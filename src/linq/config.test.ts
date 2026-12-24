import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { LinqChannelConfigSchema, LinqConfigSchema } from "./config.js";
import {
  listLinqAccountIds,
  resolveLinqAccount,
  resolveLinqAccountForStatus,
} from "./accounts.js";
import { parseLinqTarget } from "./targets.js";

describe("LinqConfigSchema", () => {
  it("accepts supported SecretRef-backed credentials and writes no defaults", () => {
    const parsed = LinqConfigSchema.safeParse({
      apiToken: { source: "env", id: "LINQ_API_TOKEN" },
      webhookSecret: {
        source: "exec",
        provider: "vault",
        id: "linq/webhook-secret",
      },
      fromPhone: "+15556667777",
    });

    expect(parsed.success).toBe(true);
    // A default here would replace the value a named account inherits.
    expect(parsed.data).not.toHaveProperty("dmPolicy");
    expect(parsed.data).not.toHaveProperty("webhookPath");
  });

  it("rejects account ids that differ only by letter case", () => {
    const accounts = (...ids: string[]) =>
      LinqConfigSchema.safeParse({
        accounts: Object.fromEntries(ids.map((id) => [id, {}])),
      }).success;
    expect(accounts("Work", "work")).toBe(false);
    expect(accounts("Work", "home")).toBe(true);
  });

  it("rejects unsupported SecretRef sources and extra config knobs", () => {
    expect(
      LinqConfigSchema.safeParse({
        apiToken: { source: "literal", id: "op read token" },
      }).success,
    ).toBe(false);
    const invalid = LinqConfigSchema.safeParse({
      apiToken: "token",
      webhookMaxBytes: 2048,
    });
    expect(invalid.success).toBe(false);
  });

  it("accepts group settings and rejects unknown ones", () => {
    const group = {
      requireMention: false,
      tools: { deny: ["exec"] },
      toolsBySender: { "id:+15556667777": { alsoAllow: ["exec"] } },
    };
    expect(
      LinqConfigSchema.safeParse({
        groupPolicy: "allowlist",
        groupAllowFrom: ["+15556667777"],
        groups: { "*": group },
        historyLimit: 0,
      }).success,
    ).toBe(true);
    for (const invalid of [
      { groupPolicy: "pairing" },
      { groups: { g1: { requiremention: true } } },
      // OpenClaw throws on a sender key without a type.
      { groups: { g1: { toolsBySender: { "+15556667777": {} } } } },
      { historyLimit: -1 },
    ])
      expect(LinqConfigSchema.safeParse(invalid).success).toBe(false);
  });

  it("rejects non-HTTPS webhook targets and the Gateway root path", () => {
    expect(
      LinqConfigSchema.safeParse({
        webhookUrl: "http://localhost:3100/linq-webhook",
      }).success,
    ).toBe(false);
    expect(LinqConfigSchema.safeParse({ webhookPath: "/" }).success).toBe(
      false,
    );
    expect(
      LinqConfigSchema.safeParse({
        webhookUrl: "https://messages.example.com/linq-webhook",
        webhookPath: "/linq-webhook",
      }).success,
    ).toBe(true);
  });

  it("exposes matching public JSON-schema and runtime validation", () => {
    expect(LinqChannelConfigSchema.schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        accounts: {
          additionalProperties: { $ref: "#" },
        },
      },
    });
    expect(
      LinqChannelConfigSchema.runtime?.safeParse({
        apiToken: "token",
        fromPhone: "+15556667777",
      }),
    ).toMatchObject({ success: true });
    expect(
      LinqChannelConfigSchema.runtime?.safeParse({
        apiToken: "token",
        webhookMaxBytes: 2048,
      }),
    ).toMatchObject({ success: false });
    expect(
      LinqChannelConfigSchema.runtime?.safeParse({
        accounts: { sales: { apiToken: "token", webhookMaxBytes: 2048 } },
      }),
    ).toMatchObject({ success: false });
  });

  it("keeps manifest channel schemas strict for nested accounts", () => {
    const manifest = JSON.parse(
      readFileSync(
        new URL("../../openclaw.plugin.json", import.meta.url),
        "utf8",
      ),
    ) as {
      configSchema: {
        properties: {
          accounts: unknown;
          webhookPath: unknown;
          webhookUrl: unknown;
        };
      };
      channelConfigs: {
        linq: {
          schema: {
            properties: {
              accounts: unknown;
              webhookPath: unknown;
              webhookUrl: unknown;
            };
          };
        };
      };
    };

    const expectedAccounts = {
      type: "object",
      additionalProperties: { $ref: "#" },
    };
    const expectedWebhookUrl = {
      type: "string",
      format: "uri",
      pattern: "^https://",
    };
    const expectedWebhookPath = {
      type: "string",
      pattern: "^/[A-Za-z0-9/_-]+$",
    };
    for (const schema of [manifest.channelConfigs.linq.schema]) {
      expect(schema.properties.accounts).toEqual(expectedAccounts);
      expect(schema.properties.webhookUrl).toEqual(expectedWebhookUrl);
      expect(schema.properties.webhookPath).toEqual(expectedWebhookPath);
    }
  });
});

describe("named accounts", () => {
  const base = { apiToken: "base-token", fromPhone: "+15555550101" };
  it("finds an account whatever its letter case", () => {
    const cfg = {
      channels: {
        linq: {
          ...base,
          dmPolicy: "open",
          accounts: {
            Work: {
              apiToken: "work-token",
              fromPhone: "+15555550103",
              dmPolicy: "allowlist",
            },
          },
        },
      },
    } as never;
    expect(listLinqAccountIds(cfg)).toEqual(["default", "work"]);
    for (const accountId of ["work", "Work"])
      expect(resolveLinqAccount({ cfg, accountId })).toMatchObject({
        accountId: "work",
        token: "work-token",
        fromPhone: "+15555550103",
        config: { dmPolicy: "allowlist" },
      });
    expect(parseLinqTarget("linq:Work:+15555550102").accountId).toBe("work");
  });

  it("keeps a top-level number running when accounts are added, unless they use it", () => {
    const ids = (accounts: unknown) =>
      listLinqAccountIds({
        channels: { linq: { ...base, accounts } },
      } as never);
    expect(ids({ work: { fromPhone: "+15555550103" } })).toEqual([
      "default",
      "work",
    ]);
    expect(ids({ work: {} })).toEqual(["work"]);
    expect(ids({ work: { fromPhone: base.fromPhone } })).toEqual(["work"]);
    expect(ids({ Default: { fromPhone: "+15555550103" } })).toEqual([
      "default",
    ]);
  });

  it("does not inherit public access when the account has its own policy", () => {
    const allowFrom = (account: unknown) =>
      resolveLinqAccount({
        cfg: {
          channels: {
            linq: {
              ...base,
              dmPolicy: "open",
              allowFrom: ["+15555550102", "*"],
              accounts: { work: account },
            },
          },
        } as never,
        accountId: "work",
      }).config.allowFrom;
    expect(allowFrom({ dmPolicy: "pairing" })).toEqual(["+15555550102"]);
    expect(allowFrom({ dmPolicy: "allowlist", allowFrom: ["*"] })).toEqual([
      "*",
    ]);
    expect(allowFrom({})).toEqual(["+15555550102", "*"]);
  });

  it("keeps status readable when a token file is missing, but refuses to send", () => {
    const cfg = {
      channels: { linq: { tokenFile: "/nonexistent/linq-token" } },
    } as never;
    expect(resolveLinqAccountForStatus({ cfg })).toMatchObject({
      token: "",
      tokenSource: "none",
    });
    expect(() => resolveLinqAccount({ cfg })).toThrow(/could not be read/);
  });
});

describe("resolveLinqAccount", () => {
  afterEach(() => {
    delete process.env.LINQ_TOKEN_TEST;
    delete process.env.LINQ_WEBHOOK_SECRET_TEST;
  });

  it("requires host-prepared SecretRefs even when similarly named environment variables exist", () => {
    process.env.LINQ_TOKEN_TEST = "not-authority-to-resolve";
    expect(() =>
      resolveLinqAccount({
        cfg: {
          channels: {
            linq: {
              apiToken: {
                source: "env",
                provider: "restricted",
                id: "LINQ_TOKEN_TEST",
              },
            },
          },
        } as never,
      }),
    ).toThrow(/unresolved SecretRef/);
    expect(
      resolveLinqAccount({
        cfg: { channels: { linq: { apiToken: "host-projected-token" } } },
      }),
    ).toMatchObject({ token: "host-projected-token", tokenSource: "config" });
  });

  it("throws on unresolved exec SecretRefs instead of treating them as missing", () => {
    expect(() =>
      resolveLinqAccount({
        cfg: {
          channels: {
            linq: {
              apiToken: { source: "exec", provider: "vault", id: "linq/token" },
            },
          },
        } as never,
      }),
    ).toThrow(
      'channels.linq.apiToken: unresolved SecretRef "exec:vault:linq/token"',
    );
  });

  it("keeps status resolution readable when SecretRefs are unresolved", () => {
    const account = resolveLinqAccountForStatus({
      cfg: {
        channels: {
          linq: {
            apiToken: { source: "env", id: "LINQ_TOKEN_TEST" },
            webhookSecret: { source: "env", id: "LINQ_WEBHOOK_SECRET_TEST" },
            fromPhone: "+15556667777",
          },
        },
      } as never,
    });

    expect(account).toMatchObject({
      token: "",
      tokenSource: "secretRef",
      webhookSecret: "",
      webhookSecretSource: "secretRef",
      fromPhone: "+15556667777",
    });
  });
});
