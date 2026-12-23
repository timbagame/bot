# Coverage

Made by `parity coverage` from 66 scenarios. Do not edit it: change `coverage.toml`.

## Commands: 34 of 34

| Name | What it is | Scenarios |
| --- | --- | --- |
| `active` | Games in progress | error-names, game-message-lost, group-moves, lists, 1 more |
| `balance` | Wallet balances | completion-restart, completion-trouble, error-names, evm-settings, 31 more |
| `cf` | Alias of coinflip | cleanup, completion-restart, completion-trouble, error-names, 21 more |
| `coinflip` | Creates a coinflip | evm-setup-coinflip, game-coinflip, game-coinflip-v3, game-named, 6 more |
| `config` | Alias of settings | settings-buttons |
| `configs` | Alias of settings | help-and-others |
| `default` | Alias of settings | settings-prompts |
| `deposit` | Ways to add money | help-and-others, lightning, lightning-trouble, wallet-menus |
| `evm` | Wallet on the EVM chain | evm-giveaway, evm-settings, evm-withdraw |
| `faucet` | Gives tokens to the first people who claim | error-names, faucet, faucet-restart, updates-again |
| `finance` | Income report for the finance admin | admin, finance |
| `ga` | Alias of giveaway | evm-giveaway, evm-refund, evm-token-choice, game-named, 3 more |
| `games` | Recent games of a person | cleanup, completion-restart, error-names, game-coinflip, 5 more |
| `gb` | Alias of globalboard | lists |
| `giveaway` | Creates a giveaway | evm-giveaway, game-coinflip-v3, game-setup-giveaway, giveaway |
| `globalboard` | Best players of all groups | lists |
| `help` | Help text | help-and-others, trouble-hang, trouble-telegram, updates |
| `invite` | Invites a person to a private game on the EVM chain | evm-giveaway, evm-settings |
| `lb` | Alias of leaderboard | lists |
| `leaderboard` | Best players of a group | lists |
| `oracle` | Oracle settings for admins | admin |
| `public` | Open public games | error-names, lists |
| `rain` | Alias of faucet | faucet |
| `settings` | Settings of a chat | buy-alerts, error-names, evm-giveaway, evm-settings, 5 more |
| `start` | Opens the wallet, or a swap from a buy alert link | buy-alerts, evm-settings, help-and-others, start-balance-tip, 2 more |
| `status` | Health report for admins | admin |
| `tb` | Alias of tipboard | tips |
| `tip` | Sends money to a person | error-names, evm-settings, prices-and-rules, start-balance-tip, 12 more |
| `tipboard` | Best tippers of a group | error-names, tips |
| `tips` | Recent tips of a person | error-names, tips |
| `wallet` | Wallet menu | cleanup, evm-settings, finance, help-and-others, 13 more |
| `wh` | Alias of withdraw | evm-withdraw, withdraw-command |
| `withdraw` | Sends money to an address | error-names, evm-restart, evm-trouble, evm-withdraw, 4 more |
| `wrappedlaunch` | Announces Wrapped to a group | admin |

## Buttons: 99 of 99

