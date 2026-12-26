import {
  buildChannelOutboundSessionRoute,
  type ChannelOutboundSessionRouteParams,
} from "openclaw/plugin-sdk/channel-core";
import { formatLinqTarget, parseLinqTarget } from "./targets.js";

export function resolveLinqOutboundSessionRoute(
  params: ChannelOutboundSessionRouteParams,
) {
  try {
    const parsed = parseLinqTarget(
      params.resolvedTarget?.to ?? params.target,
      params.accountId ?? undefined,
    );
    const target = formatLinqTarget(parsed);
    const peerId = parsed.kind === "phone" ? parsed.phone : parsed.chatId;
    const chatType = parsed.kind === "group" ? "group" : "direct";
    const route = buildChannelOutboundSessionRoute({
      cfg: params.cfg,
      agentId: params.agentId,
      channel: "linq",
      accountId: parsed.accountId ?? params.accountId,
      peer: { kind: chatType, id: peerId },
      chatType,
      from: target,
      to: target,
    });
    // OpenClaw 2026.7.1+ consumes this hint; older compatible hosts ignore it.
    return parsed.kind === "phone"
      ? { ...route, recipientSessionExact: true as const }
      : route;
  } catch {
    return null;
  }
}
