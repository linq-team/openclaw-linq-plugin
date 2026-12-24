import { createHash } from "node:crypto";
import {
  resolveChannelImplicitMentions,
  type ChannelIngressContextBinding,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import { createChannelPairingChallengeIssuer } from "openclaw/plugin-sdk/channel-pairing";
import type {
  OpenClawConfig,
  PluginRuntime,
} from "openclaw/plugin-sdk/channel-core";
import type { ResolvedLinqAccount } from "./accounts.js";
import type { LinqGroupGate } from "./group.js";
import { sendMessageLinq } from "./send.js";

const CHANNEL_ID = "linq";

export type LinqChannelRuntime = Pick<
  PluginRuntime["channel"],
  "inbound" | "pairing" | "reply" | "routing" | "session" | "text"
>;

type LinqLog = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
};

export function normalizeLinqSender(value: string): string {
  const trimmed = value.trim();
  const phone = trimmed.replace(/[\s().-]/gu, "");
  // iMessage email punctuation is significant; never alias it to another identity.
  return /^\+[1-9]\d{6,14}$/u.test(phone) ? phone : trimmed.toLowerCase();
}

const isWildcard = (entry: string | number) => String(entry).trim() === "*";

export async function authorizeLinqSender(params: {
  cfg: OpenClawConfig;
  account: ResolvedLinqAccount;
  channelRuntime: LinqChannelRuntime;
  sender: string;
  text?: string;
  contextBinding?: ChannelIngressContextBinding;
  /** Present only for group chats. */
  group?: LinqGroupGate & { chatId: string };
}) {
  const { group } = params;
  const dmPolicy = params.account.config.dmPolicy ?? "pairing";
  const configuredAllowFrom = params.account.config.allowFrom ?? [];
  // Linq historically treated dmPolicy=open as unconditional access.
  const allowFrom =
    dmPolicy === "open" && !group
      ? [...configuredAllowFrom, "*"]
      : configuredAllowFrom;
  const namedAllowFrom = configuredAllowFrom.filter(
    (entry) => !isWildcard(entry),
  );
  // Opening direct messages to anyone does not open groups; that takes a group setting.
  const groupAllowFrom = params.account.config.groupAllowFrom ?? namedAllowFrom;
  const openGroup = groupAllowFrom.some(isWildcard);
  return await params.channelRuntime.inbound.ingress.resolveStable({
    channelId: CHANNEL_ID,
    accountId: params.account.accountId,
    cfg: params.cfg,
    identity: {
      key: "phone",
      entryIdPrefix: "linq-entry",
      normalize: normalizeLinqSender,
    },
    readStoreAllowFrom: async () =>
      await params.channelRuntime.pairing.readAllowFromStore({
        channel: CHANNEL_ID,
        accountId: params.account.accountId,
      }),
    subject: { stableId: params.sender },
    conversation: group
      ? { kind: "group", id: group.chatId }
      : { kind: "direct", id: params.sender },
    event: { mayPair: !group },
    dmPolicy,
    ...(group
      ? {
          groupPolicy:
            openGroup && group.policy === "allowlist" ? "open" : group.policy,
          groupAllowFrom: groupAllowFrom.filter((entry) => !isWildcard(entry)),
          mentionFacts: group.mentionFacts,
          policy: {
            groupAllowFromFallbackToAllowFrom: false,
            activation: {
              requireMention: group.requireMention,
              allowTextCommands: true,
              implicitMentions: resolveChannelImplicitMentions({
                cfg: params.cfg,
                channel: CHANNEL_ID,
                accountId: params.account.accountId,
              }),
            },
          },
        }
      : {}),
    contextBinding: params.contextBinding,
    command: {
      requested: true,
      // Blocks commands from members of an open group who may chat but not control the agent.
      ...(group ? { allowTextCommands: true } : {}),
      // Letting anyone chat must not let anyone run commands, so those need a named sender.
      ...(allowFrom.some(isWildcard)
        ? { commandOwnerAllowFrom: namedAllowFrom }
        : {}),
      hasControlCommand: params.channelRuntime.text.hasControlCommand(
        params.text ?? "",
        params.cfg,
      ),
    },
    allowFrom,
  });
}

/** Senders whose pairing code never reached them; OpenClaw only sends a code once. */
const undeliveredChallenges = new Set<string>();

export async function issueLinqPairingChallenge(params: {
  account: ResolvedLinqAccount;
  channelRuntime: LinqChannelRuntime;
  sender: string;
  chatId: string;
  log?: LinqLog;
}): Promise<void> {
  const senderKey = JSON.stringify([params.account.accountId, params.sender]);
  // OpenClaw 2026.7.1+ forwards accountId to pairing hooks; older hosts ignore it.
  const pairingIssuerOptions: Parameters<
    typeof createChannelPairingChallengeIssuer
  >[0] & {
    accountId: string;
  } = {
    channel: CHANNEL_ID,
    accountId: params.account.accountId,
    upsertPairingRequest: async (input) => {
      const request =
        await params.channelRuntime.pairing.upsertPairingRequest({
          channel: CHANNEL_ID,
          accountId: params.account.accountId,
          ...input,
        });
      // No code means OpenClaw's limit on open requests was reached.
      return request.code && undeliveredChallenges.has(senderKey)
        ? { ...request, created: true }
        : request;
    },
  };
  const issueChallenge =
    createChannelPairingChallengeIssuer(pairingIssuerOptions);

  await issueChallenge({
    senderId: params.sender,
    senderIdLine: `Your phone number: ${params.sender}`,
    meta: { sender: params.sender, chatId: params.chatId },
    sendPairingReply: async (text) => {
      await sendMessageLinq(`linq:chat:${params.chatId}`, text, {
        account: params.account,
        idempotencyKey:
          "pairing:" + createHash("sha256").update(text).digest("hex"),
      });
      undeliveredChallenges.delete(senderKey);
    },
    onCreated: () => {
      params.log?.info?.(`linq pairing request created for ${params.sender}`);
    },
    onReplyError: (err) => {
      undeliveredChallenges.add(senderKey);
      params.log?.warn?.(
        `linq pairing reply failed for ${params.sender}: ${String(err)}`,
      );
    },
  });
}
