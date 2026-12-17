// agent_app_v01.js · v01.1 2026-12-17 (v01.1: second-checker fixes — photos keep their house, one canvas, unsent takes guarded) · keepprz.com/agent/ (the page is /Users/jgd_mbp/Documents/STUDIO/code/keepprz/keepprz-site/agent/index.html)
// Talks to the Supabase edge function agent-walk. Photos are shrunk on the phone (≤1600 px JPEG) before they go up;
// takes go straight from the phone to private storage with a one-time signed upload link (50 MB a file, the project limit).
"use strict";

const API = "https://ijctbrncqzdhrizhwpor.supabase.co/functions/v1/agent-walk";
const MAX_CLIP = 50 * 1024 * 1024;
const MIME_CANDIDATES = ['video/mp4;codecs="avc1.640028,mp4a.40.2"', "video/mp4", "video/webm"];

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (b) => (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + " MB";

const S = { k: "", agent: null, houses: [], house: null, tab: "walk", thumbs: {}, pending: 0, pendingBy: {}, card: null, take: null, takeHow: "", stream: null, rec: null, chunks: [], recTimer: 0 };

// ---------------------------------------------------------------- the key in the link (kept on the phone for next time)
(function readKey() {
  const q = new URLSearchParams(location.search).get("k");
  if (q && /^[a-z0-9]{20,40}$/.test(q)) { S.k = q; try { localStorage.setItem("agentWalkKey", q); } catch (e) {} }
  else { try { S.k = localStorage.getItem("agentWalkKey") || ""; } catch (e) {} }
})();

async function api(action, body = {}) {
  const r = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ k: S.k, action, ...body }) });
  const j = await r.json().catch(() => ({ error: "No answer from the server. Check your signal and try again." }));
  if (!r.ok || j.error) throw new Error(j.error || "Something went wrong.");
  return j;
}

// ---------------------------------------------------------------- views
const VIEWS = ["loadView", "errView", "profileView", "homeView", "newView", "houseView"];
function show(id) { VIEWS.forEach((v) => { $(v).hidden = v !== id; }); $("homeBtn").hidden = !(id === "houseView" || id === "newView" || id === "profileView"); window.scrollTo(0, 0); }
function fail(msg) { $("err").textContent = msg; show("errView"); }

