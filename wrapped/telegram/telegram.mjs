import { createHmac } from "node:crypto";
export function shareClient(secret) {
  if (!/^[a-f0-9]{64}$/.test(secret)) throw Error("Invalid Wrapped share key");
  return async ({ initData, photoUrl, thumbnailUrl, displayName }) => {
    const body = JSON.stringify({
      initData,
      photo: new URL(photoUrl).pathname,
      thumb: new URL(thumbnailUrl).pathname,
      showName: !!displayName,
    });
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const response = await fetch(
      "http://127.0.0.1:" + (process.env.BOT_INTERNAL_PORT || "3002") + "/internal/wrapped/share",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: { "Content-Type": "application/json", Authorization: "HMAC " + signature },
        body,
      },
    );
    if (!response.ok) throw Error("Share unavailable");
    const { id } = await response.json();
    if (typeof id !== "string" || !id) throw Error("Invalid response");
    return id;
  };
}
