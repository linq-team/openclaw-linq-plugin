import {
  jsonResult,
  readReactionParams,
  readStringParam,
  resolveReactionMessageId,
} from "openclaw/plugin-sdk/channel-actions";
import type { ChannelPlugin } from "openclaw/plugin-sdk/core";
import type {
  OpenClawConfig,
  PluginRuntime,
} from "openclaw/plugin-sdk/channel-core";
import {
  listLinqAccountIds,
  listLinqNumbers,
  resolveLinqAccount,
  resolveLinqAccountForStatus,
  type ResolvedLinqAccount,
} from "./accounts.js";
import { isLinqGroupAllowed, resolveLinqGroupPolicy } from "./group.js";
import { authorizeLinqSender, normalizeLinqSender } from "./ingress.js";
import { readLinq, sendReactionLinq, type LinqReaction } from "./send.js";
import { parseLinqTarget } from "./targets.js";

const TAPBACKS = {
  love: "❤️",
  like: "👍",
  dislike: "👎",
  laugh: "😂",
  emphasize: "‼️",
  question: "❓",
} as const;
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;
const MAX_EMOJI_LENGTH = 32;
// A reaction is not worth holding up the messages that follow it in the chat.
const MAX_ATTEMPTS = 2;
const PREVIEW_LENGTH = 100;

const isEmoji = (value: string) =>
  value.length <= MAX_EMOJI_LENGTH && EMOJI.test(value) && !/\s/u.test(value);
/** The same emoji can come with or without the character that asks for its color version. */
const bare = (emoji: string) => emoji.replaceAll("\uFE0F", "");

export function toLinqReaction(emoji: string): LinqReaction {
  const value = emoji.trim();
  for (const [type, tapback] of Object.entries(TAPBACKS))
    if (value.toLowerCase() === type || bare(value) === bare(tapback))
      return { type };
  if (!isEmoji(value))
    throw new Error(
      `Linq reactions need one emoji, or one of: ${Object.keys(TAPBACKS).join(", ")}`,
    );
  return { type: "custom", custom_emoji: value };
}

export type LinqReactionEvent = {
  operation: "added" | "removed";
  chatId: string;
  messageId: string;
  from: string;
  emoji: string;
  isFromMe: boolean;
};

export function normalizeLinqReactionEvent(event: {
  event_type: string;
  data: unknown;
}): LinqReactionEvent | null {
  const operation = {
    "reaction.added": "added",
    "reaction.removed": "removed",
  }[event.event_type] as LinqReactionEvent["operation"] | undefined;
  if (!operation || !event.data || typeof event.data !== "object") return null;
  const data = event.data as Record<string, unknown>;
  const from = (data.from_handle as { handle?: unknown } | null | undefined)
    ?.handle;
  if (
    typeof data.chat_id !== "string" ||
    typeof data.message_id !== "string" ||
    typeof data.reaction_type !== "string" ||
    typeof from !== "string"
  )
    return null;
  const custom = data.custom_emoji;
  return {
    operation,
    chatId: data.chat_id,
    messageId: data.message_id,
    from,
    emoji:
      TAPBACKS[data.reaction_type as keyof typeof TAPBACKS] ??
      (typeof custom === "string" && isEmoji(custom) ? custom : "an image"),
    isFromMe: data.is_from_me !== false,
  };
}

type LinqHandle = { handle?: unknown; is_me?: unknown };

/** Tells the agent, with its next turn, that someone reacted to one of its messages. */
export async function dispatchLinqReaction(params: {
  cfg: OpenClawConfig;
  account: ResolvedLinqAccount;
  reaction: LinqReactionEvent;
  runtime: Pick<PluginRuntime, "channel" | "system">;
  abortSignal?: AbortSignal;
  /** Failed deliveries of this event before the current one. */
  previousAttempts?: number;
  log?: { info?: (message: string) => void; warn?: (message: string) => void };
}): Promise<void> {
  const { cfg, account, reaction, runtime } = params;
  const sender = normalizeLinqSender(reaction.from);
  if (reaction.isFromMe || !account.enabled || !account.fromPhone || !sender)
    return;
  const read = (path: string) =>
    readLinq(path, account.token, params.abortSignal);
  try {
    // Unlike a message, a reaction does not say whether its chat is a group.
    const chat = await read("/chats/" + encodeURIComponent(reaction.chatId));
    const isGroup = chat?.is_group;
    const isOwnLine = (chat?.handles as LinqHandle[] | undefined)?.some(
      ({ handle, is_me }) => is_me === true && handle === account.fromPhone,
    );
    if (typeof isGroup !== "boolean" || !isOwnLine) return;
    if (
      isGroup &&
      (listLinqNumbers(cfg).has(sender) ||
        !isLinqGroupAllowed({ cfg, account, chatId: reaction.chatId }))
    )
      return;
    const authorization = await authorizeLinqSender({
      cfg,
      account,
      channelRuntime: runtime.channel,
      sender,
      ...(isGroup
        ? {
            group: {
              chatId: reaction.chatId,
              policy: resolveLinqGroupPolicy(cfg, account),
              requireMention: false,
              mentionFacts: { canDetectMention: true, wasMentioned: false },
            },
          }
        : {}),
    });
    if (!authorization.senderAccess.allowed) return;
    const message = await read(
      "/messages/" + encodeURIComponent(reaction.messageId),
    );
    if (message?.is_from_me !== true || message.chat_id !== reaction.chatId)
      return;
    const route = runtime.channel.routing.resolveAgentRoute({
      cfg,
      channel: "linq",
      accountId: account.accountId,
      peer: isGroup
        ? { kind: "group", id: reaction.chatId }
        : { kind: "direct", id: sender },
    });
    const text = ((message.parts ?? []) as { value?: unknown }[])
      .flatMap(({ value }) => (typeof value === "string" ? [value] : []))
      .join(" ")
      .replace(/\s+/gu, " ")
      .trim();
    const preview = [...text].slice(0, PREVIEW_LENGTH).join("");
    runtime.system.enqueueSystemEvent(
      `Linq reaction ${reaction.operation}: ${reaction.emoji} by ${sender} on your message` +
        (preview ? ` ${JSON.stringify(preview)}` : "") +
        ` [message_id: ${reaction.messageId}]`,
      {
        sessionKey: route.sessionKey,
        contextKey: `linq:reaction:${reaction.operation}:${reaction.messageId}:${sender}:${reaction.emoji}`,
      },
    );
  } catch (error) {
    params.abortSignal?.throwIfAborted();
    if ((params.previousAttempts ?? 0) + 1 < MAX_ATTEMPTS) throw error;
    params.log?.warn?.(
      `linq: could not look up the message that a reaction in ${reaction.chatId} is about; ignoring the reaction`,
    );
  }
}

