import { draw } from "./draw.mjs";
import { stories } from "./story.mjs";
const $ = (s) => document.querySelector(s),
  cv = $("canvas"),
  chip = new Image(),
  tg = window.Telegram?.WebApp;
const offline = window.OFFLINE_RECAP;
let data,
  list,
  n = 0,
  frame,
  session,
  toastTimer,
  down;
const native = () => tg?.initData && tg.isVersionAtLeast("8.0");
function toast(text) {
  clearTimeout(toastTimer);
  $("#toast").textContent = text;
  $("#toast").hidden = false;
  toastTimer = setTimeout(() => ($("#toast").hidden = true), 3800);
}
async function post(route, body) {
  const r = await fetch("/api/" + route, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(session ? { Authorization: "Bearer " + session } : {}),
    },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  if (!r.ok)
    throw Error(
      r.status === 401
        ? "Reopen Wrapped from the bot."
        : r.status === 404
          ? "No verified recap is available for this account yet."
          : "Wrapped is unavailable right now. Please try again later.",
    );
  return r.json();
}
function paint(t = 1) {
  draw(cv.getContext("2d"), chip, data, list[n], t);
}
$("#alias").oninput = () => {
  data.displayName = $("#alias")
    .value.trim()
    .replace(/^@+/, "")
    .replace(/[^a-zA-Z0-9_]/g, "")
    .slice(0, 32);
  if (data.displayName) data.displayName = "@" + data.displayName;
  $("#nameOn").checked = data.showName = Boolean(data.displayName);
  list = stories(data);
  show(n);
};
$("#volume").onchange = () => {
  data.showVolume = $("#volume").checked;
  list = stories(data);
  show(n);
};
$("#nameOn").onchange = () => {
  data.showName = $("#nameOn").checked;
  if (offline && !data.displayName) {
    $("#nameOn").checked = false;
    $("#alias").focus();
    return;
  }
  list = stories(data);
  show(n);
};
function show(index) {
  n = Math.min(Math.max(0, index), list.length - 1);
  const end = n === list.length - 1;
  $("#alias").hidden = !end || !offline;
  $("#nameOpt").hidden = !end || (!offline && !data.displayName);
  $("#opt").hidden = !end || !data.usd?.volume;
  $("#date").hidden = end;
  $("#badge").hidden = end;
  $("#back").disabled = !n;
  $("#save").hidden = $("#share").hidden = !end;
  $("#next").textContent = end ? "Replay" : n ? "Next →" : "Start →";
  $("#progress").innerHTML = list
    .map((_, i) => '<i class="' + (i <= n ? "on" : "") + '"></i>')
    .join("");
  const info =
    list[n].slice(1, 6).join(" ") + (list[n][6] === "detail" ? list[n][7].flat().join(" ") : "");
  $("#hint").textContent = info;
  cv.setAttribute("aria-label", info);
  cancelAnimationFrame(frame);
  const start = performance.now();
  function tick(now) {
    const t = matchMedia("(prefers-reduced-motion: reduce)").matches
      ? 1
      : Math.max(0, Math.min(1, (now - start) / 400));
    paint(1 - (1 - t) ** 3);
    if (t < 1) frame = requestAnimationFrame(tick);
  }
  frame = requestAnimationFrame(tick);
}
$("#next").onclick = () => show((n + 1) % list.length);
$("#back").onclick = () => show(n - 1);
cv.onpointerdown = (e) => {
  down = e.clientX;
  cv.setPointerCapture(e.pointerId);
};
cv.onpointerup = (e) => {
  if (down == null) return;
  let dx = e.clientX - down;
  down = null;
  show(n + (Math.abs(dx) > 30 ? Math.sign(-dx) : e.offsetX < cv.clientWidth * 0.33 ? -1 : 1));
};
cv.onpointercancel = () => (down = null);
document.onkeydown = (e) => {
  if (!list || e.target.tagName === "INPUT") return;
  if (e.key === "ArrowRight") show(n + 1);
  if (e.key === "ArrowLeft") show(n - 1);
};
async function exportCard(share) {
  if (!list || n !== list.length - 1) return;
  const fileName = "Timba-Wrapped-" + data.year + ".png";
  try {
    if (native() && !offline) {
      if (share) {
        const { id } = await post("share", {
          showName: data.showName === true,
          showVolume: data.showVolume === true,
        });
        tg.shareMessage(id, (ok) => toast(ok ? "Shared." : "Sharing canceled."));
      } else {
        const { url } = await post("download", {
          showName: data.showName === true,
          showVolume: data.showVolume === true,
        });
        tg.downloadFile({ url, file_name: fileName }, (ok) =>
          toast(ok ? "Download requested." : "Download canceled."),
        );
      }
      return;
    }
    paint();
    const file = new File([await new Promise((resolve) => cv.toBlob(resolve))], fileName, {
      type: "image/png",
    });
    if (share && navigator.canShare?.({ files: [file] })) {
      await navigator.share({
        files: [file],
        title: (data.showName ? data.displayName + " · " : "My ") + "Timba Wrapped " + data.year,
      });
      return;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    if (share) toast("Share this saved card in your group.");
  } catch (e) {
    if (e.name !== "AbortError") toast("Could not open Telegram. Try saving the card instead.");
  }
}
$("#save").onclick = () => exportCard(false);
$("#share").onclick = () => exportCard(true);
async function init() {
  tg?.ready();
  tg?.expand();
  if (!offline && !tg?.initData) throw Error("Open this page from the Timba bot in Telegram.");
  const result = offline || (await post("open", { initData: tg.initData }));
  session = result.session;
  data = result.data;
  $("#nameOn").checked = data.showName = Boolean(data.displayName?.startsWith("@"));
  data.volumeCents = data.usd?.volume;
  if (!data.played) throw Error("No completed games for this year yet.");
  list = stories(data);
  chip.src = "chip.png";
  await Promise.all([
    chip.decode(),
    document.fonts.load("64px Archivo"),
    document.fonts.load("48px Space"),
  ]);
  $("#notice").hidden = true;
  $("main").hidden = false;
  $("#badge").textContent = "Solana · " + data.year;
  $("#date").textContent = data.asOf + " UTC";
  show(0);
}
init().catch((e) => ($("#notice").textContent = e.message));
