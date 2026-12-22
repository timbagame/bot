# parity

Proves that two builds of the bot behave the same. The tool starts fake services, starts a bot image in a container without a route to the internet, plays scenarios, and writes one transcript per scenario. A second mode compares transcripts and explains the differences.

The transcripts of the TypeScript bot are in [transcripts](transcripts). They are the reference. [COVERAGE.md](COVERAGE.md) lists what has a scenario.

## Run it

This command records every scenario with an image and compares the result with the reference:

```sh
cargo build -p parity
target/debug/parity check --image localhost/timba-bot:rust
```

It ends with an error when a scenario fails or when there is a difference that [differences.toml](#deliberate-differences) does not explain. A name after the options plays only that scenario.

| Command                          | What it does                                                              |
| -------------------------------- | ------------------------------------------------------------------------- |
| `parity check [names]`           | Records an image and compares it with the reference                       |
| `parity record [names]`          | Records an image into `transcripts/`, or into another folder with `--out` |
| `parity compare REFERENCE OTHER` | Compares two folders with transcripts                                     |
| `parity coverage`                | Writes `COVERAGE.md` and prints what has no scenario                      |

`--image` is the bot image (`localhost/timba-bot:smoke`), `--jobs` how many scenarios run at once, and `--work` the folder for files of the run (`target/parity`). All scenarios take 3 to 6 minutes with `--jobs 8`. Two runs at the same time need different `--work` folders. `--after-restart` is another image that takes over at each restart of a scenario, to check that one bot can finish what the other began. After a run, `target/parity/<scenario>/` has the log of the bot (`bot.log`), every request and answer (`events.jsonl`) and the databases (`state/`).

The host needs Linux on x86-64, podman with pasta, and `cc`.

## How it works

- **Network.** The fakes listen on loopback ports of the host. The bot container uses a pasta network that forwards three ports to them and binds every other connection to its own loopback device, so nothing in the container can reach the internet. `--add-host` sends the names of all services to the fakes. The hosts file of the host is not copied.
- **TLS.** The bot calls some hosts with fixed names (`api.jup.ag`, `api.geckoterminal.com`, `api.dexscreener.com`, `ff.io`, `api.mainnet-beta.solana.com`). Each run makes a new certificate authority. The bot trusts it through `NODE_EXTRA_CA_CERTS` (Bun) or `SSL_CERT_FILE` (Rust).
- **Chain.** The Solana fake keeps accounts in memory and runs the instructions that the bot uses: system, token, Token-2022, associated token account, and the Timba program in contracts 0.2.0 and 0.3.0. Transactions need valid signatures, a fresh blockhash and enough money for the fee.
- **EVM chain.** Only for scenarios with `[evm]`, whose bot gets an `EVM_BOT_CONFIG_FILE`. The fake keeps balances, tokens and the Timba contract in memory, makes a block every 2 seconds, and checks signatures, nonces and fees of transactions. It also answers the `/evm/` routes of the oracle.
- **Clock.** `clock/clock.c` is preloaded into the bot. The clock stands still while the bot works. When the bot only waits for timers, the harness moves the clock to the end of the shortest wait. A timer of 3 seconds ends after exactly 3 seconds, one day passes in moments, and a slow machine gives the same transcript.
- **Steps.** A step starts about 10 seconds after the one before and ends after 7 seconds of bot time without work. The exact times are odd (10.257 s, 20.264 s, …), so that no timer of the bot ends at the start of a step.

## Notes for the Rust bot

- The image needs a glibc binary that is linked dynamically. The preloaded library cannot control a static musl binary.
- The library controls `clock_gettime`, `epoll_wait`, `epoll_pwait`, `epoll_pwait2`, timed waits of threads and `clock_nanosleep`. Tokio timers work, because they end in `epoll_wait`.
- `advance` jumps over many ticks of an interval. A tokio `interval` runs all missed ticks at once by default. Set `MissedTickBehavior::Delay` or `Skip`.
- The environment of the bot is the list in `src/bot.rs`. The harness reads the databases in `/state` after the bot ends.
- The recorder joins calls that mean the same: `reply_to_message_id` and `reply_parameters`, JSON and multipart, empty rows of buttons, and the order of fields.

## Scenarios

A scenario is a TOML file in [scenarios](scenarios). The name of the file is the name of the scenario.

```toml
title = "A tip that the first node refuses"
covers = ["failure: node failover"]

steps = [
  { from = "ana", say = "/balance", expect = ["USDC: 50"] },
  { from = "ana", chat = "club", say = "/tip @[beto] 1 USDC", transactions = 1, fault = { service = "alpha", call = "sendTransaction", refuse = { status = 503 } } },
  { advance = "10m" },
]

[users.ana]
sol = "3"
```

`covers` names the prompts, jobs and failures of `coverage.toml` that the steps cover. Commands, buttons and endpoints are found by themselves. Other fields of the file:

| Field             | Meaning                                                                          |
| ----------------- | -------------------------------------------------------------------------------- |
| `contract`        | `"0.2.0"` (default) or `"0.3.0"`                                                 |
| `env`             | Environment variables. An empty value removes the variable                       |
| `users`, `groups` | Changes one of the usual people or groups, or adds one                           |
| `tokens`          | Adds tokens: price, decimals, `playable`, `token_2022`, `transfer_hook` and more |
| `operator`        | SOL and tokens of the oracle operator                                            |
| `evm`             | Turns the EVM chain on. `[evm.wallets]` has the money of people on it            |

The usual people are `ana` (2 SOL, 50 USDC, 10 000 TIMBA, owner of the group `club`), `beto` (2 SOL, 50 USDC), `caro` (2 SOL, no username), `dino` (no money) and `root` (admin of the bot). `/finance` answers only the Telegram id 5162530, which is in the code of the bot.

### What a step can do

`src/scenario.rs` explains every field. The most used ones:

| Field                                | Meaning                                                                                       |
| ------------------------------------ | --------------------------------------------------------------------------------------------- |
| `from`, `chat`                       | The person, and the group. Without `chat` it is the private chat                              |
| `say`, `reply`, `media`              | Sends a message, answers the newest question of the bot, sends a file                         |
| `to`                                 | The message that `say` answers, by a part of its text                                         |
| `press`                              | A button by a part of its label, by `data:` and the start of its data, or `raw:` for any data |
| `together`                           | Several people act at the same moment                                                         |
| `deliveries`, `raw_update`, `fields` | The same update more than once, any update, extra fields of a message                         |
| `advance`                            | Moves the clock: `"90s"`, `"15m"`, `"2h"`, `"1d"`                                             |
| `restart`                            | `clean`, `crash`, `stop`, `kill` or `start`                                                   |
| `fault`, `clear_faults`              | Trouble with a service, and its end                                                           |
| `chain`                              | The next transaction fails, deposits, other apps, expired blockhashes, the oracle settles     |
| `evm`                                | The same for the EVM chain: `next`, `land_waiting`, `replace` and `complete`                  |
| `market`, `lightning`                | Prices and buys, status of a Lightning order                                                  |
| `http`                               | Calls the internal server of the bot                                                          |
| `expect`, `transactions`             | Text that a call of this step must have, and the number of transactions                       |

Texts can have placeholders: `@[beto]` mentions a person without a username, `{beto}` is a wallet, `{id:ana}` a Telegram id, `{mint:USDC}` a token, `{game}` the newest game, `{tx}` the newest transaction and `{outside}` a wallet of nobody. On the EVM chain these are `{evm:beto}`, `{evm:game}` and `{evm:outside}`.

A fault has a `service` (`telegram`, `rpc` for both nodes, `alpha`, `beta`, `mainnet`, `evm` for both nodes of that chain, `evm-alpha`, `evm-beta`, `oracle`, `jupiter`, `geckoterminal`, `dexscreener` or `fixedfloat`), and optional `call`, `contains`, `times` (default 1, and 0 means until `clear_faults`) and `spare` (how many of the `times` may find no request, default 0). It does one of these:

| Effect                                                   | Meaning                                                |
| -------------------------------------------------------- | ------------------------------------------------------ |
| `refuse = { status = 429, text = "…", retry_after = 3 }` | An error answer. `code` gives an error inside JSON-RPC |
| `lose = "request"` or `lose = "answer"`                  | The connection breaks before or after the work         |
| `hang = true`                                            | The service takes the request and never answers        |
| `kill = "request"` or `kill = "answer"`                  | The bot dies before or after the work                  |

A fault that no request used is an error of the scenario.

## Transcripts

Each step shows the transactions with their effect on balances, the calls to Telegram for each chat, and the calls to other services (`writes` in order, `reads` and `lookups` as sorted sets). At the end come the money and the games on the EVM chain, if the scenario has one, and the rows of every SQLite table.

Reads from the nodes, and the question of which tokens games on the EVM chain take, are not in the transcript, because two libraries ask in different ways. `events.jsonl` has them.

Values that differ between two runs become labels. The same value has the same label in the whole transcript:

| Label                                    | Value                                                                |
| ---------------------------------------- | -------------------------------------------------------------------- |
| `{ana's wallet}`, `{USDC mint}`          | Known addresses                                                      |
| `{address 2}`, `{game 1}`, `{tx 3}`      | Other addresses, games and signatures, in order of appearance        |
| `{id 4}`                                 | Random ids                                                           |
| `{ms: step 3 +1h}`, `{s: …}`, `{iso: …}` | A time in or relative to a step, in milliseconds, seconds or as text |
| `{memory}`                               | Memory of the process in `/status`                                   |

The order of calls to different chats is chance, so every chat has its own list. The order inside one chat is part of the transcript.

## Comparison

`compare` pairs the calls of both sides, and names the scenario, the step, the place and the kind of each difference: missing, extra, moved or changed. A label may have another number when it has it everywhere. Differences in transactions are marked `[MONEY]`.

### Deliberate differences

`differences.toml` in this folder explains differences that are wanted, so that `check` accepts them:

```toml
[[difference]]
scenario = "tip-same-twice"
place = "step 2*"           # `*` stands for any text
reference = "sent"          # optional: text of the TypeScript bot
candidate = "already sent"  # optional: text of the Rust bot
reason = "Two equal tips must not share one transaction"
```

## Noise

Two recordings of one image are equal. These sources of noise were removed:

1. **Time.** The clock of the bot stands still while it works, see above.
2. **Order of parallel work.** One list per chat, and sorted reads.
3. **Random values.** Labels, see above. Wallets, mints and keys of the fakes are the same in every run.
4. **The hosts file.** Podman copies `/etc/hosts` of the host. The bot reads it for every connection, and a long one made the bot slow.
5. **Threads of the harness.** Every scenario has one thread for the fakes and for the look at the bot. So an answer is never held back while the bot looks idle.
6. **Notices of the chain.** They go out when the bot is idle. Otherwise chance decides if the bot handles the log of a transaction or the call of the oracle first.
7. **Memory** in `/status`.

A difference that shows only sometimes is a bug of the harness or a real race of the bot. Find out which one before you change the scenario.

## Update the reference

After a wanted change of the TypeScript bot, build its image and run `parity record --image <image>` and `parity coverage`. Review the diff of `transcripts/` like code. Format the files of this folder with Prettier.