| Name | What it is | Scenarios |
| --- | --- | --- |
| `active_list:noop` | Heading in /active | lists |
| `active_page:` | Pages of /active | lists |
| `back_to_amounts_` | Game setup: back to the stakes | game-setup-coinflip |
| `buy_alert_` | Buys the token of a buy alert | buy-alerts |
| `cancel_game_setup_` | Closes the game setup | game-setup-coinflip |
| `cancel_send_` | Cancels the transfer | withdraw-sol |
| `cg\|` | Creates the game | game-setup-coinflip, game-setup-giveaway, old-buttons |
| `chat_defaults_buy_alerts` | Buy alerts | buy-alerts, settings-buttons, settings-prompts |
| `chat_defaults_buy_alerts_media` | Media of buy alerts | settings-buttons |
| `chat_defaults_cancel` | Back to the chat settings | settings-buttons |
| `chat_defaults_clear_` | Restores a default | settings-buttons, settings-prompts |
| `chat_defaults_coinflip` | Default players of coinflips | settings-prompts |
| `chat_defaults_disable_video_` | Turns media off | settings-buttons |
| `chat_defaults_game_` | Settings of one kind of game | settings-buttons, settings-prompts |
| `chat_defaults_giveaway` | Default players of giveaways | settings-prompts |
| `chat_defaults_join_notifications` | Join messages | settings-buttons, settings-prompts |
| `chat_defaults_privacy_` | Default privacy | settings-buttons |
| `chat_defaults_public_game_feed` | Feed of public games | settings-buttons |
| `chat_defaults_set_buy_alerts_min_` | Smallest buy that gives an alert | buy-alerts, settings-buttons |
| `chat_defaults_set_buy_alerts_min_custom` | Smallest buy by text | settings-prompts |
| `chat_defaults_set_buy_alerts_o` | Turns buy alerts on or off | buy-alerts, settings-buttons |
| `chat_defaults_set_join_external_` | Join messages for games of other groups | settings-buttons |
| `chat_defaults_set_join_rate_` | How often joins are shown | settings-buttons |
| `chat_defaults_set_join_rate_custom` | How often joins are shown, by text | settings-prompts |
| `chat_defaults_set_privacy_` | Sets the default privacy | settings-buttons |
| `chat_defaults_set_public_game_feed_` | Turns the feed on or off | settings-buttons |
| `chat_defaults_set_video_` | Sets media | settings-prompts |
| `chat_defaults_timeout` | Default timeout of a chat | settings-prompts |
| `chat_defaults_token` | Default token of a chat | buy-alerts, group-moves, settings-prompts |
| `chat_defaults_video_` | Media of a kind of game | settings-buttons, settings-prompts |
| `cmd_privatekey` | Asks before it shows the private key | wallet-menus |
| `cmd_swap` | Swap menu | finance, swap, swap-restart, swap-trouble |
| `cmd_unwrap` | Unwrap menu | wrap |
| `cmd_withdraw` | Withdraw menu | cleanup, token-2022, trouble-telegram, updates, 3 more |
| `cmd_wrap` | Wrap menu | wrap |
| `cm\|` | Game setup: more or fewer players | game-setup-coinflip, game-setup-giveaway |
| `confirm_privatekey` | Shows the private key | wallet-menus |
| `confirm_send_` | Sends the money | token-2022, updates, withdraw-sol, withdraw-token |
| `confirm_swap_` | Swaps | finance, swap, swap-restart, swap-trouble, 1 more |
| `confirm_unwrap_` | Unwraps SOL | wrap |
| `confirm_wrap_` | Wraps SOL | wrap |
| `ct\|` | Game setup: more or less time | game-setup-coinflip, game-setup-giveaway |
| `custom_amount_` | Game setup: stake by text | game-setup-coinflip |
| `custom_players_` | Game setup: players by text, long form | old-buttons |
| `cv\|` | Game setup: public or private | game-setup-coinflip, game-setup-giveaway |
| `deposit_solana` | Deposit on Solana | wallet-menus |
| `evm:c:` | Closes a game on the EVM chain | evm-coinflip, evm-refund |
| `evm:j:` | Joins a game on the EVM chain | evm-coinflip, evm-giveaway, evm-refund, evm-restart, 1 more |
| `evm:r:` | Refunds a player on the EVM chain | evm-coinflip, evm-refund |
| `evm:w:` | Confirms a withdrawal on the EVM chain | evm-restart, evm-trouble, evm-withdraw |
| `evm:x:` | Cancels a withdrawal on the EVM chain | evm-withdraw |
| `evm_wallet_refresh` | Refreshes the wallet on the EVM chain | evm-settings |
| `evm_wallet_withdraw` | How to withdraw on the EVM chain | evm-settings |
| `evs:` | Game setup on the EVM chain | evm-giveaway, evm-setup-coinflip |
| `faucet:cancel:` | Closes a faucet | faucet |
| `faucet:claim:` | Claims from a faucet | error-names, faucet, faucet-restart, updates-again |
| `finance:` | Time range of /finance | finance |
| `game_choice:` | Chooses the chain of a token that both have | evm-token-choice |
| `game_network` | Networks of a chat | evm-giveaway, evm-settings, evm-setup-coinflip, evm-token-choice, 1 more |
| `game_network:` | Chooses the network of a chat | evm-giveaway, evm-settings, evm-setup-coinflip, evm-token-choice, 1 more |
| `game_network_token` | Tokens of a chat on the EVM chain | evm-settings |
| `game_token:` | Chooses the token of a chat on the EVM chain | evm-settings |
| `games_refresh:` | Refreshes /games | game-coinflip, lists |
| `games_tab:` | Tabs and pages of /games | game-refund-alone, lists |
| `ga\|` | Game setup: stake | game-setup-coinflip, game-setup-giveaway |
| `gcp\|` | Game setup: players by text | game-setup-coinflip, game-setup-giveaway |
| `gp\|` | Game setup: players | game-setup-coinflip, game-setup-giveaway |
| `join_` | Joins a game | cleanup, completion-restart, completion-trouble, error-names, 16 more |
| `ln_cancel:` | Changes the Lightning amount | lightning-trouble |
| `ln_create:` | Creates the invoice | lightning, lightning-trouble |
| `ln_custom` | Lightning amount by text | lightning |
| `ln_status:` | Refreshes a Lightning deposit | lightning |
| `ln_usd:` | Lightning amount | lightning-trouble |
| `main_wallet` | Back to the wallet | wallet-menus |
| `noop` | A button without an action | game-setup-coinflip |
| `public_page:` | Pages of /public | lists |
| `refresh_` | Refreshes a game message | game-refund |
| `send_amount_` | Amount to send | cleanup, token-2022, updates, withdraw-sol, 1 more |
| `send_select_` | Token to send | cleanup, token-2022, trouble-telegram, updates, 2 more |
| `settings` | Leaves the private key question | wallet-menus |
| `swap_amount_` | Amount to swap | finance, swap, swap-restart, swap-trouble, 1 more |
| `swap_from_` | Token to sell | finance, swap, swap-restart, swap-trouble |
| `swap_retry_` | Asks for a new quote | swap-trouble |
| `swap_to_` | Token to buy | finance, swap, swap-restart, swap-trouble |
| `tips_refresh:` | Refreshes /tips | tips |
| `tips_tab:` | Tabs and pages of /tips | tips |
| `unwrap_confirm` | Unwraps SOL, old button | old-buttons |
| `wallet_deposit` | Deposit menu | wallet-menus |
| `wallet_lightning` | Lightning menu | lightning, lightning-trouble |
| `wallet_page_` | Pages of the balance list | wallet-pages |
| `wallet_pos_` | Pages of the positions | wallet-pages |
| `wallet_pos_r_` | Refresh positions | wallet-menus, wallet-pages |
| `wallet_positions` | Positions | swap, swap-restart, wallet-menus, wallet-pages |
| `wallet_refresh` | Refresh balances | wallet-menus |
| `wallet_settings` | Wallet settings | wallet-menus, wrap |
| `wrap_amount_` | Amount to wrap | wrap |
| `wrap_custom` | Amount to wrap by text | wrap |
| `wrapped:cancel:` | Cancels the Wrapped announcement | admin |
| `wrapped:post:` | Posts the Wrapped announcement | admin |

