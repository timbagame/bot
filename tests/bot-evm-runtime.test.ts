import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TokenManager } from "../src/utils/token-manager";
import { fake } from "./helpers/fakes";

// The bot reads the EVM configuration once, when its module loads.
const folder = mkdtempSync(join(tmpdir(), "bot-evm-runtime-"));
writeFileSync(join(folder, "token"), "t", { mode: 0o600 });
writeFileSync(
  join(folder, "config.json"),
  JSON.stringify({
    chainId: 31337,
    address: `0x${"11".repeat(20)}`,
    version: "0.1.0",
    name: "Anvil",
    rpcUrls: ["http://127.0.0.1:1"],
    oracleUrl: "http://127.0.0.1:1",
    oracleTokenFile: join(folder, "token"),
    database: join(folder, "db.sqlite"),
    webUrl: "http://localhost/",
    confirmations: 2,
  }),
);
const savedConfigFile = process.env["EVM_BOT_CONFIG_FILE"];
process.env["EVM_BOT_CONFIG_FILE"] = join(folder, "config.json");

// The EVM runtime polls on a timer. No poll may run in this test.
const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(
  fake<typeof setInterval>(() => ({ unref() {} })),
);
const { botModule, lastText, overrideApiMethod, press, sendText, useBotHarness } =
  await import("./helpers/bot-harness");
intervalSpy.mockRestore();

useBotHarness();
botModule.__test_setTokenManager(
  fake<TokenManager>({
    getChatDefaultToken: () => null,
    getDefaultToken: () => ({ tokenMint: "Mint", tokenTicker: "TIMBA" }),
  }),
);

afterAll(() => {
  if (savedConfigFile === undefined) delete process.env["EVM_BOT_CONFIG_FILE"];
  else process.env["EVM_BOT_CONFIG_FILE"] = savedConfigFile;
  rmSync(folder, { recursive: true, force: true });
});

test("the chat settings show the EVM network that the chat chose", async () => {
  const group = { userId: 61_001, chatId: -61_000 };
  overrideApiMethod("getChatMember", (payload: { user_id: number }) => ({
    status: "administrator",
    user: { id: payload.user_id },
  }));

  await sendText("/settings", group);
  expect(lastText()).not.toContain("Network:");

  await press("game_network:evm", group);
  expect(lastText()).toStartWith("Network: Anvil\n");

  await sendText("/settings", group);
  expect(lastText()).toContain("Network: Anvil\n🪙 Token: Network default");
});
