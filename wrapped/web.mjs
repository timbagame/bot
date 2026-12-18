import { service } from "./server.mjs";
import { liveLookup, oracleClient } from "./live.mjs";
import { loadSecret } from "./secret-file.mjs";
import { identityClient, shareClient } from "./telegram/telegram.mjs";

if (process.env.TELEGRAM_TOKEN || process.env.MNEMONIC || process.env.MNEMONIC_FILE) {
  throw Error("Wrapped container must not receive bot wallet or Telegram token credentials");
}

const botId = process.env.TELEGRAM_BOT_ID?.trim();
const origin = process.env.WRAPPED_ORIGIN?.trim();
const oracleUrl = process.env.ORACLE_API_URL?.trim();
const oracleToken = loadSecret(
  process.env,
  "ORACLE_API_TOKEN_FILE",
  "ORACLE_API_TOKEN",
  "Oracle API token file",
);
const shareKey = loadSecret(
  process.env,
  "WRAPPED_SHARE_KEY_FILE",
  "WRAPPED_SHARE_KEY",
  "Wrapped share key file",
);
const botInternalUrl = process.env.BOT_INTERNAL_URL?.trim() || "http://bot:3002";
const port = Number(process.env.PORT || 8787);

if (
  !botId ||
  !/^[1-9]\d{0,15}$/.test(botId) ||
  !origin ||
  !oracleUrl ||
  !oracleToken ||
  !shareKey
) {
  throw Error("Missing Wrapped service configuration");
}

const lookup = liveLookup(
  identityClient(shareKey, botInternalUrl),
  oracleClient(oracleUrl, oracleToken),
);
const server = service({
  botId,
  origin,
  lookup,
  prepare: shareClient(shareKey, botInternalUrl),
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Wrapped listening on port ${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    server.close(() => process.exit(0));
  });
}