async function start() {
  if (!S.k) return fail("This page needs your own link.");
  try {
    const me = await api("me");
    S.agent = me.agent; S.houses = me.houses;
    if (!S.agent.license && !sessionStorage.getItem("skipProfile")) return openProfile();
    const want = location.hash.match(/^#h=([a-z0-9]+)/);
    if (want && S.houses.some((h) => h.id === want[1])) return openHouse(want[1]);
    renderHome();
  } catch (e) { fail(e.message); }
}

function openProfile() {
  $("pName").value = S.agent.name || ""; $("pBroker").value = S.agent.brokerage || ""; $("pLicense").value = S.agent.license || "";
  show("profileView");
}
$("pSave").onclick = async () => {
  $("pSave").disabled = true;
  try { S.agent = (await api("profile", { name: $("pName").value, brokerage: $("pBroker").value, license: $("pLicense").value })).agent; renderHome(); }
  catch (e) { alert(e.message); }
  $("pSave").disabled = false;
};
$("pSkip").onclick = () => { sessionStorage.setItem("skipProfile", "1"); renderHome(); };
$("profileBtn").onclick = openProfile;
window.addEventListener("beforeunload", (e) => { if (S.pending || (S.take && !S.take.sent)) { e.preventDefault(); e.returnValue = ""; } });
$("homeBtn").onclick = async () => { history.replaceState(null, "", location.pathname + location.search); S.house = null; try { S.houses = (await api("me")).houses; } catch (e) {} renderHome(); };

function renderHome() {
  $("hello").textContent = S.agent?.name ? `${S.agent.name.split(" ")[0]}'s houses` : "Your houses";
  const list = $("houseList");
  list.innerHTML = S.houses.length ? "" : '<p class="muted">No houses yet.</p>';
  for (const h of S.houses) {
    const b = document.createElement("button");
    b.className = "house";
    b.innerHTML = `<span>${esc(h.address || "House with no address")}<br><span class="small">${new Date(h.updated).toLocaleDateString()}</span></span><span>›</span>`;
    b.onclick = () => openHouse(h.id);
    list.appendChild(b);
  }
  show("homeView");
}

// ---------------------------------------------------------------- new house
$("newBtn").onclick = () => { $("nAddress").value = ""; $("nUrl").value = ""; $("nNotes").value = ""; show("newView"); $("nAddress").focus(); };
$("nCancel").onclick = renderHome;
$("nCreate").onclick = async () => {
  if (!$("nAddress").value.trim()) { $("nAddress").focus(); return alert("Add the address first."); }
  $("nCreate").disabled = true;
  try {
    const { house } = await api("house_new", { address: $("nAddress").value, listing_url: $("nUrl").value, notes: $("nNotes").value });
    S.houses.unshift({ id: house.id, address: house.address, created: house.created, updated: house.updated });
    S.house = house; S.tab = "walk"; renderHouse();
  } catch (e) { alert(e.message); }
  $("nCreate").disabled = false;
};

// ---------------------------------------------------------------- one house
async function openHouse(id) {
  show("loadView");
  try { S.house = (await api("house_get", { house: id })).house; S.tab = S.house.picked ? "film" : (S.house.ideas.length ? "ideas" : "walk"); renderHouse(); }
  catch (e) { alert(e.message); renderHome(); }
}
function setTab(t) {
  S.tab = t;
  for (const [id, name] of [["tWalk", "walk"], ["tIdeas", "ideas"], ["tFilm", "film"]]) $(id).setAttribute("aria-pressed", String(name === t));
  $("walkPane").hidden = t !== "walk"; $("ideasPane").hidden = t !== "ideas"; $("filmPane").hidden = t !== "film";
}
$("tWalk").onclick = () => { setTab("walk"); };
$("tIdeas").onclick = () => { setTab("ideas"); renderIdeas(); };
$("tFilm").onclick = () => { setTab("film"); renderFilm(); };
$("toIdeas").onclick = () => { setTab("ideas"); renderIdeas(); window.scrollTo(0, 0); };
$("toIdeas2").onclick = () => { setTab("ideas"); renderIdeas(); };

function renderHouse() {
  history.replaceState(null, "", location.pathname + location.search + "#h=" + S.house.id);
  $("hAddress").textContent = S.house.address || "House";
  $("hNotes").value = S.house.notes || "";
  $("hNotesMsg").textContent = "";
  renderItems(); renderIdeas(); renderFilm(); setTab(S.tab);
  show("houseView");
}

// ---------------------------------------------------------------- walkthrough: features
function itemTitle(it) {
  const name = it.item || "Feature";
  const bm = [it.brand, it.model].filter(Boolean).join(" ");
  return bm ? `${name} — ${bm}` : name;
}
function renderItems() {
  const items = [...(S.house.items || [])].reverse();
  const waiting = S.pendingBy[S.house.id] || 0;
  $("featCount").textContent = items.length || waiting ? `Features (${items.length}${waiting ? ` + ${waiting} reading` : ""})` : "Features";
  const list = $("itemList");
  list.innerHTML = "";
  for (let p = 0; p < waiting; p++) list.insertAdjacentHTML("beforeend", `<div class="card"><span class="spin"></span> Reading a photo… <span class="small">about 10 seconds. Keep snapping.</span></div>`);
  if (!items.length && !waiting) { list.innerHTML = '<p class="muted">Nothing yet. Start with the kitchen.</p>'; return; }
  for (const it of items) {
    const d = document.createElement("div");
    d.className = "card item";
    const pic = S.thumbs[it.photo] || it.thumb || "";
    const thumb = pic ? `style="background-image:url('${pic.replace(/'/g, "%27")}')"` : "";
    const icon = it.photo ? (pic ? "" : "📷") : "✎";
    const chips = [it.room && `<span class="chip">${esc(it.room)}</span>`,
      it.status === "failed" ? `<span class="chip warn">couldn't read it</span>` :
        it.model ? `<span class="chip ok">model found</span>` : it.photo ? `<span class="chip warn">no model yet</span>` : `<span class="chip">your note</span>`].filter(Boolean).join("");
    d.innerHTML = `<div class="thumb" ${thumb}>${icon}</div><div>
      <h3>${esc(itemTitle(it))}</h3>${chips}
      ${it.details && it.status !== "failed" ? `<p class="small">${esc(it.details)}</p>` : ""}
      ${it.status === "failed" ? `<p class="small">${esc(it.details || "")}</p>` : ""}
      ${it.selling_point ? `<p class="small">Say: <span class="say">“${esc(it.selling_point)}”</span></p>` : ""}
      ${it.photo && !it.model && it.model_hint && it.status === "done" ? `<p class="small">💡 ${esc(it.model_hint)}</p>` : ""}
      ${it.note && it.photo ? `<p class="small">Your note: ${esc(it.note)}</p>` : ""}
      <div class="acts"><button class="link" data-a="note">${it.note ? "Edit note" : "Add a note"}</button>${it.status === "failed" ? '<button class="link" data-a="retry">Try again</button>' : ""}<button class="link" data-a="del">Remove</button></div></div>`;
    d.querySelector('[data-a="note"]').onclick = async () => {
      const v = prompt("Your note about this (treated as true):", it.note || "");
      if (v === null) return;
      try { Object.assign(it, (await api("item_save", { house: S.house.id, item: it.id, note: v })).item); renderItems(); } catch (e) { alert(e.message); }
    };
    const r = d.querySelector('[data-a="retry"]');
    if (r) r.onclick = async () => {
      r.disabled = true; r.textContent = "Reading…";
      try { Object.assign(it, (await api("item_save", { house: S.house.id, item: it.id, retry: true })).item); renderItems(); } catch (e) { alert(e.message); r.disabled = false; }
    };
    d.querySelector('[data-a="del"]').onclick = async () => {
      if (!confirm("Remove this feature from the list?")) return;
      try { S.house = (await api("item_delete", { house: S.house.id, item: it.id })).house; renderItems(); } catch (e) { alert(e.message); }
    };
    list.appendChild(d);
  }
}

$("snapBtn").onclick = () => $("snapInput").click();
$("pickBtn").onclick = () => $("pickInput").click();
$("snapInput").onchange = (e) => { addPhotos([...e.target.files]); e.target.value = ""; };
$("pickInput").onchange = (e) => { addPhotos([...e.target.files]); e.target.value = ""; };

/** Shrink to ≤1600 px on the long side, JPEG. Through an <img> (Safari turns it upright and reads HEIC), one at a time,
 *  on ONE canvas that is emptied after each photo (iOS Safari has a total canvas-memory limit). */
const CANVAS = document.createElement("canvas");
let shrinkLock = Promise.resolve();
function shrink(file) {
  const run = shrinkLock.then(async () => {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("That photo could not be opened.")); i.src = url; });
      const w = img.naturalWidth, h = img.naturalHeight, s = Math.min(1, 1600 / Math.max(w, h));
      CANVAS.width = Math.round(w * s); CANVAS.height = Math.round(h * s);
      const ctx = CANVAS.getContext("2d");
      if (!ctx) throw new Error("The phone is low on memory. Close other tabs and try again.");
      ctx.drawImage(img, 0, 0, CANVAS.width, CANVAS.height);
      const blob = await new Promise((res) => CANVAS.toBlob(res, "image/jpeg", 0.85));
      if (!blob) throw new Error("The photo could not be shrunk. Try again.");
      return blob;
    } finally { URL.revokeObjectURL(url); CANVAS.width = 0; CANVAS.height = 0; }
  });
  shrinkLock = run.catch(() => {});
  return run;
}
async function put(url, blob, type, onProgress) {
  return await new Promise((res, rej) => {
    const x = new XMLHttpRequest();
    x.open("PUT", url);
    x.setRequestHeader("Content-Type", type);
    x.upload.onprogress = (ev) => { if (ev.lengthComputable && onProgress) onProgress(ev.loaded / ev.total); };
    x.onload = () => (x.status >= 200 && x.status < 300 ? res() : rej(new Error(`Upload refused (${x.status}).`)));
    x.onerror = () => rej(new Error("Upload failed. Check your signal and try again."));
    x.send(blob);
  });
}
let running = 0;
const queue = [];
function addPhotos(files) {
  const houseId = S.house.id;   // each photo belongs to the house open when it was chosen, whatever is open later
  for (const f of files) queue.push({ f, houseId });
  S.pending += files.length; S.pendingBy[houseId] = (S.pendingBy[houseId] || 0) + files.length; renderItems();
  pump();
}
async function pump() {
  while (running < 2 && queue.length) {
    const { f, houseId } = queue.shift(); running++;
    (async () => {
      try {
        const blob = await shrink(f);
        const up = await api("upload_url", { house: houseId, kind: "photo" });
        await put(up.url, blob, "image/jpeg");
        S.thumbs[up.path] = URL.createObjectURL(blob);
        const { item } = await api("item_add", { house: houseId, path: up.path });
        if (S.house?.id === houseId && !(S.house.items || []).some((x) => x.id === item.id)) S.house.items = [...(S.house.items || []), item];
      } catch (e) { alert("A photo didn't go through: " + e.message); }
      running--; S.pending = Math.max(0, S.pending - 1); S.pendingBy[houseId] = Math.max(0, (S.pendingBy[houseId] || 1) - 1);
      if (S.house?.id === houseId && !$("houseView").hidden) renderItems();
      pump();
    })();
  }
}

