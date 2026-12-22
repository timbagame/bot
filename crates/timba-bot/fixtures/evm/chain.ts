/**
 * A made-up EVM chain and the oracle for its games, for `generate.ts`. The script of a flow says
 * how the chain changes. Every answer is written down.
 */
import {
  decodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  keccak256,
  numberToHex,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import {
  creationTypedData,
  gameIdFor,
  privateJoinTypedData,
  timbaAbi,
} from "@timbagame/protocol/evm/v0.1.0";

export const deployment = {
  chainId: 31337,
  address: `0x${"11".repeat(20)}` as Address,
  version: "0.1.0" as const,
};
export const TEST = { address: `0x${"22".repeat(20)}` as Address, symbol: "TEST", decimals: 6 };
export const USDC = { address: `0x${"33".repeat(20)}` as Address, symbol: "USDC", decimals: 6 };
export const TOKENS = [
  { ...TEST, minimumAmount: "100000" },
  { ...USDC, minimumAmount: "1000000" },
];
const operator = mnemonicToAccount("test test test test test test test test test test test junk");

export interface Game {
  creator: Address;
  minPlayers: number;
  maxPlayers: number;
  gameType: number;
  status: number;
  isPrivate: boolean;
  token: Address;
  expiresAt: number;
  lastEntryBlock: number;
  ticketAmount: bigint;
  totalAmount: bigint;
  commitment: Hex;
  participants: Address[];
}
export const NO_GAME: Game = {
  creator: zeroAddress,
  minPlayers: 0,
  maxPlayers: 0,
  gameType: 0,
  status: 0,
  isPrivate: false,
  token: zeroAddress,
  expiresAt: 0,
  lastEntryBlock: 0,
  ticketAmount: 0n,
  totalAmount: 0n,
  commitment: zeroHash,
  participants: [],
};
/** The method, its parameters, and the answer or the error of the node. */
export type RpcRow = [string, unknown[], { result: unknown } | { error: object }];
/** The path, the body, and the answer of the oracle. */
export type OracleRow = [string, unknown, unknown];

export class FakeChain {
  block = 100;
  time = 1_800_000_000;
  /** `undefined` for a chain from before EIP-1559. */
  baseFee: bigint | undefined = 7_000_000_001n;
  knowsPriority = true;
  coins = 10n ** 18n + 5n;
  balances: Record<Address, bigint> = { [TEST.address]: 12_345_678n, [USDC.address]: 0n };
  allowance = 0n;
  nonce = 0;
  creationNonce = 0n;
  games: Record<Hex, Game> = {};
  receipts: Record<Hex, { status: "0x0" | "0x1"; blockNumber: Hex }> = {};
  results: Record<Hex, { winner: Address; prize: string }> = {};
  /** The transactions that the nodes took, the newest last. */
  sent: Hex[] = [];
  rpcRows: RpcRow[] = [];
  oracleRows: OracleRow[] = [];

  /** Puts the last transaction into a block, and makes blocks after it. */
  land(status: "0x0" | "0x1" = "0x1", after = 1) {
    this.block += 1;
    this.time += 2;
    this.receipts[keccak256(this.sent.at(-1)!)] = { status, blockNumber: numberToHex(this.block) };
    this.block += after;
    this.time += 2 * after;
    this.nonce += 1;
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const text = init?.body ?? (input instanceof Request ? await input.text() : undefined);
    const body = text ? JSON.parse(String(text)) : undefined;
    if (url.host === "node.invalid") {
      const answer = this.rpc(body.method, body.params ?? []);
      this.rpcRows.push([body.method, body.params ?? [], answer]);
      return Response.json({ jsonrpc: "2.0", id: body.id, ...answer });
    }
    const answer = await this.oracle(url.pathname, body);
    this.oracleRows.push([url.pathname, body ?? null, answer]);
    return Response.json(answer);
  };

  latestBlock(): RpcRow {
    const block = {
      number: numberToHex(this.block),
      timestamp: numberToHex(this.time),
      transactions: [],
      ...(this.baseFee === undefined ? {} : { baseFeePerGas: numberToHex(this.baseFee) }),
    };
    return ["eth_getBlockByNumber", ["latest", false], { result: block }];
  }

  private rpc(method: string, params: any[]): { result: unknown } | { error: object } {
    switch (method) {
      case "eth_chainId":
        return { result: numberToHex(deployment.chainId) };
      case "eth_blockNumber":
        return { result: numberToHex(this.block) };
      case "eth_getBlockByNumber":
        return this.latestBlock()[2];
      case "eth_gasPrice":
        return { result: numberToHex((this.baseFee ?? 20_000_000_001n) + 1_500_000_000n) };
      case "eth_getBalance":
        return { result: numberToHex(this.coins) };
      case "eth_getTransactionCount":
        return { result: numberToHex(this.nonce) };
      case "eth_estimateGas":
        return { result: numberToHex(21_000 + 50 * params[0].data.length) };
      case "eth_getTransactionReceipt": {
        const receipt = this.receipts[params[0] as Hex];
        return { result: receipt ? { transactionHash: params[0], logs: [], ...receipt } : null };
      }
      case "eth_sendRawTransaction": {
        const raw = params[0] as Hex;
        if (this.sent.includes(raw)) return { error: { code: -32000, message: "already known" } };
        this.sent.push(raw);
        return { result: keccak256(raw) };
      }
      case "eth_maxPriorityFeePerGas":
        if (this.knowsPriority) return { result: numberToHex(1_000_000_003n) };
        break;
      case "eth_call":
        if (params[0].to) return { result: this.read(params[0].to, params[0].data) };
    }
    return { error: { code: -32601, message: `the method ${method} does not exist` } };
  }

  private read(to: Address, data: Hex): Hex {
    if (to.toLowerCase() !== deployment.address) {
      const { functionName } = decodeFunctionData({ abi: erc20Abi, data });
      const token = TOKENS.find((token) => token.address === to.toLowerCase())!.address;
      const result = functionName === "allowance" ? this.allowance : this.balances[token]!;
      return encodeFunctionResult({ abi: erc20Abi, functionName: "balanceOf", result });
    }
    const { functionName, args } = decodeFunctionData({ abi: timbaAbi, data });
    const results: Record<string, unknown> = {
      getGame: this.games[args?.[0] as Hex] ?? NO_GAME,
      config: [5, 300, 300, 86_400, 100],
      owner: operator.address,
      creationNonces: this.creationNonce,
    };
    return encodeFunctionResult({
      abi: timbaAbi,
      functionName,
      result: results[functionName],
    } as never);
  }

  async oracle(path: string, body: any): Promise<unknown> {
    if (path === "/evm/config") return { ...deployment, confirmations: 2, tokens: TOKENS };
    if (path === "/evm/authorize") {
      const { proof: _, ...terms } = body;
      const nonce = BigInt(terms.nonce);
      const gameId = gameIdFor(deployment, terms.creator, nonce);
      const request = { ...terms, commitment: keccak256(gameId) };
      const typed = { ...request, amount: BigInt(terms.amount), nonce };
      typed.deadline = BigInt(terms.deadline);
      const signature = await operator.signTypedData(creationTypedData(deployment, typed));
      return { gameId, request, signature };
    }
    if (path === "/evm/private-join") {
      const { gameId, player, deadline } = body;
      const join = privateJoinTypedData(deployment, gameId, player, BigInt(deadline));
      return { deadline, signature: await operator.signTypedData(join) };
    }
    const result = this.results[path.replace("/evm/games/", "") as Hex];
    const event = { kind: "completed", ...result };
    const events = [{ transactionHash: toHex(1, { size: 32 }), event: { kind: "created" } }];
    return {
      events: result ? [...events, { transactionHash: toHex(2, { size: 32 }), event }] : events,
    };
  }
}
