import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { resolveConfiguredSecretInputString } from "openclaw/plugin-sdk/secret-input-runtime";
import { resolveGatewayPort } from "openclaw/plugin-sdk/core";
import type {
  ChannelSetupWizardAdapter as ChannelOnboardingAdapter,
  ChannelSetupDmPolicy as ChannelOnboardingDmPolicy,
  DmPolicy,
  WizardPrompter,
} from "openclaw/plugin-sdk/setup";
import {
  DEFAULT_ACCOUNT_ID,
  normalizeAccountId,
  addWildcardAllowFrom,
  promptAccountId,
  runSingleChannelSecretStep,
} from "openclaw/plugin-sdk/setup";
import {
  findLinqAccountKey,
  canSeveralPeopleMessage,
  listLinqAccountIds,
  resolveDefaultLinqAccountId,
  resolveLinqAccountForStatus,
  resolveOwnLinqConfig,
} from "./linq/accounts.js";
import { probeLinq } from "./linq/probe.js";
import { DEFAULT_LINQ_WEBHOOK_PATH } from "./linq/onboarding-ingress.js";
import { configureLinqWebhookOnboarding } from "./linq/onboarding-webhook.js";

const channel = "linq" as const;

const accountKey = (cfg: OpenClawConfig, accountId: string) =>
  findLinqAccountKey(cfg, accountId) ?? accountId;

/** True when this account's settings live at the top level rather than under `accounts`. */
const isTopLevelAccount = (cfg: OpenClawConfig, accountId: string) =>
  accountId === DEFAULT_ACCOUNT_ID && !findLinqAccountKey(cfg, accountId);

function setLinqAccountPatch(
  cfg: OpenClawConfig,
  accountId: string,
  patch: Record<string, unknown>,
): OpenClawConfig {
  const key = accountKey(cfg, accountId);
  if (isTopLevelAccount(cfg, accountId)) {
    return {
      ...cfg,
      channels: {
        ...cfg.channels,
        linq: {
          ...cfg.channels?.linq,
          ...patch,
        },
      },
    };
  }
  return {
    ...cfg,
    channels: {
      ...cfg.channels,
      linq: {
        ...cfg.channels?.linq,
        enabled: true,
        accounts: {
          ...cfg.channels?.linq?.accounts,
          [key]: {
            ...cfg.channels?.linq?.accounts?.[key],
            ...patch,
          },
        },
      },
    },
  };
}

function clearLinqAccountFields(
  cfg: OpenClawConfig,
  accountId: string,
  fields: readonly string[],
): OpenClawConfig {
  const clear = (value: unknown): Record<string, unknown> => {
    const next = { ...(value as Record<string, unknown> | undefined) };
    for (const field of fields) {
      delete next[field];
    }
    return next;
  };
  const key = accountKey(cfg, accountId);
  if (isTopLevelAccount(cfg, accountId)) {
    return {
      ...cfg,
      channels: {
        ...cfg.channels,
        linq: clear(cfg.channels?.linq),
      },
    };
  }
  return {
    ...cfg,
    channels: {
      ...cfg.channels,
      linq: {
        ...cfg.channels?.linq,
        accounts: {
          ...cfg.channels?.linq?.accounts,
          [key]: clear(cfg.channels?.linq?.accounts?.[key]),
        },
      },
    },
  };
}

const isWildcard = (entry: string | number) => String(entry).trim() === "*";

function setLinqDmPolicy(
  cfg: OpenClawConfig,
  dmPolicy: DmPolicy,
  accountId = resolveDefaultLinqAccountId(cfg),
): OpenClawConfig {
  const current =
    resolveLinqAccountForStatus({ cfg, accountId }).config.allowFrom ?? [];
  // "*" admits everyone under any policy, so it must go when the account stops being open.
  const allowFrom =
    dmPolicy === "open"
      ? addWildcardAllowFrom(current)
      : current.some(isWildcard)
        ? current.filter((entry) => !isWildcard(entry))
        : undefined;
  return setLinqAccountPatch(cfg, accountId, {
    dmPolicy,
    ...(allowFrom ? { allowFrom } : {}),
  });
}

function linqDmPolicyKeys(cfg: OpenClawConfig, accountId?: string) {
  const id = accountId ?? resolveDefaultLinqAccountId(cfg);
  const prefix = isTopLevelAccount(cfg, id)
    ? "channels.linq"
    : `channels.linq.accounts.${accountKey(cfg, id)}`;
  return {
    policyKey: `${prefix}.dmPolicy`,
    allowFromKey: `${prefix}.allowFrom`,
  };
}

/** OpenClaw puts every direct message into one shared conversation unless told otherwise. */
async function promptSeparateConversations(
  cfg: OpenClawConfig,
  accountId: string,
  prompter: WizardPrompter,
): Promise<OpenClawConfig> {
  if (cfg.session?.dmScope) return cfg;
  await prompter.note(
    [
      "By default OpenClaw keeps all direct messages in one conversation.",
      "If several people text this number, the agent can repeat what one person said to another.",
      "Separate conversations apply to every OpenClaw channel, not only Linq.",
    ].join("\n"),
    "Direct message conversations",
  );
  const separate = await prompter.confirm({
    message: "Keep a separate conversation for each person?",
    initialValue: canSeveralPeopleMessage(
      resolveLinqAccountForStatus({ cfg, accountId }).config,
    ),
  });
  return {
    ...cfg,
    session: {
      ...cfg.session,
      dmScope: separate ? "per-account-channel-peer" : "main",
    },
  };
}

