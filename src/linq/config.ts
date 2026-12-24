import { z } from "zod";
import { buildJsonChannelConfigSchema } from "openclaw/plugin-sdk/channel-config-schema";
import { normalizeAccountId } from "openclaw/plugin-sdk/core";

const e164PhoneSchema = z
  .string()
  .regex(/^\+[1-9]\d{6,14}$/u, "expected E.164 phone number");
const publicWebhookUrlSchema = z
  .string()
  .url()
  .refine(
    (value) => value.startsWith("https://"),
    "expected public HTTPS webhook URL",
  );
const webhookPathSchema = z
  .string()
  .regex(/^\/[A-Za-z0-9/_-]+$/u, "expected dedicated webhook path");
const allowFromEntrySchema = z.union([z.string().min(1), z.number()]);
const secretRefSchema = z
  .object({
    source: z.enum(["env", "file", "exec"]),
    provider: z.string().min(1).default("default"),
    id: z.string().min(1),
  })
  .strict();

const toolListSchema = z.array(z.string()).optional();
const toolPolicySchema = z
  .object({
    allow: toolListSchema,
    alsoAllow: toolListSchema,
    deny: toolListSchema,
  })
  .strict();
// OpenClaw refuses keys without a type, but only once a message arrives.
const senderKeyPattern = /^(?:\*|(?:id|e164|name|username|channel):.+)$/;
const groupConfigSchema = z
  .object({
    requireMention: z.boolean().optional(),
    tools: toolPolicySchema.optional(),
    toolsBySender: z
      .record(z.string().regex(senderKeyPattern), toolPolicySchema)
      .optional(),
  })
  .strict();

// No defaults here: OpenClaw would write them into every named account, where they would
// replace the top-level value the account should inherit. The code applies them instead.
export const LinqAccountConfigSchema: z.ZodType<Record<string, unknown>> =
  z.lazy(() =>
    z
      .object({
        name: z.string().min(1).optional(),
        enabled: z.boolean().optional(),
        apiToken: z.union([z.string().min(1), secretRefSchema]).optional(),
        tokenFile: z.string().min(1).optional(),
        fromPhone: e164PhoneSchema.optional(),
        dmPolicy: z
          .enum(["pairing", "allowlist", "open", "disabled"])
          .optional(),
        allowFrom: z.array(allowFromEntrySchema).optional(),
        groupPolicy: z.enum(["open", "allowlist", "disabled"]).optional(),
        groupAllowFrom: z.array(allowFromEntrySchema).optional(),
        groups: z.record(z.string(), groupConfigSchema).optional(),
        historyLimit: z.number().int().min(0).optional(),
        inboundEnabled: z.boolean().optional(),
        webhookUrl: publicWebhookUrlSchema.optional(),
        webhookSecret: z.union([z.string().min(1), secretRefSchema]).optional(),
        webhookPath: webhookPathSchema.optional(),
        webhookHost: z.string().min(1).optional(),
        accounts: z.record(z.string(), LinqAccountConfigSchema).optional(),
        defaultAccount: z.string().min(1).optional(),
      })
      .strict()
      .superRefine((value, ctx) => {
        const tokenSources = [value.apiToken, value.tokenFile].filter(Boolean);
        if (tokenSources.length > 1) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "configure only one of apiToken or tokenFile",
            path: ["apiToken"],
          });
        }
        const accountIds = Object.keys(value.accounts ?? {}).map((id) =>
          normalizeAccountId(id),
        );
        if (new Set(accountIds).size !== accountIds.length) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "account ids must differ by more than letter case",
            path: ["accounts"],
          });
        }
      }),
  );

export const LinqConfigSchema = LinqAccountConfigSchema;

const toolListJsonSchema = { type: "array", items: { type: "string" } };
const toolPolicyJsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    allow: toolListJsonSchema,
    alsoAllow: toolListJsonSchema,
    deny: toolListJsonSchema,
  },
};

const linqAccountJsonSchemaProperties = {
  enabled: { type: "boolean" },
  name: { type: "string", minLength: 1 },
  apiToken: {
    anyOf: [{ type: "string", minLength: 1 }, { $ref: "#/$defs/secretRef" }],
  },
  tokenFile: { type: "string", minLength: 1 },
  fromPhone: { type: "string", pattern: "^\\+[1-9]\\d{6,14}$" },
  dmPolicy: {
    enum: ["pairing", "allowlist", "open", "disabled"],
  },
  allowFrom: {
    type: "array",
    items: { anyOf: [{ type: "string" }, { type: "number" }] },
  },
  groupPolicy: { enum: ["open", "allowlist", "disabled"] },
  groupAllowFrom: {
    type: "array",
    items: { anyOf: [{ type: "string" }, { type: "number" }] },
  },
  groups: {
    type: "object",
    additionalProperties: {
      type: "object",
      additionalProperties: false,
      properties: {
        requireMention: { type: "boolean" },
        tools: toolPolicyJsonSchema,
        toolsBySender: {
          type: "object",
          propertyNames: { pattern: senderKeyPattern.source },
          additionalProperties: toolPolicyJsonSchema,
        },
      },
    },
  },
  historyLimit: { type: "integer", minimum: 0 },
  inboundEnabled: { type: "boolean" },
  webhookUrl: { type: "string", format: "uri", pattern: "^https://" },
  webhookSecret: {
    anyOf: [{ type: "string", minLength: 1 }, { $ref: "#/$defs/secretRef" }],
  },
  webhookPath: {
    type: "string",
    pattern: "^/[A-Za-z0-9/_-]+$",
  },
  webhookHost: { type: "string", minLength: 1 },
  accounts: { type: "object", additionalProperties: { $ref: "#" } },
  defaultAccount: { type: "string", minLength: 1 },
};

export const LinqConfigJsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: linqAccountJsonSchemaProperties,
  not: { required: ["apiToken", "tokenFile"] },
  $defs: {
    secretRef: {
      type: "object",
      additionalProperties: false,
      required: ["source", "id"],
      properties: {
        source: { enum: ["env", "file", "exec"] },
        provider: { type: "string", default: "default" },
        id: { type: "string", minLength: 1 },
      },
    },
  },
};

export const LinqChannelConfigSchema = buildJsonChannelConfigSchema(
  LinqConfigJsonSchema,
  {
    cacheKey: "linq-channel-config",
    runtime: {
      safeParse: (value) => {
        const result = LinqConfigSchema.safeParse(value);
        if (result.success) {
          return { success: true, data: result.data };
        }
        return {
          success: false,
          issues: result.error.issues.map((issue) => ({
            path: issue.path.filter(
              (segment): segment is string | number =>
                typeof segment === "string" || typeof segment === "number",
            ),
            message: issue.message,
          })),
        };
      },
    },
  },
);
