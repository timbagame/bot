/** Plans only. No transport, account lookup, persistence or scheduling side effects. */
export interface WrappedCampaign {
  year: number;
  botUsername: string;
  shortName: string;
  /** Canonical decimal Telegram chat IDs, including the minus sign for groups and channels. */
  allowlist: ReadonlySet<string>;
}

interface Contact {
  chatId: string;
  optedOut: boolean;
  canSend: boolean;
}

export type WrappedDestination = Contact &
  (
    | { kind: "private"; startedBot: boolean; consented: boolean; hasRecap: boolean }
    | { kind: "group" | "supergroup" | "channel"; adminApproved: boolean }
  );

export interface WrappedSnapshot {
  /** Current UTC epoch milliseconds, injected for deterministic planning. */
  nowMs: number;
  /** Next global slot, including any active Telegram retry_after hold. */
  nextSlotMs: number;
  /** Includes reserved, pending, sent and uncertain deliveries. */
  reserved: ReadonlySet<string>;
}

export function wrappedLink({ year, botUsername, shortName }: WrappedCampaign): string {
  if (
    !Number.isInteger(year) ||
    year < 2000 ||
    year > 9999 ||
    !/^[a-z0-9_]{2,29}bot$/i.test(botUsername) ||
    !/^[a-zA-Z0-9_]{3,30}$/.test(shortName)
  ) {
    throw new Error("Invalid Wrapped campaign configuration");
  }
  return `https://t.me/${botUsername}/${shortName}?startapp=wrapped_${year}`;
}

export function wrappedMessage(campaign: WrappedCampaign, kind: WrappedDestination["kind"]) {
  const url = wrappedLink(campaign);
  const title =
    kind === "private"
      ? `Your Timba Wrapped ${campaign.year} is ready 🪙`
      : `Timba Wrapped ${campaign.year} is here 🪙`;
  const body =
    kind === "private"
      ? "How many times did you say “one last flip”?\n\nRelive your flips and giveaways. Find out which title you earned and choose what goes on your card."
      : "Who’s the Group Chat CFO? Who’s the Professional Coin Tosser?\n\nOpen your private recap, reveal your title and share your card with friends.";
  return {
    text: `${title}\n\n${kind === "group" ? body.replace("share your card with friends", "drop your card in the chat") : body}`,
    reply_markup: { inline_keyboard: [[{ text: "Open my Wrapped", url }]] },
    link_preview_options: { is_disabled: true },
  };
}

/** At most one new invitation per chat and year. Persist key and slot atomically before sending. */
export function planWrappedInvite(
  campaign: WrappedCampaign,
  destination: WrappedDestination,
  snapshot: WrappedSnapshot,
) {
  const { chatId, kind } = destination;
  const { nowMs, nextSlotMs, reserved } = snapshot;
  const isPrivate = kind === "private";
  const validId = isPrivate ? /^[1-9]\d*$/.test(chatId) : /^-[1-9]\d*$/.test(chatId);
  if (
    !validId ||
    !Number.isSafeInteger(Number(chatId)) ||
    !campaign.allowlist.has(chatId) ||
    destination.optedOut !== false ||
    destination.canSend !== true ||
    (isPrivate
      ? destination.startedBot !== true ||
        destination.consented !== true ||
        destination.hasRecap !== true
      : !["group", "supergroup", "channel"].includes(kind) || destination.adminApproved !== true)
  ) {
    return { status: "ineligible" } as const;
  }
  const message = wrappedMessage(campaign, kind);
  const key = `wrapped:${campaign.year}:${chatId}`;
  if (reserved.has(key)) return { status: "duplicate" } as const;
  if (
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0 ||
    !Number.isSafeInteger(nextSlotMs) ||
    nextSlotMs < 0 ||
    !Number.isSafeInteger(nowMs + 1000)
  ) {
    throw new Error("Invalid Wrapped clock");
  }
  if (nowMs < nextSlotMs) return { status: "deferred", retryAtMs: nextSlotMs } as const;
  return { status: "ready", key, nextSlotMs: nowMs + 1000, chatId, message } as const;
}
