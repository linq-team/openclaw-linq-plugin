import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { loadWebMediaRaw } from "openclaw/plugin-sdk/web-media";
import {
  buildOutboundMediaLoadOptions,
  type OutboundMediaAccess,
  type OutboundMediaReadFile,
} from "openclaw/plugin-sdk/media-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  resolveLinqAccount,
  listLinqAccountIds,
  type ResolvedLinqAccount,
} from "./accounts.js";
import { parseLinqTarget } from "./targets.js";
import type { LinqSendResult } from "./types.js";

const BASE = "https://api.linqapp.com/api/partner/v3";
const UA = "OpenClaw-Linq/1.0";
/** Recent messages whose thread this line wrote in, so another reply there needs no lookup. */
const joinedThreadIds = new Set<string>();
const MAX_JOINED_THREAD_IDS = 1000;

function rememberJoinedThread(messageId: string): void {
  joinedThreadIds.add(messageId);
  if (joinedThreadIds.size > MAX_JOINED_THREAD_IDS)
    joinedThreadIds.delete(joinedThreadIds.values().next().value!);
}

const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];

export type LinqSendOpts = {
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: OutboundMediaReadFile;
  accountId?: string;
  mediaUrl?: string;
  replyToMessageId?: string;
  token?: string;
  config?: OpenClawConfig;
  account?: ResolvedLinqAccount;
  idempotencyKey?: string;
  signal?: AbortSignal;
  beforeSend?: () => Promise<void>;
  assertCurrent?: () => void;
};

async function requestError(response: Response): Promise<Error> {
  let code: unknown;
  try {
    code = ((await response.json()) as { error?: { code?: unknown } }).error
      ?.code;
  } catch {
    // Only the status and numeric code are reported; bodies can quote message content.
  }
  const detail =
    code === 1005
      ? ", code 1005: the first message to a new number cannot contain a link or be a reply"
      : typeof code === "number"
        ? `, code ${code}`
        : "";
  return new Error(
    `Linq API request failed (HTTP ${response.status}${detail})`,
  );
}

/** Safe to repeat: Linq returns the original message when it has already seen the idempotency key. */
async function apiRequest(
  path: string,
  token: string,
  body: unknown,
  signal?: AbortSignal,
  beforeAttempt?: () => Promise<void>,
) {
  const headers = {
    Authorization: "Bearer " + token,
    "Content-Type": "application/json",
    "User-Agent": UA,
  };
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    await beforeAttempt?.();
    const retryDelay = RETRY_DELAYS_MS[attempt];
    let response: Response;
    try {
      response = await fetch(BASE + path, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "error",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (retryDelay === undefined) throw error;
      await delay(retryDelay, undefined, { signal });
      continue;
    }
    if (
      (response.status >= 500 || response.status === 408) &&
      retryDelay !== undefined
    ) {
      await response.body?.cancel();
      await delay(retryDelay, undefined, { signal });
      continue;
    }
    if (response.status === 429 && attempt < 2) {
      const retryAfter = response.headers.get("retry-after");
      const seconds = Number(retryAfter);
      const wait = retryAfter
        ? Number.isFinite(seconds)
          ? seconds * 1000
          : Date.parse(retryAfter) - Date.now()
        : 500 * 2 ** attempt;
      await response.body?.cancel();
      // Never retry earlier than the provider's requested time, or keep the host lane asleep unboundedly.
      if (!Number.isFinite(wait) || wait > 10_000)
        throw new Error(
          "Linq rate limited; retry after " + (retryAfter ?? "later"),
        );
      await delay(Math.max(wait, 0), undefined, { signal });
      continue;
    }
    if (!response.ok) throw await requestError(response);
    return response.json() as Promise<Record<string, any>>;
  }
}

async function mediaPart(
  url: string,
  token: string,
  opts: LinqSendOpts,
): Promise<Record<string, string>> {
  if (/^https?:/i.test(url)) {
    const remote = new URL(url);
    if (remote.protocol !== "https:" || remote.username || remote.password)
      throw new Error("Linq media requires a public HTTPS URL");
    return { type: "media", url: remote.href };
  }
  const media = await loadWebMediaRaw(
    url,
    buildOutboundMediaLoadOptions({
      maxBytes: 100 * 1024 * 1024,
      mediaAccess: opts.mediaAccess,
      mediaLocalRoots: opts.mediaLocalRoots,
      mediaReadFile: opts.mediaReadFile,
    }),
  );
  opts.signal?.throwIfAborted();
  const upload = await apiRequest(
    "/attachments",
    token,
    {
      filename: media.fileName ?? "attachment",
      content_type: media.contentType ?? "application/octet-stream",
      size_bytes: media.buffer.length,
    },
    opts.signal,
  );
  if (
    typeof upload.attachment_id !== "string" ||
    typeof upload.upload_url !== "string" ||
    upload.http_method !== "PUT" ||
    new URL(upload.upload_url).protocol !== "https:"
  )
    throw new Error("Invalid Linq attachment upload response");
  const { response, release } = await fetchWithSsrFGuard({
    url: upload.upload_url,
    init: {
      method: "PUT",
      headers: upload.required_headers,
      body: new Uint8Array(media.buffer),
      redirect: "error",
    },
    signal: opts.signal,
    timeoutMs: 30_000,
  });
  try {
    if (!response.ok)
      throw new Error(
        "Linq attachment upload failed (HTTP " + response.status + ")",
      );
    await response.body?.cancel();
  } finally {
    await release();
  }
  return { type: "media", attachment_id: upload.attachment_id };
}