$("noteBtn").onclick = () => { $("noteBox").hidden = false; $("noteBtn").hidden = true; $("noteText").value = ""; $("noteText").focus(); };
$("noteCancel").onclick = () => { $("noteBox").hidden = true; $("noteBtn").hidden = false; };
$("noteSave").onclick = async () => {
  const v = $("noteText").value.trim();
  if (!v) return;
  $("noteSave").disabled = true;
  try { const { item } = await api("item_add", { house: S.house.id, note: v }); S.house.items = [...(S.house.items || []), item]; $("noteBox").hidden = true; $("noteBtn").hidden = false; renderItems(); }
  catch (e) { alert(e.message); }
  $("noteSave").disabled = false;
};
$("hNotesSave").onclick = async () => {
  $("hNotesSave").disabled = true;
  try { const { house } = await api("house_save", { house: S.house.id, notes: $("hNotes").value }); S.house.notes = house.notes; $("hNotesMsg").textContent = "Saved."; }
  catch (e) { $("hNotesMsg").textContent = e.message; }
  $("hNotesSave").disabled = false;
};

// ---------------------------------------------------------------- ideas
function renderIdeas() {
  const h = S.house, n = (h.items || []).filter((i) => i.status === "done").length;
  $("ideasIntro").textContent = h.ideas.length
    ? "Pick the one you like. You can make new ideas any time, for example after you add more features."
    : `The ideas are made only from what you snapped and typed (${n} feature${n === 1 ? "" : "s"} so far). More features, better ideas.`;
  $("planBtn").textContent = h.ideas.length ? "Make 3 new ideas" : "Make my 3 video ideas";
  $("planBtn").className = (h.ideas.length ? "ghost" : "primary") + " wide";
  const list = $("ideaList");
  list.innerHTML = "";
  h.ideas.forEach((idea, i) => {
    const d = document.createElement("div");
    d.className = "card idea";
    const picked = h.picked === idea.id;
    d.innerHTML = `<h3>${i + 1}. ${esc(idea.title)}</h3>
      <p class="small">About ${idea.seconds} seconds · ${idea.cards.length} cards${picked ? ' · <b class="tick">picked</b>' : ""}</p>
      <p><b>Opens with:</b> ${esc(idea.hook)}</p><p class="small">${esc(idea.why)}</p>
      <details><summary class="small">See the cards</summary><ol>${idea.cards.map((c) => `<li><span class="kind ${c.kind}">${c.kind.toUpperCase()}</span>${esc(c.text)}</li>`).join("")}</ol></details>
      <p></p><button class="${picked ? "dark" : "primary"} wide">${picked ? "Film this one →" : "Pick this one"}</button>`;
    d.querySelector("button").onclick = async (ev) => {
      ev.target.disabled = true;
      try { if (!picked) S.house = (await api("pick", { house: h.id, idea: idea.id })).house; setTab("film"); renderFilm(); renderIdeas(); window.scrollTo(0, 0); }
      catch (e) { alert(e.message); ev.target.disabled = false; }
    };
    list.appendChild(d);
  });
}
$("planBtn").onclick = async () => {
  if (S.house.ideas.length && S.house.picked && !confirm("New ideas replace these three (the takes you filmed are kept). Go ahead?")) return;
  $("planBtn").disabled = true;
  const t0 = Date.now();
  const tick = setInterval(() => { $("planMsg").innerHTML = `<span class="spin"></span> Writing 3 ideas from what this house has… ${Math.round((Date.now() - t0) / 1000)} s (about 40)`; }, 500);
  try { S.house = (await api("plan", { house: S.house.id })).house; $("planMsg").textContent = ""; renderIdeas(); renderFilm(); }
  catch (e) { $("planMsg").textContent = e.message; }
  clearInterval(tick);
  $("planBtn").disabled = false;
};