## Answers to questions of the bot: 14 of 14

| Name | What it is | Scenarios |
| --- | --- | --- |
| `chat buy alert minimum` | Smallest buy for an alert | settings-prompts |
| `chat join rate` | How often joins are shown | settings-prompts |
| `chat media` | Photo, video or animation for games | settings-prompts |
| `chat players` | Default players of a chat | settings-prompts |
| `chat timeout` | Default timeout of a chat | settings-prompts |
| `chat token` | Default token of a chat | settings-prompts |
| `game amount` | Stake of a game | evm-setup-coinflip, game-setup-coinflip |
| `game players` | Number of players | evm-setup-coinflip, game-setup-coinflip, game-setup-giveaway |
| `lightning amount` | Dollars to deposit | lightning |
| `swap amount` | Amount to swap | swap |
| `swap token` | Token to buy | swap |
| `withdraw address` | Address to send to | withdraw-sol |
| `withdraw amount` | Amount to send | withdraw-sol |
| `wrap amount` | Amount to wrap | wrap |

## Background jobs: 19 of 19

| Name | What it is | Scenarios |
| --- | --- | --- |
| `buy alerts` | Looks for buys of the token of a chat | buy-alerts |
| `command menu` | Registers the commands at start | start-balance-tip |
| `completion` | Announces the winner | completion-restart, completion-trouble, game-coinflip, game-coinflip-v3, 1 more |
| `creation requests` | Finishes creations that were cut off | game-restart |
| `database cleanup` | Deletes old rows once a day | cleanup |
| `evm messages` | Shows the games of the EVM chain | evm-coinflip, evm-giveaway, evm-refund, evm-restart, 1 more |
| `evm transactions` | Sends the transactions of the EVM chain and follows them to their receipt | evm-coinflip, evm-giveaway, evm-refund, evm-restart, 1 more |
| `expired games` | Finds games whose time is over, refunds and closes them | game-refund, game-refund-alone, game-refund-v3 |
| `faucet expiry` | Closes old faucets | faucet-restart |
| `fee sweep` | Withdraws and burns the fees | fee-sweep, fee-sweep-v3 |
| `finance backfill` | Reads old transactions for the report | finance |
| `game events` | Follows the program logs over WebSocket | game-coinflip, game-coinflip-v3, game-outside |
| `group migration` | Moves the settings of a group with a new id | group-moves |
| `lightning tracking` | Follows open Lightning deposits | lightning |
| `prompt timeout` | Forgets a question after 15 minutes | cleanup |
| `recovery` | Finishes a game creation after a restart | completion-restart, game-message-lost, game-operator-close, game-restart |
| `tip details` | Forgets names and amounts of old tips | tips |
| `token registration` | Reads token metadata at start | start-balance-tip |
| `username mapping` | Remembers who has a username | start-balance-tip |

