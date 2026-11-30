import { Connection, PublicKey } from "/app/node_modules/@solana/web3.js/lib/index.esm.js";
const c = new Connection("http://127.0.0.1:8899", "confirmed");
const r = await c.getParsedTokenAccountsByOwner(new PublicKey("6i5SRs91XgoymGi6FtCFPYNWy41ifbmPXWFusuMvCjAQ"), { programId: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") });
const d = r.value[0].account.data; console.log(typeof d, d?.constructor?.name, Object.keys(d), d.parsed, d.program);