async function noteLinqTokenHelp(prompter: WizardPrompter): Promise<void> {
  await prompter.note(
    [
      "1) Sign up at linqapp.com",
      "2) Copy your API token from the dashboard",
      "3) Tip: you can also set LINQ_API_TOKEN in your env.",
    ].join("\n"),
    "Linq API token",
  );
}

async function noteLinqPhoneHelp(prompter: WizardPrompter): Promise<void> {
  await prompter.note(
    [
      "Your Linq phone number is shown in your linqapp.com dashboard.",
      "This is the number people will text to reach your agent.",
    ].join("\n"),
    "Linq phone number",
  );
}

async function selectLinqPhone(params: {
  prompter: WizardPrompter;
  token: string;
  existingPhone?: string;
}): Promise<string> {
  const { prompter, token, existingPhone } = params;
  let phoneNumbers: string[] = [];
  try {
    const probe = await probeLinq(token, 5000);
    phoneNumbers = probe.ok ? (probe.phoneNumbers ?? []) : [];
    if (!probe.ok && probe.error) {
      await prompter.note(
        `Could not list Linq phone numbers: ${probe.error}`,
        "Linq phone lookup",
      );
    }
  } catch (err) {
    await prompter.note(
      `Could not list Linq phone numbers: ${String(err)}`,
      "Linq phone lookup",
    );
  }

  if (phoneNumbers.length > 0) {
    return String(
      await prompter.select({
        message: "Linq sender phone number",
        initialValue:
          existingPhone && phoneNumbers.includes(existingPhone)
            ? existingPhone
            : phoneNumbers[0],
        options: phoneNumbers.map((phone) => ({ value: phone, label: phone })),
      }),
    );
  }

  await noteLinqPhoneHelp(prompter);
  return String(
    await prompter.text({
      message: "Linq phone number (E.164 format, e.g. +15551234567)",
      initialValue: existingPhone,
      validate: (value) =>
        /^\+[1-9]\d{6,14}$/u.test(value?.trim() ?? "")
          ? undefined
          : "Enter an E.164 phone number",
    }),
  ).trim();
}

const dmPolicy: ChannelOnboardingDmPolicy = {
  label: "Linq",
  channel,
  policyKey: "channels.linq.dmPolicy",
  allowFromKey: "channels.linq.allowFrom",
  resolveConfigKeys: linqDmPolicyKeys,
  getCurrent: (cfg, accountId) =>
    resolveLinqAccountForStatus({ cfg, accountId }).config.dmPolicy ??
    "pairing",
  setPolicy: setLinqDmPolicy,
};