## Internal HTTP endpoints: 4 of 4

| Name | What it is | Scenarios |
| --- | --- | --- |
| `/health` | Health of the bot | internal |
| `/internal/completed` | The oracle says that a game is over | completion-trouble, internal |
| `/internal/wrapped/identity` | Checks a Mini App user | internal |
| `/internal/wrapped/share` | Prepares a Wrapped card to share | internal |

## Failures: 45 of 45

| Name | What it is | Scenarios |
| --- | --- | --- |
| `all nodes down` | No node answers | evm-trouble, trouble-node |
| `bad update` | An update that cannot be parsed | updates |
| `blocked bot` | The user blocked the bot | tip-blocked |
| `clean restart` | SIGTERM and a new start | evm-restart, game-restart |
| `concurrent claims` | Two people claim the last share | faucet-restart |
| `concurrent joins` | Two people join at the same time | evm-giveaway, updates |
| `deleted message` | The message to edit is gone | trouble-telegram |
| `disabled token` | The oracle does not accept the token | game-tokens, prices-and-rules |
| `double press` | A person presses a money button twice | evm-coinflip, evm-withdraw, updates |
| `dropped transaction` | A node accepts a transaction that never lands | evm-trouble, transfer-trouble |
| `duplicate completion` | The oracle tells about a game twice | completion-trouble |
| `duplicate update` | The same update arrives twice | evm-coinflip, evm-token-choice, evm-withdraw, updates |
| `equal transfers` | Two equal transfers in a few seconds | tip-same-twice |
| `exchange down` | Jupiter does not answer | swap-trouble |
| `exchange refuses` | Jupiter has no route or refuses to execute | swap-trouble |
| `expired blockhash` | The blockhash is too old | transfer-trouble |
| `failed transaction` | A transaction lands with an error | evm-trouble, transfer-trouble |
| `failed updates request` | getUpdates fails | trouble-telegram |
| `foreign button` | A person presses a button of somebody else | evm-setup-coinflip, evm-token-choice, game-setup-coinflip, settings-buttons |
| `late transaction` | A transaction lands after the bot stopped waiting | evm-restart, evm-trouble, transfer-trouble |
| `lightning service down` | FixedFloat does not answer | lightning-trouble |
| `lost completion` | The call of the oracle is lost | completion-trouble |
| `lost lightning order` | The answer to a new order is lost | lightning-trouble |
| `lost send answer` | A transaction lands, but the answer of the node is lost | evm-trouble, transfer-trouble |
| `lost telegram answer` | Telegram did it, but the answer is lost | trouble-telegram |
| `lost telegram request` | Telegram never saw the call | trouble-telegram |
| `node failover` | The first node is down | evm-settings, evm-trouble, trouble-node |
| `node rate limit` | 429 of the first node | trouble-node |
| `non-admin` | A person without rights changes settings | admin, evm-settings, settings-buttons, settings-prompts |
| `not enough money` | The wallet has too little | evm-coinflip, evm-refund, evm-setup-coinflip, evm-withdraw, 3 more |
| `old update` | A message from before the start | updates |
| `oracle down` | The oracle does not answer | completion-trouble, evm-settings, evm-token-choice, evm-trouble, 1 more |
| `price service down` | No prices | swap-trouble |
| `replaced transaction` | Another program used the nonce of a transaction on the EVM chain | evm-trouble |
| `restart in a claim` | The bot dies while it pays a faucet claim | faucet-restart |
| `restart in a game creation` | The bot dies while a game is created | evm-restart, game-restart |
| `restart in a join` | The bot dies while a person joins | evm-restart, game-restart |
| `restart in a swap` | The bot dies while it swaps | swap-restart |
| `restart in a transfer` | The bot dies while it sends money | evm-restart, tip-restart |
| `service hangs` | A service takes the request and never answers | trouble-hang |
| `telegram rate limit` | 429 with retry_after | trouble-telegram |
| `telegram server error` | 5xx of Telegram | evm-trouble, trouble-telegram |
| `updates again after a restart` | The bot died before it confirmed an update | updates-again |
| `websocket lost` | The log subscription ends | game-outside |
| `wrong input` | Text that is no amount, address or player | evm-coinflip, evm-giveaway, evm-setup-coinflip, evm-withdraw, 8 more |

## Not covered on purpose

- **Claim of Jupiter referral fees**: The fee sweeper can claim fees from the referral program of Jupiter. The chain fake does not know this program, so these scenarios have no referral account.
- **Wrapped identity and share cards that work**: The bot accepts only data that Telegram signed with its production key. The scenarios cover the refusals.
