import { readFileSync } from "node:fs";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  DEFAULT_ACCOUNT_ID,
  normalizeAccountId,
} from "openclaw/plugin-sdk/core";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import type { LinqAccountConfig } from "./types.js";

export type ResolvedLinqAccount = {
  accountId: string;
  enabled: boolean;
  name?: string;
  token: string;
  tokenSource: "config" | "env" | "file" | "secretRef" | "none";
  webhookSecret: string;
  webhookSecretSource: "config" | "file" | "env" | "secretRef" | "none";
  fromPhone?: string;
  config: LinqAccountConfig;
};

function listConfiguredAccountIds(cfg: OpenClawConfig): string[] {
  const accounts = (cfg.channels as Record<string, unknown> | undefined)
    ?.linq as LinqAccountConfig | undefined;
  if (!accounts?.accounts || typeof accounts.accounts !== "object") {
    return [];
  }
  return Object.keys(accounts.accounts).filter(Boolean);
}

/** The key as written in the config; OpenClaw lowercases account ids everywhere else. */
export function findLinqAccountKey(
  cfg: OpenClawConfig,
  accountId: string,
): string | undefined {
  const keys = listConfiguredAccountIds(cfg);
  return keys.includes(accountId)
    ? accountId
    : keys.find((key) => normalizeAccountId(key) === accountId);
}

/** Adding named accounts must not silently switch off a number configured at the top level. */
export function isBaseLinqAccountActive(cfg: OpenClawConfig): boolean {
  const base = cfg.channels?.linq as LinqAccountConfig | undefined;
  const named = Object.values(base?.accounts ?? {});
  if (!named.length) return true;
  if (findLinqAccountKey(cfg, DEFAULT_ACCOUNT_ID)) return false;
  return Boolean(
    base?.fromPhone &&
      (base.apiToken || base.tokenFile || process.env.LINQ_API_TOKEN?.trim()) &&
      // An account without its own number is using the top-level one.
      named.every(
        (account) => account?.fromPhone && account.fromPhone !== base.fromPhone,
      ),
  );
}

export function listLinqAccountIds(cfg: OpenClawConfig): string[] {
  const ids = new Set(
    listConfiguredAccountIds(cfg).map((id) => normalizeAccountId(id)),
  );
  if (isBaseLinqAccountActive(cfg)) ids.add(DEFAULT_ACCOUNT_ID);
  return [...ids].toSorted((a, b) => a.localeCompare(b));
}

export function resolveDefaultLinqAccountId(cfg: OpenClawConfig): string {
  const linqSection = (cfg.channels as Record<string, unknown> | undefined)
    ?.linq as LinqAccountConfig | undefined;
  const configured = linqSection?.defaultAccount?.trim();
  if (configured) {
    const id = normalizeAccountId(configured);
    if (!listLinqAccountIds(cfg).includes(id))
      throw new Error("Linq defaultAccount must name a configured account");
    return id;
  }
  const ids = listLinqAccountIds(cfg);
  if (ids.includes(DEFAULT_ACCOUNT_ID)) {
    return DEFAULT_ACCOUNT_ID;
  }
  return ids[0] ?? DEFAULT_ACCOUNT_ID;
}

function resolveAccountConfig(
  cfg: OpenClawConfig,
  accountId: string,
): LinqAccountConfig | undefined {
  const linqSection = (cfg.channels as Record<string, unknown> | undefined)
    ?.linq as LinqAccountConfig | undefined;
  if (!linqSection?.accounts || typeof linqSection.accounts !== "object") {
    return undefined;
  }
  const key = findLinqAccountKey(cfg, accountId);
  return key === undefined ? undefined : linqSection.accounts[key];
}

/** The settings written for this account itself, without anything inherited from the top level. */
export function resolveOwnLinqConfig(
  cfg: OpenClawConfig,
  accountId: string,
): LinqAccountConfig {
  const own = resolveAccountConfig(cfg, accountId);
  if (own || accountId !== DEFAULT_ACCOUNT_ID) return own ?? {};
  return (cfg.channels?.linq as LinqAccountConfig | undefined) ?? {};
}

/** Whether more than one person can already reach this account by direct message. */
export function canSeveralPeopleMessage(config: LinqAccountConfig): boolean {
  if (config.dmPolicy === "disabled") return false;
  const allowFrom = (config.allowFrom ?? []).map((entry) =>
    String(entry).trim(),
  );
  return (
    config.dmPolicy === "open" ||
    allowFrom.includes("*") ||
    new Set(allowFrom).size > 1
  );
}

function mergeLinqAccountConfig(
  cfg: OpenClawConfig,
  accountId: string,
): LinqAccountConfig {
  const linqSection = (cfg.channels as Record<string, unknown> | undefined)
    ?.linq as (LinqAccountConfig & { accounts?: unknown }) | undefined;
  const { accounts: _ignored, ...base } = linqSection ?? {};
  const account = resolveAccountConfig(cfg, accountId) ?? {};
  // Explicit account credentials select a source, not a blend with the base account.
  if (account.apiToken !== undefined || account.tokenFile !== undefined) {
    delete base.apiToken;
    delete base.tokenFile;
  }
  // Opening the top-level number to everyone must not open an account with its own policy.
  if (account.dmPolicy !== undefined && account.dmPolicy !== "open")
    base.allowFrom = base.allowFrom?.filter(
      (entry) => String(entry).trim() !== "*",
    );
  if (account.groupPolicy !== undefined && account.groupPolicy !== "open") {
    const named = base.groupAllowFrom?.filter(
      (entry) => String(entry).trim() !== "*",
    );
    base.groupAllowFrom = named?.length ? named : undefined;
  }
  return { ...base, ...account };
}

