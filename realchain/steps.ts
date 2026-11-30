// Telegram updates for the real-chain check. Same steps for main and head.
import {
  USERS,
  cmd,
  press,
  pressOn,
  rawCallback,
  reply,
  replyToUser,
  type Step as BaseStep,
  type World,
} from "../harness/script.ts";

export type { World };
export type RunState = {
  rpc: string;
  wallets: { alice: string; bob: string; carol: string; outside: string };
  mints: Record<string, { ticker: string; decimals: number; usd: number; program: string }>;
  payer: string;
};
export type Step = BaseStep & {
  /** Arm the RPC proxy for the next sendTransaction of this step. */
  arm?: "hold" | "drop" | "drop-all" | "pair";
  /** Wait until a bot text of this step matches, then for quiet. */
  doneWhen?: RegExp;
  /** How many bot texts must match doneWhen. Default 1. */
  finals?: number;
  maxMs?: number;
};

const { alice, bob, carol } = USERS;
const HOLD_MS = Number(process.env.HOLD_MS ?? 400_000);
/** A final answer: success, failure or warning. "⏳ Sending" does not match. */
const FINAL = /✅|❌|⚠️/;
const PROMPT = /Reply to this message|Please type|Enter|Send the|address/i;
/** Press the same button twice at once, like a double tap. */
function pressTwice(u: (typeof USERS)[keyof typeof USERS], label: RegExp): BaseStep {
  const one = press(u, label);
  return {
    name: `${u.username} double-tap ${label}`,
    make: (w: World) => {
      const first = one.make(w);
      return first ? [first, one.make(w)] : null;
    },
  };
}
/** Tap two different Confirm buttons at once, as from two open confirmation messages. */
function rawPair(u: (typeof USERS)[keyof typeof USERS], first: string, second: string): BaseStep {
  const a = rawCallback(u, first);
  const b = rawCallback(u, second);
  return {
    name: `${u.username} taps ${JSON.stringify(first)} and ${JSON.stringify(second)} at once`,
    make: (w: World) => {
      const one = a.make(w);
      return one ? [one, b.make(w)] : null;
    },
  };
}
const tx = (s: BaseStep, extra: Partial<Step> = {}): Step => ({ ...s, doneWhen: FINAL, maxMs: 150_000, ...extra });

export function makeSteps(state: RunState): Step[] {
  const outside = state.wallets.outside;
  const mintOf = (ticker: string) => {
    const hit = Object.entries(state.mints).find(([, m]) => m.ticker === ticker);
    if (!hit) throw new Error(`no mint for ${ticker}`);
    return hit[0];
  };
  const rcs = mintOf("RCS");
  const rct = mintOf("RCT");
  return [
    cmd(alice, "/start"),
    cmd(bob, "/start"),
    cmd(carol, "/start"),
    // Bob and carol speak in the group, so alice can tip them by reply.
    cmd(bob, "hi from bob", true),
    cmd(carol, "hi from carol", true),
    // d. Wallet menu and token balance pages with both mints and the WSOL account.
    cmd(alice, "/wallet"),
    rawCallback(alice, "wallet_page_1"),
    cmd(alice, "/balance"),
    // a. Tips in the group: SOL to bob; the SPL token to carol, who has no token account.
    tx(replyToUser(alice, bob, "/tip 0.01 SOL")),
    // Carol tips a token she has no account for (the balance read finds no token account).
    tx(replyToUser(carol, bob, `/tip 1 ${rcs}`)),
    // A new token's ticker may not resolve; a user can always give the mint address.
    tx(replyToUser(alice, carol, "/tip 5 RCS")),
    tx(replyToUser(alice, carol, `/tip 5 ${rcs}`)),
    // b. Withdraws to an outside address that has no accounts.
    tx(cmd(alice, `/withdraw ${outside} 0.1 SOL`)),
    tx(cmd(alice, `/withdraw ${outside} 10 RCS`)),
    tx(cmd(alice, `/withdraw ${outside} 10 ${rcs}`)),
    tx(cmd(alice, `/withdraw ${outside} 7 RCT`)),
    tx(cmd(alice, `/withdraw ${outside} 7 ${rct}`)),
    // c. Unwrap WSOL from the wallet menu.
    cmd(alice, "/wallet"),
    press(alice, /Settings/),
    press(alice, /Unwrap WSOL/),
    tx(press(alice, /Unwrap All/)),
    // Wrap again with a double tap on Confirm: both wraps try to create the closed WSOL account.
    cmd(alice, "/wallet"),
    press(alice, /Settings/),
    press(alice, /Wrap SOL/),
    pressOn(alice, /Wrap SOL/, /Custom/),
    reply(alice, PROMPT, "0.02"),
    tx(pressTwice(alice, /Confirm Wrap/)),
    // Two wraps of different amounts race to create the WSOL account (isAtaAlreadyExistsError).
    cmd(alice, "/wallet"),
    press(alice, /Settings/),
    press(alice, /Unwrap WSOL/),
    tx(press(alice, /Unwrap All/)),
    // The proxy sends both wraps to the validator together, and the step waits for both toasts.
    tx(rawPair(alice, "confirm_wrap_10000000", "confirm_wrap_30000000"), { arm: "pair", doneWhen: /^toast: /, finals: 2 }),
    // e. Timeout, landed: the proxy forwards the transaction, holds the reply, then answers 504.
    tx(cmd(alice, `/withdraw ${outside} 0.05 SOL`), { arm: "hold", maxMs: HOLD_MS + 200_000 }),
    // f. Timeout, not landed: the proxy drops the first send of the transaction.
    tx(cmd(alice, `/withdraw ${outside} 0.04 SOL`), { arm: "drop", maxMs: 300_000 }),
    // f. The same, but the proxy drops every send of the step, so nothing lands.
    tx(cmd(alice, `/withdraw ${outside} 0.03 SOL`), { arm: "drop-all", maxMs: 300_000 }),
    // b. Withdraw all SOL with the MAX button (withdrawAllSol).
    cmd(bob, "/wallet"),
    press(bob, /Withdraw/),
    press(bob, /SOL/),
    press(bob, /^MAX$/),
    reply(bob, PROMPT, outside),
    tx(press(bob, /Confirm/)),
    // d. The wallet menu and pages again, after every flow.
    cmd(alice, "/wallet"),
    rawCallback(alice, "wallet_page_1"),
    cmd(carol, "/wallet"),
  ];
}
