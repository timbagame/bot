import { expect, test } from "bun:test";
import { routeNetworkCommand } from "../src/evm/command-router";

test.each([
  ["cf", "ecf"],
  ["coinflip", "ecf"],
  ["ga", "egiveaway"],
  ["giveaway", "egiveaway"],
  ["balance", "evm"],
  ["wallet", "evm"],
  ["invite", "einvite"],
] as const)("routes %s to %s only for an EVM chat", (alias, command) => {
  expect(
    routeNetworkCommand(`/${alias.toUpperCase()}@TIMBABOT   payload`, "TimbaBot", "evm"),
  ).toEqual({
    command,
    args: "payload",
  });
  expect(routeNetworkCommand(`/${alias} payload`, "TimbaBot", "solana")).toBeNull();
});

test.each([
  "/unknown",
  "/constructor",
  "/start game-link",
  "/wallet@AnotherBot",
  "text /balance",
  "/cf!",
])("leaves an unrelated command alone (%s)", (command) => {
  expect(routeNetworkCommand(command, "TimbaBot", "evm")).toBeNull();
});

test("only a bare start opens the EVM wallet", () => {
  expect(routeNetworkCommand("/start", "TimbaBot", "evm")).toEqual({ command: "evm", args: "" });
  expect(routeNetworkCommand("/start@TimbaBot   ", "TimbaBot", "evm")).toEqual({
    command: "evm",
    args: "",
  });
});

test.each([
  ["/withdraw", "ETH  "],
  ["/withdraw 0xfixture", "ETH  0xfixture"],
  ["/withdraw 0xfixture 2", "ETH 2 0xfixture"],
  ["/withdraw 0xfixture 2  ", "ETH 2 0xfixture"],
  ["/wh@TimbaBot   0xfixture\t  2.75    TOKEN   ", "TOKEN 2.75 0xfixture"],
])("normalizes the withdrawal field order for %s", (text, args) => {
  expect(routeNetworkCommand(text, "TimbaBot", "evm")).toEqual({ command: "ewithdraw", args });
});
