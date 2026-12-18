import "../src/bot.ts";
import("./runtime.mjs")
  .then(({ start }) => start(loadOracleApiToken))
  .catch(() => console.error("Wrapped initialization failed"));
import { loadOracleApiToken } from "../src/utils/secrets.ts";
