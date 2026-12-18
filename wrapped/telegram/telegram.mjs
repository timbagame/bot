import { createHmac } from "node:crypto";

function defaultBotInternalUrl() {
  return (
    process.env.BOT_INTERNAL_URL || "http://127.0.0.1:" + (process.env.BOT_INTERNAL_PORT || "3002")
  );
}

async function signedBridgePost(secret, baseUrl, pathname, payload, timeoutMs = 10000) {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  const url = new URL(pathname, baseUrl);
  return fetch(url.href, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(body)),
      Authorization: "HMAC " + signature,
    },
    body,
  });
}

export function shareClient(secret, baseUrl = defaultBotInternalUrl()) {
  if (!/^[a-f0-9]{64}$/.test(secret)) throw Error("Invalid Wrapped share key");
  return async ({ initData, photoUrl, thumbnailUrl, displayName }) => {
    const response = await signedBridgePost(secret, baseUrl, "/internal/wrapped/share", {
      initData,
      photo: new URL(photoUrl).pathname,
      thumb: new URL(thumbnailUrl).pathname,
      showName: !!displayName,
    });
    if (!response.ok) throw Error("Share unavailable");
    const { id } = await response.json();
    if (typeof id !== "string" || !id) throw Error("Invalid response");
    return id;
  };
}

export function identityClient(secret, baseUrl = defaultBotInternalUrl()) {
  if (!/^[a-f0-9]{64}$/.test(secret)) throw Error("Invalid Wrapped share key");
  return async (_telegramId, cutoff, initData) => {
    const response = await signedBridgePost(secret, baseUrl, "/internal/wrapped/identity", {
      initData,
      cutoff,
    });
    if (!response.ok) throw Error("Identity lookup unavailable");
    const { identity } = await response.json();
    if (identity === null) return null;
    if (
      !identity ||
      typeof identity.wallet !== "string" ||
      !identity.wallet ||
      typeof identity.tips?.sent !== "number" ||
      typeof identity.tips?.received !== "number"
    ) {
      throw Error("Invalid identity response");
    }
    return identity;
  };
}
