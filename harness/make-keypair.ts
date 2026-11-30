// Deterministic throwaway operator keypair (seed = 32 bytes of 7). Not a real key.
import { writeFileSync } from "node:fs";
const seed = new Uint8Array(32).fill(7);
const pkcs8 = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20, ...seed]);
const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]);
const jwk = await crypto.subtle.exportKey("jwk", key);
const pub = Buffer.from(jwk.x!, "base64url");
writeFileSync(process.argv[2]!, JSON.stringify([...seed, ...pub]), { mode: 0o600 });
