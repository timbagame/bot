import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { FixedFloatOrder } from "../src/services/lightning/fixedfloat";
import { LightningDeposits, hasSettlementTransfer } from "../src/services/lightning/service";
import { DepositStore } from "../src/services/lightning/store";

const destination = "So11111111111111111111111111111111111111112";
// Mainnet BOLT11 prefix for 100u (10,000 sats); the rest is synthetic filler.
const invoice = "lnbc100u1syntheticinvoice";

const order = (overrides: Partial<FixedFloatOrder> = {}): FixedFloatOrder => ({
  id: "TEST01",
  token: "synthetic-token",
  type: "float",
  status: "NEW",
  time: { expiration: Math.floor(Date.now() / 1000) + 600 },
  from: { code: "BTCLN", amount: "0.00010000", address: invoice },
  to: { code: "SOL", amount: "0.02", address: destination },
  ...overrides,
});
const quote = {
  from: { code: "BTCLN", amount: "0.00010000", min: "0.00001", max: "1" },
  to: { code: "SOL", amount: "0.02" },
  errors: [],
};

const stores: DepositStore[] = [];
const store = () => {
  const created = new DepositStore("synthetic-key", ":memory:");
  stores.push(created);
  return created;
};
afterEach(() => {
  for (const item of stores.splice(0)) item.close();
});

const serviceWith = (
  db: DepositStore,
  client: Partial<ConstructorParameters<typeof LightningDeposits>[1]> = {},
) =>
  new LightningDeposits(
    db,
    {
      getQuote: async () => quote,
      create: async () => order(),
      order: async () => order(),
      ...client,
    },
    async () => false,
  );

describe("LightningDeposits.create", () => {
  test("saves the order as unknown before it checks the order, then activates it", async () => {
    const db = store();
    const created = order();
    const service = serviceWith(db, { create: async () => created });
    const deposit = await service.quote("1", destination, "10000");
    const update = spyOn(db, "update");

    expect((await service.create(deposit.id, "1")).state).toBe("active");
    expect(update.mock.calls).toEqual([
      [deposit.id, "unknown", created],
      [deposit.id, "active", created],
    ]);
  });
});

describe("LightningDeposits.poll", () => {
  test("an order with another id is a failed poll, and the saved order stays", async () => {
    const db = store();
    const service = serviceWith(db, { order: async () => order({ id: "OTHER1" }) });
    const deposit = await service.quote("1", destination, "10000");
    await service.create(deposit.id, "1");
    db.update(deposit.id, "active", undefined, 0);

    await service.poll();

    const saved = db.get(deposit.id);
    expect(saved?.state).toBe("active");
    expect(saved?.attempts).toBe(1);
    expect(saved?.order?.id).toBe("TEST01");
  });
});

describe("hasSettlementTransfer", () => {
  test("reads inner transfers of a transaction without a message", () => {
    const transfer = {
      program: "system",
      programId: { toString: () => "11111111111111111111111111111111" },
      parsed: { type: "transfer", info: { destination, lamports: 5 } },
    };
    const tx = { meta: { err: null, innerInstructions: [{ instructions: [transfer] }] } };
    expect(hasSettlementTransfer(tx, destination, 5n)).toBe(true);
  });
});
