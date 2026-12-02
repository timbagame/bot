import { describe, expect, test } from "bun:test";

import {
  __test_renderSendSuccessMessage,
  createWalletTransactionsModule,
  type WalletTransactionsModuleOptions,
} from "../src/handlers/wallet-transactions";
import { fake } from "./helpers/fakes";

describe("wallet success card layout", () => {
  const { buildSolscanSuccessMessage } =
    createWalletTransactionsModule(fake<WalletTransactionsModuleOptions>());

  test("drops whitespace-only body lines and keeps the other detail lines", () => {
    expect(
      buildSolscanSuccessMessage({
        title: "Completed",
        bodyLines: ["", " 	", "From account", "To account"],
      }),
    ).toEqual({ text: "Completed\n\nFrom account\nTo account", disablePreview: false });
  });

  test("does not leave an empty section when the card has no details or signature", () => {
    expect(buildSolscanSuccessMessage({ title: "Completed", bodyLines: [" "] })).toEqual({
      text: "Completed",
      disablePreview: false,
    });
  });
});

describe("renderSendSuccessMessage", () => {
  test("uses the mainnet explorer link when the configured RPC is local", () => {
    const previousNetwork = process.env["SOLANA_NETWORK"];
    try {
      process.env["SOLANA_NETWORK"] = "http://localhost:8899";
      const { text, disablePreview } = __test_renderSendSuccessMessage({
        formattedAmount: "1",
        token: "SOL",
        address: "fictional-wallet",
        signature: "fictional-signature",
      });
      expect(text).toContain('<a href="https://solscan.io/tx/fictional-signature">');
      expect(disablePreview).toBe(true);
    } finally {
      if (previousNetwork === undefined) Reflect.deleteProperty(process.env, "SOLANA_NETWORK");
      else process.env["SOLANA_NETWORK"] = previousNetwork;
    }
  });

  test("links to the configured Solana cluster and keeps the asset and destination escaped", () => {
    const previousNetwork = process.env["SOLANA_NETWORK"];
    try {
      process.env["SOLANA_NETWORK"] = "https://api.devnet.solana.com";
      expect(
        __test_renderSendSuccessMessage({
          formattedAmount: "1",
          token: "A&B",
          address: "fake<recipient>",
          signature: "fake-devnet-signature",
        }),
      ).toEqual({
        text: [
          "✅ <b>Transaction Completed</b>",
          "",
          "Sent 1 A&amp;B",
          "To: <code>fake&lt;recipient&gt;</code>",
          "",
          '<a href="https://solscan.io/tx/fake-devnet-signature?cluster=devnet">🔗 View transaction</a>',
        ].join("\n"),
        disablePreview: true,
      });
    } finally {
      if (previousNetwork === undefined) Reflect.deleteProperty(process.env, "SOLANA_NETWORK");
      else process.env["SOLANA_NETWORK"] = previousNetwork;
    }
  });

  test("a success view without a signature has no explorer row or preview setting", () => {
    expect(
      __test_renderSendSuccessMessage({
        formattedAmount: "1",
        token: "SOL",
        address: "fake-recipient",
        signature: "",
      }),
    ).toEqual({
      text: "✅ <b>Transaction Completed</b>\n\nSent 1 SOL\nTo: <code>fake-recipient</code>",
      disablePreview: false,
    });
  });

  test("does not render unavailable success details as undefined", () => {
    expect(
      __test_renderSendSuccessMessage({
        formattedAmount: undefined,
        token: undefined,
        address: undefined,
        signature: "",
      }),
    ).toEqual({
      text: "✅ <b>Transaction Completed</b>\n\nSent  \nTo: <code></code>",
      disablePreview: false,
    });
  });

  test("escapes user supplied address in success view", () => {
    const maliciousAddress = "addr<script>alert(1)</script>";
    const { text, disablePreview } = __test_renderSendSuccessMessage({
      formattedAmount: "<1>",
      token: "SOL",
      address: maliciousAddress,
      signature: "abc",
    });

    expect(text).toContain("Sent &lt;1&gt; SOL");
    expect(text).toContain("To: <code>addr&lt;script&gt;alert(1)&lt;/script&gt;</code>");
    expect(text).toContain("🔗 View transaction");
    expect(disablePreview).toBe(true);
  });
});
