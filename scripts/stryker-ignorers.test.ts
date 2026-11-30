import { describe, expect, test } from "bun:test";
import { debugTraceIgnorer, strykerPlugins } from "./stryker-ignorers.mjs";

// The smallest Babel NodePath shapes the ignorer reads.
const identifier = (name: string) => ({ type: "Identifier", name });
const call = (callee: unknown) => ({ node: { type: "CallExpression", callee, arguments: [] } });
const paths = {
  "debugLog(`joined ${name}`, 1)": call(identifier("debugLog")),
  "console.warn(`joined ${name}`)": call({
    type: "MemberExpression",
    object: identifier("console"),
    property: identifier("warn"),
  }),
  "logger.debugLog(`joined`)": call({
    type: "MemberExpression",
    object: identifier("logger"),
    property: identifier("debugLog"),
  }),
  "notifyPlayer(`joined`)": call(identifier("notifyPlayer")),
  debugLog: { node: identifier("debugLog") },
};
const callPath = (source: keyof typeof paths) => paths[source];

describe("Stryker debug trace ignorer", () => {
  test("ignores a call to the debug trace helper with a reason", () => {
    const reason = debugTraceIgnorer.shouldIgnore(callPath("debugLog(`joined ${name}`, 1)") as any);
    expect(reason).toContain("TIMBA_DEBUG=true");
  });

  test.each([
    ["a console warning", "console.warn(`joined ${name}`)"],
    ["a method named debugLog", "logger.debugLog(`joined`)"],
    ["another function", "notifyPlayer(`joined`)"],
    ["a reference that is not a call", "debugLog"],
  ] as const)("keeps mutants in %s", (_label, source) => {
    expect(debugTraceIgnorer.shouldIgnore(callPath(source) as any)).toBeUndefined();
  });

  test("registers the ignorer under the name used in the Stryker config", async () => {
    const config = (await import("../stryker.conf.mjs")).default as any;
    expect(config.ignorers).toEqual(["debug-trace"]);
    expect(config.appendPlugins).toContain("./scripts/stryker-ignorers.mjs");
    expect(strykerPlugins.map((plugin: any) => [plugin.kind, plugin.name])).toEqual([
      ["Ignore", "debug-trace"],
    ]);
  });
});
