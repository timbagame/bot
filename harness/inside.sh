#!/bin/sh
# Runs inside the sealed container (--network none). Starts the fakes, then the bot.
set -u
echo "127.0.0.1 fakerpc api.jup.ag lite-api.jup.ag api.geckoterminal.com api.dexscreener.com ff.io" >> /etc/hosts

# Proof of isolation: the real Telegram API must be unreachable.
bun -e 'fetch("https://api.telegram.org",{signal:AbortSignal.timeout(5000)}).then(r=>console.log("ISOLATION FAIL status",r.status)).catch(e=>console.log("ISOLATION OK:",e.code??e.name??String(e)))' > /out/isolation.txt 2>&1
bun -e 'fetch("https://1.1.1.1",{signal:AbortSignal.timeout(5000)}).then(r=>console.log("ISOLATION FAIL status",r.status)).catch(e=>console.log("ISOLATION OK:",e.code??e.name??String(e)))' >> /out/isolation.txt 2>&1

cd /harness && OUT=/out bun /harness/fake.ts > /out/fake.log 2>&1 &
FAKE=$!
sleep 1

cd /data
export TELEGRAM_TOKEN="123456:TEST"
export TELEGRAM_API_ROOT="http://127.0.0.1:8081"
export SOLANA_NETWORK="http://fakerpc:8899"
export SOLANA_WS_ENDPOINT="ws://fakerpc:8900"
export MNEMONIC="test test test test test test test test test test test junk"
export CONTRACT_VERSION="0.2.0"
export ORACLE_API_URL="http://127.0.0.1:3001"
export ORACLE_API_TOKEN="fake-oracle-token"
export JUPITER_API_KEY="fake-jupiter-key"
export NODE_EXTRA_CA_CERTS="/harness/certs/ca.crt"
export BOT_DB_DIR="/data"
export NODE_ENV="development"
export TZ="UTC"
export FIXEDFLOAT_ENABLED="true"
export FIXEDFLOAT_API_KEY="fake-ff-key"
export FIXEDFLOAT_API_SECRET="fake-ff-secret"
export FIXEDFLOAT_REFCODE="fakeref"
export OPERATOR_KEYPAIR_PATH="/data/operator-keypair.json"
bun /harness/make-keypair.ts /data/operator-keypair.json

bun run /app/src/bot.ts > /out/bot.log 2>&1 &
BOT=$!

i=0
while [ ! -f /out/DONE ] && [ $i -lt ${RUN_LIMIT_S:-900} ]; do
  if ! kill -0 $BOT 2>/dev/null; then echo "BOT EXITED EARLY" >> /out/bot.log; break; fi
  sleep 1; i=$((i+1))
done
kill -TERM $BOT 2>/dev/null
sleep 3
kill -KILL $BOT 2>/dev/null
kill $FAKE 2>/dev/null
ls /data > /out/data-files.txt
echo "inside done after ${i}s"
