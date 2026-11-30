// @ts-check
// Stryker ignorers: mutants inside these nodes cannot change what the bot does.

/** Names of trace helpers that print only when debug logging is turned on. */
export const DEBUG_TRACE_FUNCTIONS = new Set(["debugLog"]);

/** @type {import("@stryker-mutator/api/ignore").Ignorer} */
export const debugTraceIgnorer = {
  shouldIgnore(path) {
    /** @type {any} */
    const node = /** @type {any} */ (path).node;
    if (
      node?.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      DEBUG_TRACE_FUNCTIONS.has(node.callee.name)
    ) {
      return "Debug trace text. It prints only with TIMBA_DEBUG=true and its arguments have no side effects.";
    }
    return undefined;
  },
};

// The same object that declareValuePlugin(PluginKind.Ignore, ...) from @stryker-mutator/api builds.
export const strykerPlugins = [{ kind: "Ignore", name: "debug-trace", value: debugTraceIgnorer }];
