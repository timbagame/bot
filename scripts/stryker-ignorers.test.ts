import { describe, expect, test } from "bun:test";
import { consoleTextIgnorer, debugTraceIgnorer, strykerPlugins } from "./stryker-ignorers.mjs";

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
    expect(config.ignorers).toEqual(["debug-trace", "console-text"]);
    expect(config.appendPlugins).toContain("./scripts/stryker-ignorers.mjs");
    expect(strykerPlugins.map((plugin: any) => [plugin.kind, plugin.name, plugin.value])).toEqual([
      ["Ignore", "debug-trace", debugTraceIgnorer],
      ["Ignore", "console-text", consoleTextIgnorer],
    ]);
  });
});

// Small Babel node builders. A node marked with `target` is the one the ignorer sees.
type Node = { type: string; target?: boolean; [key: string]: unknown };
const id = (name: string): Node => ({ type: "Identifier", name });
const str = (value: string, target = false): Node => ({ type: "StringLiteral", value, target });
const tpl = (expressions: Node[], target = false): Node => ({
  type: "TemplateLiteral",
  quasis: [],
  expressions,
  target,
});
const member = (object: Node, property: string, flags: Record<string, boolean> = {}): Node => ({
  type: "MemberExpression",
  object,
  property: id(property),
  computed: false,
  optional: false,
  ...flags,
});
const callOf = (callee: Node, args: Node[] = [], optional = false): Node => ({
  type: "CallExpression",
  callee,
  arguments: args,
  optional,
});
const plus = (left: Node, right: Node, operator = "+"): Node => ({
  type: "BinaryExpression",
  operator,
  left,
  right,
});
const consoleCall = (method: string, args: Node[]) => callOf(member(id("console"), method), args);

// Builds the NodePath of the target node, with parentPath and listKey like Babel.
function pathOf(root: Node) {
  const visit = (node: Node, parentPath: unknown, listKey?: string): unknown => {
    const path = { node, parentPath, listKey };
    if (node.target) return path;
    for (const [key, value] of Object.entries(node)) {
      const children = Array.isArray(value) ? value : [value];
      for (const child of children) {
        if (child && typeof child === "object" && "type" in child) {
          const found = visit(child as Node, path, Array.isArray(value) ? key : undefined);
          if (found) return found;
        }
      }
    }
    return undefined;
  };
  const found = visit(root, undefined);
  if (!found) throw new Error("no target node");
  return found as any;
}

describe("Stryker console text ignorer", () => {
  const ignored = (root: Node) => consoleTextIgnorer.shouldIgnore(pathOf(root));

  test.each([
    ["a string argument", consoleCall("warn", [str("text", true), id("error")])],
    ["each console method", consoleCall("debug", [str("text", true)])],
    [
      "a string in a joined argument",
      consoleCall("error", [plus(plus(str("a", true), id("x")), str("b"))]),
    ],
    [
      "a template of names",
      consoleCall("log", [tpl([id("address"), member(id("game"), "id")], true)]),
    ],
    [
      "a template with this",
      consoleCall("info", [tpl([member({ type: "ThisExpression" }, "name")], true)]),
    ],
    [
      "a template with a key conversion",
      consoleCall("warn", [tpl([callOf(member(id("pda"), "toBase58"))], true)]),
    ],
    [
      "a string inside a template part",
      consoleCall("warn", [tpl([plus(str("a", true), id("b"))])]),
    ],
  ])("ignores %s", (_name, root) => {
    expect(ignored(root)).toBe(
      "Operator log text. Console output does not change what the bot does or shows to players.",
    );
  });

  test.each([
    [
      "a template with an optional read",
      consoleCall("warn", [tpl([member(id("a"), "b", { optional: true })], true)]),
    ],
    [
      "a template with a computed read",
      consoleCall("warn", [tpl([member(id("a"), "b", { computed: true })], true)]),
    ],
    [
      "a template with another method",
      consoleCall("warn", [tpl([callOf(member(id("s"), "trim"))], true)]),
    ],
    [
      "a template with an argument call",
      consoleCall("warn", [tpl([callOf(member(id("a"), "toString"), [id("radix")])], true)]),
    ],
    [
      "a template with an optional call",
      consoleCall("warn", [tpl([callOf(member(id("a"), "toString"), [], true)], true)]),
    ],
    ["a template with a sum", consoleCall("warn", [tpl([plus(id("a"), id("b"))], true)])],
    [
      "a string compared inside the argument",
      consoleCall("warn", [plus(str("a", true), id("b"), "===")]),
    ],
    [
      "a string passed to a nested call",
      consoleCall("warn", [callOf(id("format"), [str("a", true)])]),
    ],
    ["a string as the callee object", callOf(member(str("a", true), "warn"))],
    ["another logger", callOf(member(id("logger"), "warn"), [str("a", true)])],
    ["a console method that is not a log", consoleCall("table", [str("a", true)])],
    [
      "a computed console method",
      callOf(member(id("console"), "warn", { computed: true }), [str("a", true)]),
    ],
    ["a user message", callOf(member(id("ctx"), "reply"), [str("a", true)])],
    ["a node that is not text", consoleCall("warn", [{ ...id("error"), target: true }])],
  ])("keeps mutants in %s", (_name, root) => {
    expect(ignored(root)).toBeUndefined();
  });
});
