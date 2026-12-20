/** Fail on the second traversal, before an unbounded walk hits the runner's recursion limit. */
export function cyclicRpcError(message: string, logs?: string[]): Error {
  const error = new Error(message);
  const cause = logs ? { cause: error, logs } : error;
  let visited = false;
  Object.defineProperty(error, "cause", {
    get() {
      if (visited) throw new Error("Revisited a cyclic RPC cause");
      visited = true;
      return cause;
    },
  });
  return error;
}