// ---------------------------------------------------------------- film
const pickedIdea = () => S.house.ideas.find((i) => i.id === S.house.picked);
const takesFor = (cardId) => (S.house.clips || []).filter((c) => c.card === cardId.replace(/[^a-z0-9]/g, ""));
function renderFilm() {
  const idea = pickedIdea();
  $("filmNone").hidden = !!idea; $("filmSome").hidden = !idea;
  if (!idea) return;
  $("filmTitle").textContent = idea.title;
  $("filmHook").textContent = idea.hook;
  const done = idea.cards.filter((c) => takesFor(c.id).length).length;
  $("filmBar").style.width = `${(100 * done) / idea.cards.length}%`;
  $("filmCount").textContent = `${done} of ${idea.cards.length} filmed`;
  $("filmDone").hidden = done < idea.cards.length;
  const list = $("shotList");
  list.innerHTML = "";
  idea.cards.forEach((c, i) => {
    const n = takesFor(c.id).length;
    const b = document.createElement("button");
    b.className = "shot" + (n ? " done" : "");
    b.innerHTML = `<span class="n">${i + 1}</span><span><span class="kind ${c.kind}">${c.kind.toUpperCase()}</span>${esc(c.title)}<br><span class="small">${esc(c.text.length > 90 ? c.text.slice(0, 88) + "…" : c.text)}</span></span><span>${n ? `<span class="tick">✓</span>` : "›"}</span>`;
    b.onclick = () => openCard(i);
    list.appendChild(b);
  });
}

