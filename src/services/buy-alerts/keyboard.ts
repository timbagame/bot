import { InlineKeyboard } from "grammy";
import { PublicKey } from "#solana";

export const BUY_ALERT_CALLBACK_PREFIX = "buy_alert_";
export const BUY_ALERT_START_PREFIX = "ba_";
const BUY_ALERT_BUTTON_MAX = 64;

export function buyAlertCallbackData(mint: string): string {
  return `${BUY_ALERT_CALLBACK_PREFIX}${mint.trim()}`;
}

function normalizeMint(mint: string): string | null {
  try {
    return new PublicKey(mint.trim()).toBase58();
  } catch {
    return null;
  }
}

export function parseBuyAlertMint(callbackData: string | undefined): string | null {
  if (!callbackData?.startsWith(BUY_ALERT_CALLBACK_PREFIX)) {
    return null;
  }
  return normalizeMint(callbackData.slice(BUY_ALERT_CALLBACK_PREFIX.length));
}

export function buyAlertStartPayload(mint: string): string {
  return `${BUY_ALERT_START_PREFIX}${mint.trim()}`;
}

export function parseBuyAlertStartPayload(payload: string | undefined): string | null {
  const raw = payload?.trim();
  if (!raw?.startsWith(BUY_ALERT_START_PREFIX)) {
    return null;
  }
  return normalizeMint(raw.slice(BUY_ALERT_START_PREFIX.length));
}

export function parseBuyAlertStartText(text: string | undefined): string | null {
  const match = text?.match(/^\/start(?:@\w+)?\s+(\S+)/i);
  if (!match?.[1]) {
    return null;
  }
  return parseBuyAlertStartPayload(match[1]);
}

export function buyAlertDeepLinkUrl(botUsername: string, mint: string): string | null {
  const username = /^@*([a-z0-9_]+)$/i.exec(botUsername.trim())?.[1];
  return username ? `https://t.me/${username}?start=${buyAlertStartPayload(mint)}` : null;
}

export function buyAlertButtonLabel(ticker: string | undefined): string {
  const symbol = ticker?.replace(/\s/g, "") || "TOKEN";
  return `BUY ${symbol.toUpperCase().slice(0, BUY_ALERT_BUTTON_MAX - 4)}`;
}

export function createBuyAlertKeyboard(
  mint: string,
  ticker?: string,
  botUsername?: string,
): InlineKeyboard {
  const label = buyAlertButtonLabel(ticker);
  const url = botUsername ? buyAlertDeepLinkUrl(botUsername, mint) : null;
  if (url) {
    return new InlineKeyboard().url(label, url);
  }
  return new InlineKeyboard().text(label, buyAlertCallbackData(mint));
}
