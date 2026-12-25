# Timba bot

**The Telegram bot for playing Timba coinflips and giveaways.**

[Timba](https://timba.cc) is a platform for multiplayer coinflips and giveaways played on the web or in Telegram.
This bot is the Telegram side: [@playtimbabot](https://t.me/playtimbabot).
Players get an in-bot wallet, create and join games in their groups, and the contracts pay the winner.

| Chain  | Status                            | Docs                     |
| ------ | --------------------------------- | ------------------------ |
| Solana | Live                              | This README              |
| EVM    | Opt-in, needs its own config file | [EVM guide](docs/evm.md) |

## Trust model

- **Wallets are custodial.** The bot derives every user's wallet from its own mnemonic and the user's Telegram ID, and signs transactions for them. Whoever holds the mnemonic controls every in-bot wallet.
- **The oracle is trusted.** Game secrets live in the [oracle](https://github.com/timbagame/oracle), never in the bot. See the [contracts security policy](https://github.com/timbagame/contracts/blob/main/SECURITY.md) for the on-chain side.
- **Private keys stay private.** **Private Key** in the wallet menu only works in a private chat, after a confirmation. The key message is deleted after one minute.

## Commands

The Telegram `/` menu lists only the main command names. Aliases (`/start`, `/cf`, `/ga`, `/rain`, `/wh`, `/lb`, `/gb`, `/tb`, `/default`, `/config`, `/configs`) still work. Private chats hide `/leaderboard` and `/tipboard`, and groups hide `/deposit`.

### Wallet

- `/balance` or `/wallet` (`/start`): open your wallet
- `/deposit`: add funds (private chat only). See [Lightning deposits](docs/lightning-deposits.md).
- `/withdraw <address> <amount> [token]` (`/wh`): send tokens to another wallet
- `/tip @username <amount> [token]`: tip by tagging or replying to a user
- `/tips`: tips you sent and received in the last 30 days; in a group, only the ones made there
- `/tipboard` (`/tb`): a group's top senders and receivers of tips, by dollars, in the last 30 days

### Games

- `/coinflip <amount> [token] [players]` (`/cf`): create a coinflip.
  - In a group, name up to five people (`/cf <amount> [token] @username [@username...]`) or reply to someone's message to challenge them.
  - A challenge is private: only the named players can accept. It's drawn once all of them accept, and refunded if it expires first.
- `/giveaway <amount> [token] [players]` (`/ga`): create a giveaway
- `/faucet <amount> [token] [users]` (`/rain`): first-come token drop
- `/active`, `/public`, `/games`: active, public and recent games
- `/leaderboard` (`/lb`), `/globalboard` (`/gb`): group and global leaderboards

### Chat and info

- `/settings` (`/default`, `/config`, `/configs`): chat defaults for token, players, privacy, media, timeout, notifications and buy alerts
- `/help`: command guide
- `/oracle`: fees and game limits (not in the menu)

### Operator

- `/finance`: private revenue, expense and profit report, only for the finance admin in a private chat
- `timba-bot <command>`: database and wallet maintenance (in production, `podman exec bot timba-bot <command>`, see `timba-bot --help`)

## How a game works

1. **Create.** The bot asks the [oracle](https://github.com/timbagame/oracle) for a commitment and checks its token policy. It builds the creation transaction, gets the oracle's signature, then signs and sends it as the creator.
2. **Join.** Players join from the game card until it's full or expires.
3. **Settle.** The oracle reveals the secret on chain. The program checks it, picks the winner and pays out.

Creation is sent once and recovered after crashes or dropped transactions without charging twice. See [game creation recovery](docs/game-creation-recovery.md).

## Configuration

Copy [`.env.example`](.env.example) to `.env`. The main settings:

| Setting                 | What it does                                               |
| ----------------------- | ---------------------------------------------------------- |
| `TELEGRAM_TOKEN`        | Bot token from BotFather                                   |
| `SOLANA_NETWORK`        | RPC endpoints, tried in order. Use at least two providers. |
| `CONTRACT_VERSION`      | `0.2.0` or `0.3.0`, matching the deployed program          |
| `ORACLE_API_URL`        | Oracle API address                                         |
| `JUPITER_API_KEY`       | Jupiter API key for prices and swaps                       |
| `HELIUS_REBATE_ADDRESS` | Optional address for Helius transaction rebates            |

The wallet mnemonic and the oracle API token are read from `secrets/bot-mnemonic` and `secrets/oracle-api-token` (mode `600`). The token must match the oracle's.

`TELEGRAM_API_ROOT`, `JUPITER_PRICE_URL` and `SOLANA_WS_ENDPOINT` override the Telegram API, price and WebSocket endpoints.

## Run it locally

You need the Rust toolchain in `rust-toolchain.toml`, which `rustup` installs by itself. The bot reads its settings from the environment, so load `.env` before you start it.

```bash
cp .env.example .env
set -a; . ./.env; set +a
export MNEMONIC_FILE=secrets/bot-mnemonic ORACLE_API_TOKEN_FILE=secrets/oracle-api-token
cargo run --release --bin timba-bot
```

## Deployment

See [MAINNET_DEPLOYMENT.md](MAINNET_DEPLOYMENT.md) for the rootless Podman setup.

## Reporting a vulnerability

- **Don't open a public issue** for security problems.
- **Report privately** through this repository's [Security tab](https://github.com/timbagame/bot/security/advisories/new).
- **Never post** mnemonics, private keys or API tokens.

## Related

- **[timbagame/contracts](https://github.com/timbagame/contracts):** the Solana and EVM programs
- **[timbagame/oracle](https://github.com/timbagame/oracle):** secrets, game approval and settlement
- **[timbagame/protocol](https://github.com/timbagame/protocol):** shared clients, API schemas and winner verification
- **[timba.cc](https://timba.cc):** play on the web and verify games

## Development

[How the bot works](docs/architecture.md) has the rules for the code and the behavior that is easy to break.

<details>
<summary>Checks and code layout</summary>

Run the same checks as CI:

```bash
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
mkdir -p coverage && cargo llvm-cov --workspace --locked --lcov --output-path coverage/rust-lcov.info
python3 scripts/check-rust-coverage.py coverage/rust-lcov.info rust-coverage-scope.json
```

CI requires full line coverage of the bot. Mutation testing checks that the tests notice when the code changes. It changes the lines of a branch a little, one change at a time, and runs the tests. It needs `cargo-mutants` and `cargo-nextest`:

```bash
scripts/rust-mutants.sh origin/main
```

It never blocks a merge. On a pull request, one comment lists the changes no test noticed.

[parity](crates/parity/README.md) plays whole scenarios with an image of the bot against fake services, and compares every message, transaction and database row with the recorded ones.

```
crates/
├── timba-bot/      # the bot
│   └── src/
│       ├── router/     # which handler takes an update
│       ├── handlers/   # commands, menus and buttons
│       ├── games/      # creation, joins, refunds, recovery
│       ├── wallet/     # keys, payments, balances
│       ├── tokens/     # token names, amounts, checks
│       ├── store/      # the SQLite databases
│       └── telegram/   # calls to Telegram
├── timba-runtime/  # Solana RPC, transactions, HTTP server, logging
└── parity/         # the scenarios
wrapped/            # Timba Wrapped, a separate web service (JavaScript)
```

</details>
