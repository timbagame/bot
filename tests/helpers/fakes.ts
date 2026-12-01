import { GameManager } from "../../src/utils/game";
import type { TimbaProgram } from "../../src/utils/timba-program";
import type { WalletManager } from "../../src/utils/wallet";
import type { GameDatabase } from "../../src/utils/game-database";

/**
 * The members that a test fake sets. Each key must be a real member of `T`, so a renamed
 * member breaks the test at compile time. The values stay loose because a fake returns
 * only the fields that the test reads.
 */
export type FakeMembers<T> = { [K in keyof T]?: unknown };

/**
 * Builds a fake `T` from the members a test needs. This is the one place where a partial
 * object stands in for a full dependency.
 */
export function fake<T>(members: FakeMembers<T> = {}): T {
  return members as unknown as T;
}

export type GameManagerFakes = {
  program?: FakeMembers<TimbaProgram>;
  wallet?: FakeMembers<WalletManager>;
  db?: FakeMembers<GameDatabase>;
};

/** Returns the GameManager singleton built from typed fakes. */
export function makeTestGameManager(fakes: GameManagerFakes = {}): GameManager {
  return GameManager.getInstance(
    fake<TimbaProgram>(fakes.program),
    fake<WalletManager>(fakes.wallet),
    fake<GameDatabase>(fakes.db),
  );
}

/** Returns the item at `index` (negative counts from the end), or fails the test. */
export function itemAt<T>(items: readonly T[], index: number): T {
  const item = items.at(index);
  if (item === undefined) {
    throw new Error(`Expected an item at index ${index}, but the list has ${items.length} items`);
  }
  return item;
}

/** Returns the first item that matches, or fails the test. */
export function findItem<T>(items: readonly T[], matches: (item: T) => boolean): T {
  const item = items.find(matches);
  if (item === undefined) throw new Error("Expected an item that matches, but none does");
  return item;
}