// ---------------------------------------------------------------- one card
function cardPane(which) { for (const id of ["choose", "prompter", "review", "sending", "sent"]) $(id).hidden = id !== which; }
function openCard(i) {
  const idea = pickedIdea(); const c = idea.cards[i];
  S.card = { ...c, index: i };
  $("cardNo").textContent = `Card ${i + 1} of ${idea.cards.length}`;
  $("cardKind").className = "kind " + c.kind; $("cardKind").textContent = c.kind.toUpperCase();
  $("cardTitle").textContent = c.title;
  $("cardText").textContent = c.text;
  $("cardTip").textContent = (c.tip ? c.tip + " " : "") + `About ${c.seconds} seconds.`;
  const talk = c.kind === "talk";
  $("useNative").textContent = talk ? "🎥 Use my phone's camera (best sound)" : "🎥 Open the camera";
  $("nativeInput").setAttribute("capture", talk ? "user" : "environment");
  $("usePrompter").hidden = !talk;
  $("chooseNote").textContent = talk
    ? "Phone camera: read the words above first, then tap and say them. Here on the page: the words stay on screen while you record (the sound is a bit thinner)."
    : "Hold the phone upright. Start filming a second before the move and keep going a second after.";
  const n = takesFor(c.id).length;
  if (n) $("chooseNote").textContent += ` You already sent ${n} take${n > 1 ? "s" : ""} of this card; a new one is added, not replaced.`;
  $("cardView").classList.remove("rec");
  cardPane("choose");
  $("cardView").hidden = false; $("cardView").scrollTo(0, 0);
  document.body.style.overflow = "hidden";
}
function closeCard() {
  stopStream();
  if (S.take?.url) URL.revokeObjectURL(S.take.url);
  S.take = null; S.card = null;
  $("cardView").hidden = true; document.body.style.overflow = "";
  renderFilm();
}
$("cardClose").onclick = () => {
  if (S.rec && S.rec.state === "recording") return;
  if (S.take && !S.take.sent && !confirm("This take isn't sent yet, and it is not saved on your phone. Close and lose it?")) return;
  closeCard();
};
$("useNative").onclick = () => $("nativeInput").click();
$("fromLibrary").onclick = () => $("libraryInput").click();
$("nativeInput").onchange = (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) review(f, "camera"); };
$("libraryInput").onchange = (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) review(f, "library"); };