export const linqOnboardingAdapter: ChannelOnboardingAdapter = {
  channel,
  getStatus: async ({ cfg }) => {
    const configured = listLinqAccountIds(cfg).some((accountId) =>
      Boolean(
        resolveLinqAccountForStatus({ cfg, accountId }).tokenSource !== "none",
      ),
    );
    return {
      channel,
      configured,
      statusLines: [`Linq: ${configured ? "configured" : "needs token"}`],
      selectionHint: configured
        ? "recommended · configured"
        : "recommended · iMessage blue bubbles",
      quickstartScore: configured ? 1 : 10,
    };
  },
  configure: async ({
    cfg,
    prompter,
    options,
    accountOverrides,
    shouldPromptAccountIds,
    forceAllowFrom,
  }) => {
    const beforePersistentEffect = (
      options as
        | (typeof options & { beforePersistentEffect?: () => Promise<void> })
        | undefined
    )?.beforePersistentEffect;
    const linqOverride = accountOverrides.linq?.trim();
    const defaultLinqAccountId = resolveDefaultLinqAccountId(cfg);
    let linqAccountId = linqOverride
      ? normalizeAccountId(linqOverride)
      : defaultLinqAccountId;
    if (shouldPromptAccountIds && !linqOverride) {
      linqAccountId = await promptAccountId({
        cfg,
        prompter,
        label: "Linq",
        currentId: linqAccountId,
        listAccountIds: listLinqAccountIds,
        defaultAccountId: defaultLinqAccountId,
      });
    }

    let next = cfg;
    const resolvedAccount = resolveLinqAccountForStatus({
      cfg: next,
      accountId: linqAccountId,
    });
    const allowEnv = linqAccountId === DEFAULT_ACCOUNT_ID;
    const hasConfigToken = Boolean(
      resolvedAccount.config.apiToken || resolvedAccount.config.tokenFile,
    );
    const tokenStep = await runSingleChannelSecretStep({
      cfg: next,
      prompter: {
        confirm: prompter.confirm,
        select: prompter.select,
        note: prompter.note,
        text: (params) =>
          prompter.text({
            ...params,
            ...(params.message === "Enter Linq API token"
              ? { sensitive: true }
              : {}),
          }),
      },
      providerHint: channel,
      credentialLabel: "Linq API token",
      secretInputMode: options?.secretInputMode,
      accountConfigured: Boolean(resolvedAccount.token) || hasConfigToken,
      hasConfigToken,
      allowEnv,
      envValue: allowEnv ? process.env.LINQ_API_TOKEN?.trim() : undefined,
      envPrompt: "LINQ_API_TOKEN detected. Use env var?",
      keepPrompt: "Linq token already configured. Keep it?",
      inputPrompt: "Enter Linq API token",
      preferredEnvVar: "LINQ_API_TOKEN",
      onMissingConfigured: async () => await noteLinqTokenHelp(prompter),
      applyUseEnv: (currentCfg) =>
        setLinqAccountPatch(
          clearLinqAccountFields(currentCfg, linqAccountId, [
            "apiToken",
            "tokenFile",
          ]),
          linqAccountId,
          { enabled: true },
        ),
      applySet: (currentCfg, value) => {
        const cleared = clearLinqAccountFields(currentCfg, linqAccountId, [
          "tokenFile",
        ]);
        return setLinqAccountPatch(cleared, linqAccountId, {
          enabled: true,
          apiToken: value,
        });
      },
    });
    next = tokenStep.cfg;

    // --- fromPhone ---
    const accountAfterToken = resolveLinqAccountForStatus({
      cfg: next,
      accountId: linqAccountId,
    });
    let tokenForSetup = tokenStep.resolvedValue ?? accountAfterToken.token;
    if (!tokenForSetup && accountAfterToken.config.apiToken) {
      const resolved = await resolveConfiguredSecretInputString({
        config: next,
        env: process.env,
        value: accountAfterToken.config.apiToken,
        path:
          linqAccountId === DEFAULT_ACCOUNT_ID
            ? "channels.linq.apiToken"
            : `channels.linq.accounts.${linqAccountId}.apiToken`,
      });
      tokenForSetup = resolved.value ?? "";
      if (!tokenForSetup)
        throw new Error(
          "Linq setup cannot resolve the selected API token reference",
        );
    }
    // A new named account inherits top-level settings, but the top-level webhook is not its own.
    const own = resolveOwnLinqConfig(next, linqAccountId);
    const previousFromPhone = own.fromPhone?.trim() || undefined;
    const fromPhone = await selectLinqPhone({
      prompter,
      token: tokenForSetup,
      existingPhone: previousFromPhone,
    });

    next = setLinqAccountPatch(next, linqAccountId, { fromPhone });

    // --- Public webhook ingress ---
    const webhookResult = await configureLinqWebhookOnboarding({
      prompter,
      token: tokenForSetup,
      fromPhone,
      previousFromPhone,
      existingWebhookUrl: own.webhookUrl,
      existingWebhookPath:
        own.webhookPath ??
        (linqAccountId === DEFAULT_ACCOUNT_ID
          ? undefined
          : `${DEFAULT_LINQ_WEBHOOK_PATH}-${linqAccountId}`),
      hasWebhookSecret: Boolean(own.webhookSecret),
      gatewayPort: resolveGatewayPort(next),
      beforePersistentEffect,
    });
    if (webhookResult.mode === "inbound") {
      next = setLinqAccountPatch(next, linqAccountId, {
        inboundEnabled: true,
        webhookUrl: webhookResult.webhookUrl,
        webhookPath: webhookResult.webhookPath,
        ...(webhookResult.signingSecret
          ? { webhookSecret: webhookResult.signingSecret }
          : {}),
      });
      if (webhookResult.clearSigningSecret) {
        next = clearLinqAccountFields(next, linqAccountId, ["webhookSecret"]);
      }
    } else if (webhookResult.mode === "outbound-only") {
      next = setLinqAccountPatch(next, linqAccountId, {
        inboundEnabled: false,
        webhookPath: webhookResult.webhookPath,
      });
      next = clearLinqAccountFields(next, linqAccountId, [
        "webhookUrl",
        "webhookSecret",
      ]);
    } else if (previousFromPhone) {
      // The old number's webhook is still active, so keep the settings that belong to it.
      next = setLinqAccountPatch(next, linqAccountId, {
        fromPhone: previousFromPhone,
      });
    }

    if (
      !resolveLinqAccountForStatus({ cfg: next, accountId: linqAccountId })
        .config.dmPolicy
    ) {
      next = setLinqAccountPatch(next, linqAccountId, { dmPolicy: "pairing" });
    }
    if (webhookResult.mode === "inbound") {
      next = await promptSeparateConversations(next, linqAccountId, prompter);
    }

    return { cfg: next, accountId: linqAccountId };
  },
  dmPolicy,
  disable: (cfg) => ({
    ...cfg,
    channels: {
      ...cfg.channels,
      linq: { ...cfg.channels?.linq, enabled: false },
    },
  }),
};
