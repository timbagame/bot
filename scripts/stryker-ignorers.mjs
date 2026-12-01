// @ts-check
// Stryker ignorers: mutants inside these nodes cannot change what the bot does.

/** Names of trace helpers that print only when debug logging is turned on. */
export const DEBUG_TRACE_FUNCTIONS = new Set(["debugLog"]);

/** Console methods whose text goes only to the operator log. */
export const CONSOLE_LOG_METHODS = new Set(["log", "info", "warn", "error", "debug"]);

/** Methods that no Stryker mutator changes. They only convert a key or value to text. */
const PLAIN_TEXT_METHODS = new Set(["toBase58", "toString"]);

/**
 * True for a plain, non-optional `a.b` read of a plain value.
 * @param {any} node
 * @returns {boolean}
 */
const isPlainMember = (node) =>
  node?.type === "MemberExpression" &&
  !node.computed &&
  !node.optional &&
  node.property?.type === "Identifier" &&
  isPlainValue(node.object);

/**
 * True for a value that has no mutants of its own: a name, `this`, a plain `a.b`
 * read, or `a.toBase58()` / `a.toString()` without arguments. A template literal
 * made only of these can be ignored as a whole.
 * @param {any} node
 * @returns {boolean}
 */
const isPlainValue = (node) =>
  node?.type === "Identifier" ||
  node?.type === "ThisExpression" ||
  isPlainMember(node) ||
  (node?.type === "CallExpression" &&
    !node.optional &&
    node.arguments.length === 0 &&
    isPlainMember(node.callee) &&
    PLAIN_TEXT_METHODS.has(node.callee.property.name));

/**
 * @param {any} node
 * @returns {boolean}
 */
const isConsoleLogCall = (node) =>
  node?.type === "CallExpression" &&
  node.callee?.type === "MemberExpression" &&
  !node.callee.computed &&
  node.callee.object?.type === "Identifier" &&
  node.callee.object.name === "console" &&
  node.callee.property?.type === "Identifier" &&
  CONSOLE_LOG_METHODS.has(node.callee.property.name);

/**
 * True for a debug trace call: `debugLog(...)`.
 * @param {any} node
 * @returns {boolean}
 */
const isDebugTraceCall = (node) =>
  node?.type === "CallExpression" &&
  node.callee?.type === "Identifier" &&
  DEBUG_TRACE_FUNCTIONS.has(node.callee.name);

/**
 * True for an argument that is only text: a string, a number, a plain value, a
 * template literal of plain values, or a `+` join of these.
 * @param {any} node
 * @returns {boolean}
 */
const isPlainText = (node) =>
  node?.type === "StringLiteral" ||
  node?.type === "NumericLiteral" ||
  (node?.type === "TemplateLiteral" && node.expressions.every(isPlainValue)) ||
  (node?.type === "BinaryExpression" &&
    node.operator === "+" &&
    isPlainText(node.left) &&
    isPlainText(node.right)) ||
  isPlainValue(node);

/**
 * True for a debug trace call whose arguments are all text or plain values.
 * @param {any} node
 * @returns {boolean}
 */
const isPlainDebugTrace = (node) => isDebugTraceCall(node) && node.arguments.every(isPlainText);

/**
 * Ignores a whole debug trace call only when every argument is text or a plain
 * value, so the call has no side effects. Text in other trace calls is still
 * ignored by the log text ignorer, and their other mutants are tested.
 * The statement that holds such a call is ignored too: the CallExpression
 * mutator removes a call statement as a whole, so its mutant sits on the
 * statement and not on the call.
 * @type {import("@stryker-mutator/api/ignore").Ignorer}
 */
export const debugTraceIgnorer = {
  shouldIgnore(path) {
    /** @type {any} */
    const node = /** @type {any} */ (path).node;
    if (
      isPlainDebugTrace(node) ||
      (node?.type === "ExpressionStatement" && isPlainDebugTrace(node.expression))
    ) {
      return "Debug trace text. It prints only with TIMBA_DEBUG=true, and every argument is text or a plain value.";
    }
    return undefined;
  },
};

/**
 * Ignores only text literals in console and debug trace arguments. Other mutants in the same call,
 * such as a changed condition or a missing optional read, are still tested.
 * @type {import("@stryker-mutator/api/ignore").Ignorer}
 */
export const consoleTextIgnorer = {
  shouldIgnore(path) {
    /** @type {any} */
    let current = path;
    const node = current?.node;
    const isText =
      node?.type === "StringLiteral" ||
      (node?.type === "TemplateLiteral" && node.expressions.every(isPlainValue));
    if (!isText) {
      return undefined;
    }
    // Walk up through string joins and template parts to the call argument.
    while (
      current.parentPath?.node?.type === "TemplateLiteral" ||
      (current.parentPath?.node?.type === "BinaryExpression" &&
        current.parentPath.node.operator === "+")
    ) {
      current = current.parentPath;
    }
    const call = current.parentPath?.node;
    if (current.listKey === "arguments" && (isConsoleLogCall(call) || isDebugTraceCall(call))) {
      return "Operator log text. Log output does not change what the bot does or shows to players.";
    }
    return undefined;
  },
};

// The same objects that declareValuePlugin(PluginKind.Ignore, ...) from @stryker-mutator/api builds.
export const strykerPlugins = [
  { kind: "Ignore", name: "debug-trace", value: debugTraceIgnorer },
  { kind: "Ignore", name: "console-text", value: consoleTextIgnorer },
];