function review(blob, how) {
  if (S.take?.url) URL.revokeObjectURL(S.take.url);
  const type = blob.type || "video/mp4";
  const ext = /quicktime|mov/.test(type) || /\.mov$/i.test(blob.name || "") ? "mov" : /webm/.test(type) ? "webm" : "mp4";
  S.take = { blob, type, ext, how, url: URL.createObjectURL(blob) };
  $("playback").src = S.take.url;
  const big = blob.size > MAX_CLIP;
  $("sizeWarn").hidden = !big;
  $("sizeWarn").textContent = big ? `This take is ${mb(blob.size)} and the limit is 50 MB. Film it shorter, or set the camera to 1080p HD (Settings → Camera → Record Video). You can also save it to Photos and text Jason.` : "";
  $("keepBtn").disabled = big;
  $("saveFirst").hidden = !canSave(blob, type, ext);
  $("cardView").classList.remove("rec");
  cardPane("review");
}
$("againBtn").onclick = () => { if (S.take?.how === "prompter") startPrompter(); else cardPane("choose"); };
$("redoBtn").onclick = () => cardPane("choose");

$("keepBtn").onclick = async () => {
  const t = S.take, c = S.card, h = S.house;
  cardPane("sending");
  $("sendLine").textContent = `Sending ${mb(t.blob.size)} to Jason…`;
  $("sendNote").textContent = "Keep this screen open until it says Sent.";
  $("sendBar").style.width = "0";
  try {
    const up = await api("upload_url", { house: h.id, kind: "clip", ext: t.ext, card: c.id });
    await put(up.url, t.blob, t.type, (p) => { $("sendBar").style.width = `${Math.round(p * 100)}%`; });
    const r = await api("clip_done", { house: h.id, path: up.path, card: c.id, how: t.how });
    S.house = r.house;
    t.sent = true;
    $("sentSize").textContent = `${mb(r.bytes)} arrived.`;
    const idea = pickedIdea();
    $("nextBtn").hidden = c.index >= idea.cards.length - 1;
    $("saveToPhotos").hidden = !canSave(t.blob, t.type, t.ext);
    cardPane("sent");
  } catch (e) {
    $("sendLine").textContent = "It didn't send.";
    $("sendNote").innerHTML = esc(e.message) + ' <button class="link" id="retrySend">Try again</button>';
    $("retrySend").onclick = () => $("keepBtn").onclick();
  }
};
$("nextBtn").onclick = () => { const i = S.card.index + 1; if (S.take?.url) URL.revokeObjectURL(S.take.url); S.take = null; openCard(i); };
function canSave(blob, type, ext) { try { return !!(navigator.canShare && navigator.canShare({ files: [new File([blob], "take." + ext, { type })] })); } catch (e) { return false; } }
$("saveFirst").onclick = () => $("saveToPhotos").onclick();
$("saveToPhotos").onclick = async () => {
  try { await navigator.share({ files: [new File([S.take.blob], `${S.card.title.replace(/[^\w]+/g, "-")}.${S.take.ext}`, { type: S.take.type })] }); } catch (e) {}
};

