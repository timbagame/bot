#!/bin/sh
# Runs inside the sealed container (--network none): the validator, the setup,
# the fakes with the RPC proxy, then the bot.
set -u
echo "127.0.0.1 fakerpc api.jup.ag lite-api.jup.ag api.geckoterminal.com api.dexscreener.com ff.io" >> /etc/hosts

# Proof of isolation: the real Telegram API and public hosts must be unreachable.
bun -e 'fetch("https://api.telegram.org",{signal:AbortSignal.timeout(5000)}).then(r=>console.log("ISOLATION FAIL status",r.status)).catch(e=>console.log("ISOLATION OK:",e.code??e.name??String(e)))' > /out/isolation.txt 2>&1
bun -e 'fetch("https://api.mainnet-beta.solana.com",{signal:AbortSignal.timeout(5000)}).then(r=>console.log("ISOLATION FAIL status",r.status)).catch(e=>console.log("ISOLATION OK:",e.code??e.name??String(e)))' >> /out/isolation.txt 2>&1

# The validator: RPC on 18899, PubSub on 18900. The bot reaches RPC only through the proxy on 8899.
/agave/bin/solana-test-validator --ledger /tmp/ledger --rpc-port 18899 --faucet-port 19900 --quiet > /out/validator.log 2>&1 &
VALIDATOR=$!
i=0
until /agave/bin/solana -u http://127.0.0.1:18899 cluster-version > /out/validator-version.txt 2>&1; do
  i=$((i+1)); [ $i -gt 90 ] && { echo "VALIDATOR DID NOT START" >> /out/validator.log; exit 1; }
  sleep 1
done

cd /h/realchain && OUT=/out bun setup.ts > /out/setup.log 2>&1 || { echo "SETUP FAILED"; cat /out/setup.log; kill $VALIDATOR; exit 1; }

cd /h/realchain && OUT=/out bun fake.ts > /out/fake.log 2>&1 &
FAKE=$!
sleep 1

cd /data
export TELEGRAM_TOKEN="123456:TEST"
export TELEGRAM_API_ROOT="http://127.0.0.1:8081"
export SOLANA_NETWORK="http://fakerpc:8899"
export SOLANA_WS_ENDPOINT="ws://fakerpc:18900"
export MNEMONIC="test test test test test test test test test test test junk"
export CONTRACT_VERSION="0.2.0"
export ORACLE_API_URL="http://127.0.0.1:3001"
export ORACLE_API_TOKEN="fake-oracle-token"
export JUPITER_API_KEY="fake-jupiter-key"
export NODE_EXTRA_CA_CERTS="/h/harness/certs/ca.crt"
export BOT_DB_DIR="/data"
export NODE_ENV="development"
export TZ="UTC"
export OPERATOR_KEYPAIR_PATH="/data/operator-keypair.json"
bun /h/harness/make-keypair.ts /data/operator-keypair.json

bun run /app/src/bot.ts > /out/bot.log 2>&1 &
BOT=$!

i=0
while [ ! -f /out/DONE ] && [ $i -lt ${RUN_LIMIT_S:-1800} ]; do
  if ! kill -0 $BOT 2>/dev/null; then echo "BOT EXITED EARLY" >> /out/bot.log; break; fi
  sleep 1; i=$((i+1))
done
kill -TERM $BOT 2>/dev/null
sleep 3
kill -KILL $BOT 2>/dev/null
kill $FAKE $VALIDATOR 2>/dev/null
echo "inside done after ${i}s"
