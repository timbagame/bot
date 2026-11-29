/** Route only new commands. Existing callbacks carry their original chain identity. */
export function routeNetworkCommand(text: string, username: string, network: "solana" | "evm") {
  const parsed = /^\/([a-z]+)(?:@([a-z0-9_]+))?(?:\s+(.*))?$/is.exec(text);
  if (
    network !== "evm" ||
    !parsed ||
    (parsed[2] && parsed[2].toLowerCase() !== username.toLowerCase())
  )
    return null;
  const name = parsed[1]!.toLowerCase();
  const aliases = {
    cf: "ecf",
    coinflip: "ecf",
    ga: "egiveaway",
    giveaway: "egiveaway",
    balance: "evm",
    wallet: "evm",
    invite: "einvite",
    withdraw: "ewithdraw",
    wh: "ewithdraw",
  };
  const command = Object.hasOwn(aliases, name)
    ? aliases[name as keyof typeof aliases]
    : name === "start" && !parsed[3]
      ? "evm"
      : undefined;
  if (!command) return null;
  let args = parsed[3] ?? "";
  if (command === "ewithdraw") {
    // A split without a limit always contains the first field, even when it is empty.
    const fields = args.trim().split(/\s+/) as [string, string?, string?];
    const [address, amount = "", symbol = "ETH"] = fields;
    args = `${symbol} ${amount} ${address}`;
  }
  return { command, args };
}
