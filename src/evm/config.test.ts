import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evmBotConfigSchema, loadEvmBotConfig } from "./config";

const address: `0x${string}` = `0x${"12".repeat(20)}`;
const valid = {
  chainId: 8453,
  address,
  version: "0.1.0" as const,
  name: "Base Mainnet",
  rpcUrls: ["https://first-rpc.example.invalid"],
  oracleUrl: "https://oracle.example.invalid",
  oracleTokenFile: "clé-oracle.txt",
  database: "tést.sqlite",
  webUrl: "https://bot.example.invalid",
};

test.each([
  ["address prefix", { address: `x${address}` }, "address"],
  ["address suffix", { address: `${address}x` }, "address"],
  ["name prefix", { name: "@Base Mainnet" }, "name"],
  ["name suffix", { name: "Base Mainnet@" }, "name"],
  ["41-character name", { name: "A".repeat(41) }, "name"],
  ["empty RPC list", { rpcUrls: [] }, "rpcUrls"],
] as const)("rejects invalid config for %s", (_case, invalid, field) => {
  const result = evmBotConfigSchema.safeParse({ ...valid, ...invalid });
  expect(result).toMatchObject({
    success: false,
    error: { issues: [expect.objectContaining({ path: [field] })] },
  });
});

test("loads multiple RPC endpoints and UTF-8 paths without changing their order", () => {
  const dir = mkdtempSync(join(tmpdir(), "evm-config-test-"));
  try {
    const file = join(dir, "config.json");
    const config = {
      ...valid,
      name: "N".repeat(40),
      rpcUrls: [...valid.rpcUrls, "https://fallback-rpc.example.invalid"],
    };
    writeFileSync(file, JSON.stringify(config), "utf8");
    expect(loadEvmBotConfig(file)).toEqual({ ...config, confirmations: 2 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