export async function sendMessageLinq(
  to: string,
  text: string,
  opts: LinqSendOpts = {},
): Promise<LinqSendResult> {
  const target = parseLinqTarget(to, opts.accountId ?? opts.account?.accountId);
  if (opts.accountId && target.accountId && opts.accountId !== target.accountId)
    throw new Error("Linq target account does not match selected account");
  if (
    opts.account &&
    target.accountId &&
    opts.account.accountId !== target.accountId
  )
    throw new Error("Linq target account does not match selected account");
  if (
    opts.config &&
    target.accountId &&
    !listLinqAccountIds(opts.config).includes(target.accountId)
  ) {
    throw new Error("Unknown Linq account");
  }
  const account =
    opts.account ??
    (opts.config
      ? resolveLinqAccount({ cfg: opts.config, accountId: target.accountId })
      : undefined);
  if (account && !account.enabled) throw new Error("Linq account is disabled");
  const token = opts.token?.trim() || account?.token;
  if (!token) throw new Error("Linq API token not configured");
  if (target.kind === "phone" && !account?.fromPhone)
    throw new Error(
      "Linq phone targets require fromPhone on the selected account",
    );
  const parts: Record<string, string>[] = [];
  if (text) parts.push({ type: "text", value: text });
  if (opts.mediaUrl?.trim())
    parts.push(await mediaPart(opts.mediaUrl.trim(), token, opts));
  if (!parts.length) throw new Error("Linq send requires text or media");
  const message = {
    parts,
    idempotency_key: opts.idempotencyKey ?? randomUUID(),
    ...(opts.replyToMessageId
      ? { reply_to: { message_id: opts.replyToMessageId, part_index: 0 } }
      : {}),
  };
  const data = await apiRequest(
    target.kind === "phone"
      ? "/chats"
      : "/chats/" + encodeURIComponent(target.chatId) + "/messages",
    token,
    target.kind === "phone"
      ? { from: account!.fromPhone, to: [target.phone], message }
      : { message },
    opts.signal,
    async () => {
      await opts.beforeSend?.();
      opts.signal?.throwIfAborted();
      opts.assertCurrent?.();
    },
  );
  const messageId =
    data.message?.id ?? data.chat?.message?.id ?? data.message_id;
  const chatId =
    data.chat_id ??
    data.chat?.id ??
    (target.kind === "phone" ? undefined : target.chatId);
  if (
    typeof messageId !== "string" ||
    !messageId ||
    typeof chatId !== "string" ||
    !chatId
  ) {
    throw new Error(
      "Linq accepted the request without a usable receipt; delivery outcome is unknown",
    );
  }
  rememberJoinedThread(messageId);
  return {
    messageId,
    chatId,
    target: target.raw,
    accountId: account?.accountId ?? target.accountId,
    fromPhone: account?.fromPhone,
  };
}

async function optionalAction(
  chatId: string,
  token: string,
  action: "read" | "typing",
  method = "POST",
): Promise<boolean> {
  try {
    const response = await fetch(
      BASE + "/chats/" + encodeURIComponent(chatId) + "/" + action,
      {
        method,
        headers: { Authorization: "Bearer " + token, "User-Agent": UA },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      },
    );
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}
export const markAsReadLinq = (id: string, token: string) =>
  optionalAction(id, token, "read");
export const startTypingLinq = (id: string, token: string) =>
  optionalAction(id, token, "typing");
export const stopTypingLinq = (id: string, token: string) =>
  optionalAction(id, token, "typing", "DELETE");

/** Returns the attachment's current download URL, or null when Linq no longer has it. */
export async function getAttachmentUrlLinq(
  attachmentId: string,
  token: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch(
    BASE + "/attachments/" + encodeURIComponent(attachmentId),
    {
      headers: { Authorization: "Bearer " + token, "User-Agent": UA },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) return null;
    throw new Error("Linq attachment lookup failed: HTTP " + response.status);
  }
  const data = (await response.json()) as { download_url?: unknown };
  return typeof data.download_url === "string" ? data.download_url : null;
}

/** Reads one thing from Linq; null when it is gone or not ours. Throws when Linq cannot say right now. */
export async function readLinq(
  path: string,
  token: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  const timeout = AbortSignal.timeout(5000);
  const response = await fetch(BASE + path, {
    headers: { Authorization: "Bearer " + token, "User-Agent": UA },
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (response.ok) return (await response.json()) as Record<string, unknown>;
  await response.body?.cancel();
  const { status } = response;
  if (status >= 500 || status === 408 || status === 429)
    throw new Error(`Linq lookup failed (HTTP ${status})`);
  return null;
}

/**
 * Whether this line sent one of the last 100 messages in the thread of `messageId`. iMessage points
 * a reply at the first message of its thread, which is often the one the agent answered.
 */
export async function hasJoinedThreadLinq(
  messageId: string,
  token: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (joinedThreadIds.has(messageId)) return true;
  const thread = await readLinq(
    `/messages/${encodeURIComponent(messageId)}/thread?limit=100&order=desc`,
    token,
    signal,
  );
  const messages = thread?.messages as { is_from_me?: unknown }[] | undefined;
  const joined = messages?.some(({ is_from_me }) => is_from_me === true) ?? false;
  if (joined) rememberJoinedThread(messageId);
  return joined;
}

export type LinqReaction = { type: string; custom_emoji?: string };

/** Safe to repeat: a line has at most one tapback on a message. */
export async function sendReactionLinq(
  messageId: string,
  reaction: LinqReaction & { operation: "add" | "remove"; part_index?: number },
  token: string,
): Promise<void> {
  await apiRequest(
    `/messages/${encodeURIComponent(messageId)}/reactions`,
    token,
    reaction,
  );
}
