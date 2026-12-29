import {
  buildMentionRegexes,
  matchesMentionWithExplicit,
  type InboundMentionFacts,
} from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  resolveChannelGroupRequireMention,
} from "openclaw/plugin-sdk/channel-policy";
import {
  createChannelHistoryWindow,
  type HistoryEntry,
} from "openclaw/plugin-sdk/reply-history";
import type { ResolvedLinqAccount } from "./accounts.js";
import type { LinqMessagePart, LinqMessageReceivedData } from "./types.js";

export type LinqGroupPolicy = "open" | "allowlist" | "disabled";
export type LinqGroupGate = {
  policy: LinqGroupPolicy;
  requireMention: boolean;
  mentionFacts: InboundMentionFacts;
};

// OpenClaw shows the agent at most the last 20 waiting messages.
const DEFAULT_HISTORY_LIMIT = 20;

/** Unanswered group messages, kept until the agent next replies. Lost on restart by design. */
export const linqGroupHistory = new Map<string, HistoryEntry[]>();
const historyWindow = createChannelHistoryWindow({
  historyMap: linqGroupHistory,
});
export const recordLinqGroupHistory = historyWindow.record;

/**
 * Returns the waiting messages for one turn. Call `consume` once the agent has them. The host's
 * own cleanup runs when a turn ends, which would also discard messages that arrived while the
 * agent was answering.
 */
export function readLinqGroupHistory(params: {
  historyKey: string;
  limit: number;
}): { entries: HistoryEntry[] | undefined; consume: () => void } {
  const { historyKey } = params;
  const seen = new Set(linqGroupHistory.get(historyKey));
  return {
    entries: historyWindow.buildInboundHistory(params),
    consume: () => {
      const left = (linqGroupHistory.get(historyKey) ?? []).filter(
        (entry) => !seen.has(entry),
      );
      if (left.length) linqGroupHistory.set(historyKey, left);
      else linqGroupHistory.delete(historyKey);
    },
  };
}

export const linqGroupHistoryKey = (accountId: string, chatId: string) =>
  JSON.stringify([accountId, chatId]);

export function resolveLinqGroupPolicy(
  cfg: OpenClawConfig,
  account: ResolvedLinqAccount,
): LinqGroupPolicy {
  return (
    account.config.groupPolicy ??
    cfg.channels?.defaults?.groupPolicy ??
    "allowlist"
  );
}

export function resolveLinqGroupHistoryLimit(
  cfg: OpenClawConfig,
  account: ResolvedLinqAccount,
): number {
  return (
    account.config.historyLimit ??
    cfg.messages?.groupChat?.historyLimit ??
    DEFAULT_HISTORY_LIMIT
  );
}

/** Checks the group itself; the host ingress resolver checks the sender. */
export function isLinqGroupAllowed(params: {
  cfg: OpenClawConfig;
  account: ResolvedLinqAccount;
  chatId: string;
}): boolean {
  if (resolveLinqGroupPolicy(params.cfg, params.account) === "disabled")
    return false;
  // An empty list allows no group. The host's own helper would read it as "no list".
  const { groups } = params.account.config;
  return (
    !groups ||
    Object.hasOwn(groups, params.chatId) ||
    Object.hasOwn(groups, "*")
  );
}

/** Message text without this line's own mention, so "Bot /status" is still a command. */
export function stripOwnLinqMentions(parts: LinqMessagePart[]): string {
  return parts
    .flatMap((part) => {
      if (part?.type !== "text" || typeof part.value !== "string") return [];
      const ranges = (part.mentions ?? [])
        .filter((mention) => mention?.is_me && Array.isArray(mention.range))
        .map((mention) => mention.range)
        .toSorted((a, b) => b[0] - a[0]);
      return ranges
        .reduce(
          (text, [start, end]) => text.slice(0, start) + text.slice(end),
          part.value,
        )
        .trim();
    })
    .filter(Boolean)
    .join("\n");
}

export function resolveLinqGroupGate(params: {
  cfg: OpenClawConfig;
  account: ResolvedLinqAccount;
  agentId: string;
  message: LinqMessageReceivedData;
  text: string;
  /** Per-session `/activation` choice, which overrides the configured default. */
  activation?: "mention" | "always";
}): LinqGroupGate {
  const { cfg, account, message } = params;
  const mentions = message.message.parts.flatMap((part) =>
    part?.type === "text" ? (part.mentions ?? []) : [],
  );
  const wasMentioned = matchesMentionWithExplicit({
    text: params.text,
    mentionRegexes: buildMentionRegexes(cfg, params.agentId),
    explicit: {
      hasAnyMention: mentions.length > 0,
      isExplicitlyMentioned: mentions.some((mention) => mention?.is_me),
      // SMS and RCS senders cannot mark a mention, so only iMessage is conclusive.
      canResolveExplicit: message.service === "iMessage",
    },
  });
  const requireMention = resolveChannelGroupRequireMention({
    cfg,
    channel: "linq",
    accountId: account.accountId,
    groupId: message.chat_id,
    requireMentionOverride:
      params.activation && params.activation === "mention",
    overrideOrder: "before-config",
  });
  return {
    policy: resolveLinqGroupPolicy(cfg, account),
    requireMention,
    mentionFacts: {
      canDetectMention: true,
      wasMentioned,
      hasAnyMention: mentions.length > 0,
      implicitMentionKinds: [],
    },
  };
}