// ---------------------------------------------------------------- the page's own recorder (TALK cards, words on screen)
function stopStream() {
  if (S.recTimer) clearInterval(S.recTimer);
  if (S.rec && S.rec.state !== "inactive") { try { S.rec.stop(); } catch (e) {} }
  if (S.stream) S.stream.getTracks().forEach((t) => t.stop());
  S.stream = null; S.rec = null;
}
$("usePrompter").onclick = startPrompter;
async function startPrompter() {
  if (typeof MediaRecorder === "undefined") return alert("This browser can't record from a page. Use the phone's camera instead.");
  stopStream();
  cardPane("prompter");
  $("cardView").classList.add("rec");
  $("recBtn").textContent = "● Record"; $("recBtn").disabled = true;
  try {
    S.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  } catch (e) {
    cardPane("choose");
    return alert("The camera didn't open. Tap Allow when Safari asks, or use the phone's camera instead.");
  }
  $("live").srcObject = S.stream;
  const mic = S.stream.getAudioTracks()[0];
  $("micLine").textContent = mic ? `Mic: ${mic.label || "phone microphone"}` : "No microphone. Use the phone's camera instead.";
  $("recBtn").disabled = false;
}
$("recBtn").onclick = async () => {
  if (S.rec && S.rec.state === "recording") { S.rec.stop(); return; }
  const mime = MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m));
  if (!mime) return alert("This browser offered no recording format. Use the phone's camera instead.");
  $("recBtn").disabled = true;
  $("countdown").hidden = false;
  for (const n of [3, 2, 1]) { $("countdown").textContent = n; await sleep(700); }
  $("countdown").hidden = true;
  S.chunks = [];
  S.rec = new MediaRecorder(S.stream, { mimeType: mime, videoBitsPerSecond: 6e6, audioBitsPerSecond: 160000 });
  S.rec.ondataavailable = (e) => { if (e.data && e.data.size) S.chunks.push(e.data); };
  S.rec.onstop = () => {
    clearInterval(S.recTimer); S.recTimer = 0;
    const blob = new Blob(S.chunks, { type: mime.split(";")[0] });
    if (S.stream) S.stream.getTracks().forEach((t) => t.stop());
    S.stream = null;
    if (blob.size > 1000) review(blob, "prompter");
    else { alert("Nothing was recorded. Try again."); cardPane("choose"); }
  };
  S.rec.start(1000);
  const t0 = Date.now();
  $("recBtn").disabled = false;
  const tick = () => { $("recBtn").textContent = `■ Stop  ${Math.floor((Date.now() - t0) / 1000)} s`; };
  tick(); S.recTimer = setInterval(tick, 250);
};

start();