/** Every number this plugin answers on. */
export function listLinqNumbers(cfg: OpenClawConfig): Set<string> {
  const base = cfg.channels?.linq as LinqAccountConfig | undefined;
  return new Set(
    [base, ...Object.values(base?.accounts ?? {})].flatMap((account) =>
      account?.fromPhone ? [account.fromPhone] : [],
    ),
  );
}

function resolveToken(
  merged: LinqAccountConfig,
  accountId: string,
):
  | { token: string; source: "config" | "env" | "file" | "secretRef" }
  | { token: ""; source: "none" } {
  const apiTokenPath =
    accountId === DEFAULT_ACCOUNT_ID
      ? "channels.linq.apiToken"
      : `channels.linq.accounts.${accountId}.apiToken`;
  const resolvedInput = normalizeResolvedSecretInputString({
    value: merged.apiToken,
    path: apiTokenPath,
  });
  if (resolvedInput?.trim()) {
    return { token: resolvedInput.trim(), source: "config" };
  }
  if (merged.tokenFile?.trim()) {
    try {
      const content = readFileSync(merged.tokenFile.trim(), "utf8").trim();
      if (content) {
        return { token: content, source: "file" };
      }
    } catch {
      throw new Error("Linq tokenFile could not be read");
    }
    throw new Error("Linq tokenFile is empty");
  }
  const envToken =
    accountId === DEFAULT_ACCOUNT_ID
      ? process.env.LINQ_API_TOKEN?.trim()
      : undefined;
  return envToken
    ? { token: envToken, source: "env" }
    : { token: "", source: "none" };
}

function resolveWebhookSecret(
  accountId: string,
  merged: LinqAccountConfig,
):
  | { secret: string; source: "config" | "env" | "file" | "secretRef" }
  | { secret: ""; source: "none" } {
  if (merged.inboundEnabled === false) return { secret: "", source: "none" };
  const webhookSecretPath =
    accountId === DEFAULT_ACCOUNT_ID
      ? "channels.linq.webhookSecret"
      : `channels.linq.accounts.${accountId}.webhookSecret`;
  const resolvedInput = normalizeResolvedSecretInputString({
    value: merged.webhookSecret,
    path: webhookSecretPath,
  });
  if (resolvedInput?.trim()) {
    return { secret: resolvedInput.trim(), source: "config" };
  }
  return { secret: "", source: "none" };
}

export function resolveLinqAccount(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): ResolvedLinqAccount {
  const accountId = normalizeAccountId(
    params.accountId ?? resolveDefaultLinqAccountId(params.cfg),
  );
  const linqSection = (
    params.cfg.channels as Record<string, unknown> | undefined
  )?.linq as LinqAccountConfig | undefined;
  const baseEnabled = linqSection?.enabled !== false;
  const merged = mergeLinqAccountConfig(params.cfg, accountId);
  const accountEnabled = merged.enabled !== false;
  const { token, source } = resolveToken(merged, accountId);
  const webhookSecret = resolveWebhookSecret(accountId, merged);
  return {
    accountId,
    enabled: baseEnabled && accountEnabled,
    name: merged.name?.trim() || undefined,
    token,
    tokenSource: source,
    webhookSecret: webhookSecret.secret,
    webhookSecretSource: webhookSecret.source,
    fromPhone: merged.fromPhone?.trim() || undefined,
    config: merged,
  };
}

function isUnresolvedSecretRefError(err: unknown): boolean {
  return err instanceof Error && /SecretRef/.test(err.message);
}

function resolveTokenForStatus(
  merged: LinqAccountConfig,
  accountId: string,
): ReturnType<typeof resolveToken> {
  try {
    return resolveToken(merged, accountId);
  } catch (err) {
    if (isUnresolvedSecretRefError(err)) {
      return { token: "", source: "secretRef" };
    }
    // Status must stay readable when the token file is missing; sending still fails.
    if (merged.tokenFile) return { token: "", source: "none" };
    throw err;
  }
}

function resolveWebhookSecretForStatus(
  accountId: string,
  merged: LinqAccountConfig,
): ReturnType<typeof resolveWebhookSecret> {
  try {
    return resolveWebhookSecret(accountId, merged);
  } catch (err) {
    if (isUnresolvedSecretRefError(err)) {
      return { secret: "", source: "secretRef" };
    }
    throw err;
  }
}

export function resolveLinqAccountForStatus(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): ResolvedLinqAccount {
  const accountId = normalizeAccountId(
    params.accountId ?? resolveDefaultLinqAccountId(params.cfg),
  );
  const linqSection = (
    params.cfg.channels as Record<string, unknown> | undefined
  )?.linq as LinqAccountConfig | undefined;
  const baseEnabled = linqSection?.enabled !== false;
  const merged = mergeLinqAccountConfig(params.cfg, accountId);
  const accountEnabled = merged.enabled !== false;
  const { token, source } = resolveTokenForStatus(merged, accountId);
  const webhookSecret = resolveWebhookSecretForStatus(accountId, merged);
  return {
    accountId,
    enabled: baseEnabled && accountEnabled,
    name: merged.name?.trim() || undefined,
    token,
    tokenSource: source,
    webhookSecret: webhookSecret.secret,
    webhookSecretSource: webhookSecret.source,
    fromPhone: merged.fromPhone?.trim() || undefined,
    config: merged,
  };
}