/** Refuses a message of another chat, so that a reaction stays in the conversation it is meant for. */
async function readTargetMessage(
  account: ResolvedLinqAccount,
  messageId: string,
  to: string,
) {
  const message = await readLinq(
    "/messages/" + encodeURIComponent(messageId),
    account.token,
  );
  const target = parseLinqTarget(to, account.accountId);
  let inTarget = false;
  if (typeof message?.chat_id === "string") {
    if (target.kind !== "phone") inTarget = message.chat_id === target.chatId;
    else {
      const chat = await readLinq(
        "/chats/" + encodeURIComponent(message.chat_id),
        account.token,
      );
      inTarget =
        chat?.is_group === false &&
        (chat.handles as LinqHandle[]).some(
          ({ handle, is_me }) => !is_me && handle === target.phone,
        );
    }
  }
  if (!message || !inTarget)
    throw new Error("Linq has no such message in this conversation");
  return message;
}

export const linqMessageActions: NonNullable<ChannelPlugin["actions"]> = {
  describeMessageTool: ({ cfg, accountId }) => {
    const usable = (accountId ? [accountId] : listLinqAccountIds(cfg)).some(
      (id) => {
        const account = resolveLinqAccountForStatus({ cfg, accountId: id });
        return account.enabled && account.tokenSource !== "none";
      },
    );
    return usable ? { actions: ["react"] } : null;
  },
  handleAction: async ({
    action,
    cfg,
    params,
    accountId,
    toolContext,
    dryRun,
  }) => {
    if (action !== "react")
      throw new Error(`Linq does not support the action ${action}`);
    const account = resolveLinqAccount({ cfg, accountId });
    if (!account.enabled || !account.token)
      throw new Error("Linq account is disabled or API token is missing");
    const { emoji, remove, isEmpty } = readReactionParams(params, {
      removeErrorMessage: "Emoji is required to remove a Linq reaction.",
    });
    const reaction = isEmpty ? undefined : toLinqReaction(emoji);
    const messageId = resolveReactionMessageId({ args: params, toolContext });
    if (messageId === undefined)
      throw new Error("messageId is required to react to a Linq message");
    const to =
      readStringParam(params, "to") ??
      toolContext?.currentMessagingTarget ??
      toolContext?.currentChannelId;
    if (!to) throw new Error("Linq reactions need the chat of the message");
    const message = await readTargetMessage(account, String(messageId), to);
    if (dryRun) return jsonResult({ ok: true, dryRun: true });
    if (reaction) {
      await sendReactionLinq(
        String(messageId),
        { operation: remove ? "remove" : "add", ...reaction },
        account.token,
      );
      return jsonResult(
        remove ? { ok: true, removed: emoji } : { ok: true, added: emoji },
      );
    }
    // An empty emoji takes back whatever this line put on the message.
    type OwnReaction = LinqReaction & { is_me?: unknown };
    const own = (
      (message.parts ?? []) as { reactions?: OwnReaction[] | null }[]
    ).flatMap(({ reactions }, part_index) =>
      (reactions ?? [])
        // Linq cannot take a sticker back.
        .filter(({ is_me, type }) => is_me === true && type !== "sticker")
        .map(({ type, custom_emoji }) => ({
          type,
          part_index,
          ...(custom_emoji ? { custom_emoji } : {}),
        })),
    );
    for (const each of own)
      await sendReactionLinq(
        String(messageId),
        { operation: "remove", ...each },
        account.token,
      );
    return jsonResult({ ok: true, removed: own.length });
  },
};
