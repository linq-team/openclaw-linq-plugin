import { existsSync } from "node:fs";
import {
  bindIngressLifecycleToReplyOptions,
  type ChannelIngressMonitorLifecycle,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import {
  getAgentScopedMediaLocalRoots,
  MediaFetchError,
  saveRemoteMedia,
} from "openclaw/plugin-sdk/media-runtime";
import { resolveChannelImplicitMentions } from "openclaw/plugin-sdk/channel-ingress-runtime";
import { listLinqNumbers, type ResolvedLinqAccount } from "./accounts.js";
import {
  isLinqGroupAllowed,
  linqGroupHistoryKey,
  readLinqGroupHistory,
  recordLinqGroupHistory,
  resolveLinqGroupGate,
  resolveLinqGroupHistoryLimit,
  stripOwnLinqMentions,
} from "./group.js";
import {
  authorizeLinqSender,
  normalizeLinqSender,
  issueLinqPairingChallenge,
  type LinqChannelRuntime,
} from "./ingress.js";
import {
  getAttachmentUrlLinq,
  hasJoinedThreadLinq,
  markAsReadLinq,
  sendMessageLinq,
  startTypingLinq,
  stopTypingLinq,
} from "./send.js";
import type {
  LinqMediaPart,
  LinqMessageReceivedData,
} from "./types.js";

const CHANNEL_ID = "linq";
// A retrying event blocks every later message in its chat, so give up after about 30 seconds of backoff.
const MAX_ATTEMPTS = 6;
const MEDIA_UNAVAILABLE = "[attachment could not be downloaded]";

type LinqInboundMedia = { id?: string; url: string; mimeType: string };
type StagedMedia = { path: string; contentType: string };

// Attachments already saved for a message that is still being retried, so that one failing
// attachment does not make the others download again.
const stagedByMessage = new Map<string, Map<number, StagedMedia>>();
const MAX_STAGED_MESSAGES = 100;

function stagedMediaFor(key: string): Map<number, StagedMedia> {
  const existing = stagedByMessage.get(key);
  if (existing) return existing;
  const created = new Map<number, StagedMedia>();
  stagedByMessage.set(key, created);
  if (stagedByMessage.size > MAX_STAGED_MESSAGES)
    stagedByMessage.delete(stagedByMessage.keys().next().value!);
  return created;
}

type LinqLog = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
};

export function extractLinqText(
  parts: Array<{ type: string; value?: string }>,
): string {
  const lines: string[] = [];
  for (const part of parts) {
    if (typeof part?.value !== "string") continue;
    if (part.type === "text") lines.push(part.value);
    else if (
      part.type === "link" &&
      !parts.some(
        (other) => other?.type === "text" && other.value?.includes(part.value!),
      )
    )
      lines.push(part.value);
  }
  return lines.join("\n");
}

function extractLinqMedia(
  parts: Array<{ type: string; id?: string; url?: string; mime_type?: string }>,
): LinqInboundMedia[] {
  return parts
    .filter(
      (part): part is LinqMediaPart & { url: string; mime_type: string } =>
        part?.type === "media" && Boolean(part.url) && Boolean(part.mime_type),
    )
    .map((part) => ({ id: part.id, url: part.url, mimeType: part.mime_type }));
}

function isPermanentMediaError(error: unknown): boolean {
  if (!(error instanceof MediaFetchError)) return false;
  if (error.code === "max_bytes") return true;
  const status = error.status ?? 0;
  return (
    error.code === "http_error" &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

/** Resolves to null when the attachment can never be downloaded; throws when a retry may help. */
async function stageLinqMedia(
  item: LinqInboundMedia,
  token: string,
  signal?: AbortSignal,
): Promise<StagedMedia | null> {
  const save = async (url: string) => {
    const saved = await saveRemoteMedia({
      url,
      requireHttps: true,
      maxBytes: 100 * 1024 * 1024,
      timeoutMs: 30_000,
      readIdleTimeoutMs: 10_000,
      requestInit: { signal },
      fallbackContentType: item.mimeType,
      subdir: "inbound",
    });
    return {
      path: saved.path,
      contentType: saved.contentType ?? item.mimeType,
    };
  };
  try {
    return await save(item.url);
  } catch (error) {
    if (!isPermanentMediaError(error)) throw error;
    if ((error as MediaFetchError).code === "max_bytes" || !item.id)
      return null;
  }
  // Signed URLs expire while an event waits, so ask Linq for a current one before giving up.
  const url = await getAttachmentUrlLinq(item.id, token, signal);
  if (!url) return null;
  try {
    return await save(url);
  } catch (error) {
    if (isPermanentMediaError(error)) return null;
    throw error;
  }
}

/** Linq can leave a flag out; that must stay different from both answers. */
const knownBoolean = (value: unknown) =>
  typeof value === "boolean" ? value : undefined;

export function normalizeLinqMessageReceivedData(
  raw: unknown,
): LinqMessageReceivedData | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const data = raw as Record<string, unknown>;
  const legacyMessage = data.message as
    | { id?: unknown; parts?: unknown; reply_to?: unknown }
    | undefined;
  if (
    typeof data.chat_id === "string" &&
    typeof data.from === "string" &&
    legacyMessage &&
    typeof legacyMessage.id === "string" &&
    Array.isArray(legacyMessage.parts)
  ) {
    return {
      ...data,
      is_group: knownBoolean(data.is_group),
    } as LinqMessageReceivedData;
  }

  const chat = data.chat as
    | { id?: unknown; is_group?: unknown; owner_handle?: { handle?: unknown } }
    | undefined;
  const senderHandle = data.sender_handle as
    | { handle?: unknown; is_me?: unknown }
    | undefined;
  if (
    typeof chat?.id !== "string" ||
    typeof senderHandle?.handle !== "string" ||
    !Array.isArray(data.parts) ||
    typeof data.id !== "string"
  ) {
    return null;
  }

  return {
    chat_id: chat.id,
    is_group: knownBoolean(chat.is_group),
    from: senderHandle.handle,
    recipient_phone:
      typeof chat.owner_handle?.handle === "string"
        ? chat.owner_handle.handle
        : "",
    received_at:
      typeof data.sent_at === "string"
        ? data.sent_at
        : typeof data.created_at === "string"
          ? data.created_at
          : "",
    is_from_me: data.direction === "outbound" || senderHandle.is_me === true,
    service:
      data.service === "SMS" ||
      data.service === "RCS" ||
      data.service === "iMessage"
        ? data.service
        : "iMessage",
    message: {
      id: data.id,
      parts: data.parts as LinqMessageReceivedData["message"]["parts"],
      reply_to: data.reply_to as LinqMessageReceivedData["message"]["reply_to"],
    },
  };
}

function parseLinqTimestamp(value: string): number | undefined {
  if (!value) {
    return undefined;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

/** Linq shows one typing call for about 85 seconds, and an agent can work for longer than that. */
const TYPING_REFRESH_MS = 60_000;

export async function dispatchLinqInboundEvent(params: {
  cfg: OpenClawConfig;
  account: ResolvedLinqAccount;
  message: LinqMessageReceivedData;
  channelRuntime: LinqChannelRuntime;
  lifecycle?: ChannelIngressMonitorLifecycle;
  /** Failed deliveries of this event before the current one. */
  previousAttempts?: number;
  /** Reads the `/activation` choice stored for a group session. */
  readGroupActivation?: (session: {
    agentId: string;
    sessionKey: string;
  }) => Promise<"mention" | "always" | undefined>;
  log?: LinqLog;
}): Promise<void> {
  const { message, account, cfg, channelRuntime: rt } = params;
  const sender = normalizeLinqSender(message.from ?? "");
  const ignore = (reason: string) =>
    params.log?.info?.(
      `linq: ignored message ${message.message.id}: ${reason}`,
    );
  if (message.is_from_me || !account.enabled) return;
  const isGroup = message.is_group;
  // Guessing would either trust a group like a direct message or answer into the wrong session.
  if (typeof isGroup !== "boolean")
    return ignore("Linq did not say whether its chat is a group");
  if (!sender || (!isGroup && !/^\+[1-9]\d{6,14}$/u.test(sender)))
    return ignore("the sender is not a phone number");
  if (!account.fromPhone || message.recipient_phone !== account.fromPhone)
    return ignore("it was sent to a different number than fromPhone");
  const text = extractLinqText(message.message.parts);
  const media = extractLinqMedia(message.message.parts);
  if (!text.trim() && !media.length)
    return ignore("it has no text, link or attachment");
  if (isGroup) {
    // Two agents that share a group would otherwise answer each other forever.
    if (listLinqNumbers(cfg).has(sender))
      return ignore("it comes from another number of this plugin");
    if (!isLinqGroupAllowed({ cfg, account, chatId: message.chat_id }))
      return ignore(`group ${message.chat_id} is not allowed`);
  }
  const commandText = isGroup
    ? stripOwnLinqMentions(message.message.parts)
    : text.trim();
  const route = rt.routing.resolveAgentRoute({
    cfg,
    channel: CHANNEL_ID,
    accountId: account.accountId,
    peer: isGroup
      ? { kind: "group", id: message.chat_id }
      : { kind: "direct", id: sender },
  });
  const lastAttempt = (params.previousAttempts ?? 0) + 1 >= MAX_ATTEMPTS;
  let group = isGroup
    ? resolveLinqGroupGate({
        cfg,
        account,
        agentId: route.agentId,
        message,
        text,
        activation: await params.readGroupActivation?.({
          agentId: route.agentId,
          sessionKey: route.sessionKey,
        }),
      })
    : undefined;
  const isInThreadWithAgent = async (messageId: string) => {
    try {
      return await hasJoinedThreadLinq(
        messageId,
        account.token,
        params.lifecycle?.abortSignal,
      );
    } catch (error) {
      params.lifecycle?.abortSignal.throwIfAborted();
      if (!lastAttempt) throw error;
      params.log?.warn?.(
        `linq: could not check whether ${message.message.id} replies in a thread with the agent; treating it as not addressed to the agent`,
      );
      return false;
    }
  };
  const authorize = () =>
    authorizeLinqSender({
      cfg,
      account,
      channelRuntime: rt,
      sender,
      text: commandText,
      ...(group ? { group: { ...group, chatId: message.chat_id } } : {}),
      contextBinding: {
        agentId: route.agentId,
        sessionKey: route.sessionKey,
        messageId: message.message.id,
        inboundEventKind: "user_request",
      },
    });
  let authorization = await authorize();
  const repliedTo = message.message.reply_to?.message_id;
  // Only for an allowed sender whose message would otherwise be skipped.
  if (
    group &&
    authorization.activationAccess.shouldSkip &&
    repliedTo &&
    resolveChannelImplicitMentions({
      cfg,
      channel: CHANNEL_ID,
      accountId: account.accountId,
    }).replyToBot &&
    (await isInThreadWithAgent(repliedTo))
  ) {
    group = {
      ...group,
      mentionFacts: {
        ...group.mentionFacts,
        implicitMentionKinds: ["reply_to_bot"],
      },
    };
    authorization = await authorize();
  }
  if (!authorization.senderAccess.allowed) {
    if (authorization.senderAccess.decision === "pairing") {
      await issueLinqPairingChallenge({
        account,
        channelRuntime: rt,
        sender,
        chatId: message.chat_id,
        log: params.log,
      });
    }
    return;
  }
  const historyKey = linqGroupHistoryKey(account.accountId, message.chat_id);
  const historyLimit = group ? resolveLinqGroupHistoryLimit(cfg, account) : 0;
  if (group && authorization.ingress.admission !== "dispatch") {
    // Only an allowed sender who did not address the agent is kept as context.
    if (authorization.activationAccess.shouldSkip)
      recordLinqGroupHistory({
        historyKey,
        limit: historyLimit,
        entry: {
          sender,
          body: [text.trim(), ...media.map(() => "<media:attachment>")]
            .filter(Boolean)
            .join("\n"),
          timestamp: parseLinqTimestamp(message.received_at),
          messageId: message.message.id,
        },
      });
    return;
  }
  params.lifecycle?.abortSignal.throwIfAborted();
  // URL-only facts are not staged as model attachments by the host. Download only
  // after sender authorization, using the host's bounded, SSRF-guarded media store.
  const stagedMedia: StagedMedia[] = [];
  const stagedKey = JSON.stringify([account.accountId, message.message.id]);
  const alreadyStaged = stagedMediaFor(stagedKey);
  let missingMedia = 0;
  for (const [index, item] of media.entries()) {
    let staged = alreadyStaged.get(index) ?? null;
    // OpenClaw may have cleaned the saved file up since the last attempt.
    if (staged && !existsSync(staged.path)) staged = null;
    try {
      staged ??= await stageLinqMedia(
        item,
        account.token,
        params.lifecycle?.abortSignal,
      );
      if (staged) alreadyStaged.set(index, staged);
    } catch {
      params.lifecycle?.abortSignal.throwIfAborted();
      // Provider attachment URLs can contain credentials; do not expose them in errors.
      if (!lastAttempt)
        throw new Error(
          "Linq inbound attachment could not be staged; pending event will retry",
        );
    }
    if (staged) stagedMedia.push(staged);
    else missingMedia++;
  }
  stagedByMessage.delete(stagedKey);
  if (missingMedia)
    params.log?.warn?.(
      `linq: ${missingMedia} attachment(s) unavailable for message ${message.message.id}; delivering without them`,
    );
  params.lifecycle?.abortSignal.throwIfAborted();
  const replyTarget = `linq:${isGroup ? "group" : "chat"}:${message.chat_id}`;
  const bodyText = [
    text.trim() || (stagedMedia.length ? "<media:attachment>" : ""),
    ...Array<string>(missingMedia).fill(MEDIA_UNAVAILABLE),
  ]
    .filter(Boolean)
    .join("\n");
  const history = group
    ? readLinqGroupHistory({ historyKey, limit: historyLimit })
    : undefined;
  const ctxPayload = rt.inbound.buildContext({
    channelIngress: authorization,
    channel: CHANNEL_ID,
    accountId: account.accountId,
    messageId: message.message.id,
    timestamp: parseLinqTimestamp(message.received_at),
    from: isGroup ? replyTarget : "linq:" + sender,
    sender: { id: sender, name: sender },
    conversation: isGroup
      ? { kind: "group", id: message.chat_id, label: message.chat_id }
      : { kind: "direct", id: sender, label: sender },
    route: {
      agentId: route.agentId,
      accountId: account.accountId,
      routeSessionKey: route.sessionKey,
      dispatchSessionKey: route.sessionKey,
      mainSessionKey: route.mainSessionKey,
    },
    reply: {
      to: replyTarget,
      originatingTo: replyTarget,
      replyToId: message.message.reply_to?.message_id,
    },
    message: {
      rawBody: bodyText,
      commandBody: isGroup ? commandText : bodyText,
      bodyForAgent: bodyText,
      ...(group
        ? {
            senderLabel: sender,
            inboundHistory: history?.entries,
          }
        : {}),
    },
    access: {
      commands: { authorized: authorization.commandAccess.authorized },
      ...(group
        ? {
            mentions: {
              ...group.mentionFacts,
              // The host reads this one when it tells the agent why it was woken.
              wasMentioned:
                authorization.activationAccess.effectiveWasMentioned ??
                group.mentionFacts.wasMentioned,
              requireMention: group.requireMention,
              effectiveWasMentioned:
                authorization.activationAccess.effectiveWasMentioned,
            },
          }
        : {}),
    },
    media: stagedMedia,
    extra: { Service: message.service },
  });
  let typing: NodeJS.Timeout | undefined;
  if (message.service === "iMessage") {
    // Linq has no read receipts in groups.
    if (!isGroup) void markAsReadLinq(message.chat_id, account.token);
    const showTyping = () =>
      void startTypingLinq(message.chat_id, account.token);
    showTyping();
    typing = setInterval(showTyping, TYPING_REFRESH_MS);
  }
  // Only replies OpenClaw does not queue itself use `deliver` below. A replay of this message
  // repeats the same keys, so Linq does not send them twice.
  let fallbackSends = 0;
  const fallbackOptions = (replyToId?: string | null) => ({
    account,
    replyToMessageId: replyToId ?? undefined,
    idempotencyKey: `reply:${message.message.id}:${fallbackSends++}`,
    mediaLocalRoots: getAgentScopedMediaLocalRoots(cfg, route.agentId),
    signal: params.lifecycle?.abortSignal,
  });
  try {
    await rt.inbound.dispatch({
      cfg,
      channel: CHANNEL_ID,
      accountId: account.accountId,
      route: { agentId: route.agentId, sessionKey: route.sessionKey },
      ctxPayload,
      ...(params.lifecycle
        ? bindIngressLifecycleToReplyOptions(params.lifecycle)
        : {}),
      // Commands never start a run, so they leave the waiting messages for the next question.
      ...(history
        ? {
            replyOptions: {
              onPreparedAgentRunStart: () => history.consume(),
              // For OpenClaw versions without the callback above. Newer ones call only that one.
              onAgentRunStart: () => history.consume(),
            },
          }
        : {}),
      delivery: {
        durable: { to: replyTarget },
        deliver: async (payload) => {
          const urls = payload.mediaUrls?.length
            ? payload.mediaUrls
            : payload.mediaUrl
              ? [payload.mediaUrl]
              : [];
          if (!payload.text && !urls.length) return { visibleReplySent: false };
          if (!urls.length)
            await sendMessageLinq(
              replyTarget,
              payload.text ?? "",
              fallbackOptions(payload.replyToId),
            );
          else
            for (const [index, mediaUrl] of urls.entries()) {
              await sendMessageLinq(
                replyTarget,
                index === 0 ? (payload.text ?? "") : "",
                { ...fallbackOptions(payload.replyToId), mediaUrl },
              );
            }
          return { visibleReplySent: true };
        },
      },
    });
  } finally {
    clearInterval(typing);
    if (message.service === "iMessage")
      void stopTypingLinq(message.chat_id, account.token);
  }
}
