// agent-walk · v01.3 · 2026-12-17 (v01.1: no minItems/maxItems in the plan schema; v01.2: signed photo links on read; v01.3: second-checker fixes — no stale house/agent writes, exact photo path, daily clip cap) · Keepprz AGENT WALKTHROUGH (the page at https://keepprz.com/agent/)
// Jason, 2026-12-17: "let's just put something together for Billy that he can start using right now … every agent has to go
// to a house and do the walkthrough … take photos of appliances and features, and the app can basically find the model …
// then the app would put together a plan on maybe 3 videos … talking on camera, and then shoot this and shoot that."
// Pick-up note: /Users/jgd_mbp/Documents/STUDIO/md/keepprz/notes/keepprz_agent-video-handoff_v01.md (S-328).
//
// One function, one private bucket, NO database tables:
//   bucket agent-walk:  agents/<key>.json                    the agent (name, brokerage, license) — the key is the secret in their link
//                       <slug>/<house>/house.json             address, notes, the 3 ideas, the picked plan
//                       <slug>/<house>/items/<id>.json        one file per feature (so photos snapped fast never overwrite each other)
//                       <slug>/<house>/photos/<id>.jpg        feature photos (resized on the phone to ≤1600 px)
//                       <slug>/<house>/clips/<card>_<n>.<ext> the takes, uploaded straight from the phone with a signed URL;
//                                                              the clip list is read from this folder, never kept in a file
//                       usage/<slug>_<day>.json                the day's count against the caps
// Actions (POST JSON {k, action, ...}): me · profile · house_new · house_get · house_save · upload_url · item_add · item_save ·
//   item_delete · plan · pick · clip_done.
// Model: claude-opus-5-5 (same call shape as rs-chat). ANTHROPIC_API_KEY is the project secret already set for kg-replier.
// Cost guard: per agent per day, IDENTIFY_CAP photo reads and PLAN_CAP plans (counted in usage/<slug>_<day>.json).
// verify_jwt OFF: the agent's key in the body is the gate.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk@1.8.0";

const MODEL = "claude-opus-5-5";
const BUCKET = "agent-walk";
const IDENTIFY_CAP = 150, PLAN_CAP = 15, CLIP_CAP = 300;
const ORIGINS = new Set([
  "https://keepprz.com", "https://www.keepprz.com", "https://keepprz.netlify.app",
  "http://localhost:8799", "http://127.0.0.1:8799",
]);

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const anthropic = new Anthropic();

function cors(origin: string) {
  return {
    "Access-Control-Allow-Origin": ORIGINS.has(origin) ? origin : "https://keepprz.com",
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}

class Fail extends Error { constructor(msg: string, public status = 400) { super(msg); } }

// ---------------------------------------------------------------- storage helpers
async function readJson<T>(path: string): Promise<T | null> {
  const { data, error } = await sb.storage.from(BUCKET).download(path);
  if (error || !data) return null;
  return JSON.parse(await data.text()) as T;
}
async function writeJson(path: string, obj: unknown) {
  const { error } = await sb.storage.from(BUCKET).upload(path, new Blob([JSON.stringify(obj, null, 1)], { type: "application/json" }), { upsert: true, contentType: "application/json" });
  if (error) throw new Fail("could not save: " + error.message, 500);
}
const rid = (n = 10) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => "abcdefghijkmnpqrstuvwxyz23456789"[b % 32]).join("");
const now = () => new Date().toISOString();
const clean = (s: unknown, max = 4000) => String(s ?? "").replace(/\u0000/g, "").trim().slice(0, max);

type Agent = {
  slug: string; name: string; brokerage: string; license: string; phone?: string; email?: string; created: string;
  houses: { id: string; address: string; created: string; updated: string }[];
};
type Item = {
  id: string; photo?: string; at: string; note: string; status: "reading" | "done" | "failed";
  room?: string; item?: string; brand?: string; model?: string; details?: string; selling_point?: string;
  model_hint?: string; confidence?: string; thumb?: string;   // thumb: filled on read, never stored
};
type Card = { id: string; kind: "talk" | "shoot"; title: string; text: string; tip?: string; seconds: number };
type Idea = { id: string; title: string; hook: string; why: string; seconds: number; cards: Card[] };
type Clip = { card: string; path: string; bytes: number; at: string; how: string };
type House = {
  id: string; slug: string; created: string; updated: string;
  address: string; listing_url: string; notes: string;
  ideas: Idea[]; picked: string;
  items?: Item[]; clips?: Clip[];   // filled in on read, never stored in house.json
};

async function agentFor(k: string): Promise<Agent> {
  if (!/^[a-z0-9]{20,40}$/.test(k)) throw new Fail("This link is not right. Ask Jason for your link.", 403);
  const a = await readJson<Agent>(`agents/${k}.json`);
  if (!a) throw new Fail("This link is not right. Ask Jason for your link.", 403);
  return a;
}
async function houseFor(a: Agent, id: string): Promise<House> {
  if (!/^[a-z0-9]{6,20}$/.test(id) || !a.houses.some((h) => h.id === id)) throw new Fail("That house is not on your list.", 404);
  const h = await readJson<House>(`${a.slug}/${id}/house.json`);
  if (!h) throw new Fail("That house could not be read.", 500);
  return h;
}
/** house.json plus its features and clips, read from their own files. */
async function fullHouse(a: Agent, h: House): Promise<House> {
  const base = `${a.slug}/${h.id}`;
  const { data: itemFiles } = await sb.storage.from(BUCKET).list(`${base}/items`, { limit: 500 });
  const items = (await Promise.all((itemFiles ?? []).filter((f) => f.name.endsWith(".json"))
    .map((f) => readJson<Item>(`${base}/items/${f.name}`)))).filter(Boolean) as Item[];
  items.sort((x, y) => x.at.localeCompare(y.at));
  // a 2-hour link to each photo so a reopened house shows its pictures (the bucket stays private)
  const withPhoto = items.filter((i) => i.photo);
  if (withPhoto.length) {
    const { data: urls } = await sb.storage.from(BUCKET).createSignedUrls(withPhoto.map((i) => i.photo!), 7200);
    (urls ?? []).forEach((u, n) => { if (u.signedUrl) withPhoto[n].thumb = u.signedUrl; });
  }
  const { data: clipFiles } = await sb.storage.from(BUCKET).list(`${base}/clips`, { limit: 1000 });
  const clips: Clip[] = (clipFiles ?? []).filter((f) => /^[a-z0-9]+_\d+\.\w+$/.test(f.name)).map((f) => ({
    // deno-lint-ignore no-explicit-any
    card: f.name.split("_")[0], path: `${base}/clips/${f.name}`, bytes: Number((f.metadata as any)?.size ?? 0),
    at: new Date(Number(f.name.split("_")[1].split(".")[0])).toISOString(), how: "",
  }));
  clips.sort((x, y) => x.at.localeCompare(y.at));
  return { ...h, items, clips };
}
async function saveHouse(k: string, a: Agent, h: House, touchAgent = false) {
  h.updated = now();
  const { items: _i, clips: _c, ...stored } = h;
  await writeJson(`${a.slug}/${h.id}/house.json`, stored);
  // the agent's list is re-read right before the write, never written back from the copy read at the start of the request
  const fresh = (await readJson<Agent>(`agents/${k}.json`)) ?? a;
  let row = fresh.houses.find((x) => x.id === h.id);
  if (!row && touchAgent) { row = { id: h.id, address: h.address, created: h.created, updated: h.updated }; fresh.houses.push(row); }
  if (row && (touchAgent || row.address !== h.address)) { row.address = h.address; row.updated = h.updated; await writeJson(`agents/${k}.json`, fresh); }
  a.houses = fresh.houses;
}
/** Bump a house's date on the agent's list, re-reading the agent file right before the write (a slow photo read must
 *  never write back an old copy of the list and drop a house made meanwhile). house.json is never touched here. */
async function touchHouse(k: string, id: string) {
  const fresh = await readJson<Agent>(`agents/${k}.json`);
  const row = fresh?.houses.find((x) => x.id === id);
  if (!fresh || !row) return;
  row.updated = now();
  await writeJson(`agents/${k}.json`, fresh);
}
const saveItem = (a: Agent, h: House, it: Item) => { const { thumb: _t, ...stored } = it; return writeJson(`${a.slug}/${h.id}/items/${it.id}.json`, stored); };
async function spend(a: Agent, what: "identify" | "plan" | "clip") {
  const day = now().slice(0, 10), path = `usage/${a.slug}_${day}.json`;
  const u = { identify: 0, plan: 0, clip: 0, ...((await readJson<Record<string, number>>(path)) ?? {}) };
  const cap = what === "identify" ? IDENTIFY_CAP : what === "plan" ? PLAN_CAP : CLIP_CAP;
  if (u[what] >= cap) throw new Fail(`Today's limit is reached (${cap}). It resets tomorrow, or text Jason.`, 429);
  u[what] += 1;
  await writeJson(path, u);
}

// ---------------------------------------------------------------- the model
// deno-lint-ignore no-explicit-any
async function askJson(system: string, content: any[], schema: unknown, maxTokens = 3000, effort = "low"): Promise<any> {
  const params = {
    model: MODEL,
    max_tokens: maxTokens,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort, format: { type: "json_schema", schema } },
    system,
    messages: [{ role: "user", content }],
  };
  // deno-lint-ignore no-explicit-any
  const resp: any = await anthropic.beta.messages.create(params as any);
  if (resp.stop_reason === "refusal") throw new Fail("The assistant could not read that one.", 502);
  if (resp.stop_reason === "max_tokens") throw new Fail("The answer ran too long. Try again.", 502);
  // deno-lint-ignore no-explicit-any
  const text = (resp.content as any[]).filter((b) => b.type === "text").map((b) => b.text).join("");
  return JSON.parse(text);
}

const IDENTIFY_SYSTEM = `You help a real estate agent during a house walkthrough. The agent photographs one feature at a time:
an appliance, a fixture, a finish, a room, a view, a yard feature, or a label/sticker. Say what it is, as precisely as the photo allows.

Rules:
- Read brand badges, logos and model/serial stickers exactly. Put a model number in "model" ONLY if you can read it in the photo,
  or the brand + product line is unmistakable (say which in "confidence"). Never invent a model number.
- If the model is not readable, "model" is "" and "model_hint" tells the agent exactly where that kind of item hides its sticker
  (fridge: inside the door edge or top of the fresh-food section; dishwasher: inside edge of the door; range/oven: door frame or
  under the cooktop or the storage drawer; washer/dryer: inside the lid/door or back; water heater: front label; HVAC: side panel).
- "details": the facts a buyer would care about that are visible or well known for that exact model (size, type, finish, features).
  Plain words, one or two short sentences. If you are not sure, say "looks like" instead of stating it.
- "selling_point": one short line an agent could say on camera about it. Only what the photo or the agent's note supports.
  Never mention people, families, age, religion, race, disability or who the home is "perfect for" (fair housing).
- "room": the room or area it is in, best guess (Kitchen, Primary bath, Laundry, Backyard…).
- The agent's own note, if any, is true and wins over your guess.`;

const IDENTIFY_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["room", "item", "brand", "model", "details", "selling_point", "model_hint", "confidence"],
  properties: {
    room: { type: "string" }, item: { type: "string", description: "what it is, e.g. 'French-door refrigerator'" },
    brand: { type: "string" }, model: { type: "string" }, details: { type: "string" },
    selling_point: { type: "string" }, model_hint: { type: "string" },
    confidence: { type: "string", enum: ["read on the label", "known product line", "best guess", "not sure"] },
  },
};

async function identify(path: string, note: string) {
  const { data, error } = await sb.storage.from(BUCKET).download(path);
  if (error || !data) throw new Fail("The photo did not arrive. Try again.", 400);
  const buf = new Uint8Array(await data.arrayBuffer());
  if (buf.length > 4_500_000) throw new Fail("That photo is too big.", 400);
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  const b64 = btoa(bin);
  return await askJson(IDENTIFY_SYSTEM, [
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64 } },
    { type: "text", text: note ? `The agent's note: ${note}` : "No note from the agent." },
  ], IDENTIFY_SCHEMA, 1500);
}

const PLAN_SYSTEM = `You plan short vertical social videos (Reels, TikTok, Shorts) for a real estate agent's listing.
The agent films everything on their phone: TALK cards are lines they say to the front camera; SHOOT cards are shots of the
house they film with the back camera. An editor joins them afterwards with music, subtitles and the agent's name, brokerage
and license number on screen, so never put those in a script line.

Make exactly 3 different video ideas for THIS house, built only from the facts given (the walkthrough features, the agent's
notes, the address and listing details). Different angles, for example: a fast tour of the best features; one standout
feature up close ("the thing most people miss"); a practical "what you get for the money / what's been updated" piece;
a story of one room. Lead with what is genuinely strongest in this house.

Every idea:
- 25 to 60 seconds, 6 to 12 cards, mixing TALK and SHOOT. It opens with a strong hook in the first 2 seconds: either a TALK
  card with a punchy first line or a SHOOT card of the most striking thing, followed quickly by the agent.
- TALK "text" is the exact words to say: conversational, short sentences, 8 to 30 words a card, the agent's own voice, no
  hype words like "stunning", "nestled", "boasts". The last TALK card is a simple call to action (message me / come see it).
- SHOOT "text" says exactly what to film ("Open the oven door slowly, hold on the inside"); "tip" says how (hold steady at
  chest height, slow walk forward, start wide then move closer, film 5 seconds, keep the phone upright).
- "seconds": the length that card needs on screen (TALK: about 2.6 words a second; SHOOT: 3 to 8).
- Facts only from the input. Never invent numbers, prices, brands, upgrades, school names, distances or neighborhood claims.
  If a fact is uncertain in the input, leave it out.
- Fair housing: never describe who should live there or who lives nearby (no families, kids, couples, retirees, singles,
  religion, race, nationality, disability, "safe", "exclusive", "walk to church"). Describe the property, not the people.
- "why": one sentence on why this idea fits this house.`;

const PLAN_SCHEMA = {
  type: "object", additionalProperties: false, required: ["ideas"],
  properties: {
    ideas: {
      type: "array", description: "exactly 3 ideas",
      items: {
        type: "object", additionalProperties: false, required: ["title", "hook", "why", "seconds", "cards"],
        properties: {
          title: { type: "string" }, hook: { type: "string" }, why: { type: "string" }, seconds: { type: "integer" },
          cards: {
            type: "array", description: "6 to 12 cards",
            items: {
              type: "object", additionalProperties: false, required: ["kind", "title", "text", "tip", "seconds"],
              properties: {
                kind: { type: "string", enum: ["talk", "shoot"] }, title: { type: "string", description: "2-5 words" },
                text: { type: "string" }, tip: { type: "string" }, seconds: { type: "integer" },
              },
            },
          },
        },
      },
    },
  },
};

function houseFacts(h: House) {
  const lines = [`Address: ${h.address || "(not given)"}`];
  if (h.listing_url) lines.push(`Listing link (not read): ${h.listing_url}`);
  if (h.notes) lines.push(`Agent's notes and listing details:\n${h.notes}`);
  const done = (h.items ?? []).filter((i) => i.status === "done" || i.note);
  lines.push(`Walkthrough features (${done.length}):`);
  for (const i of done) {
    const bits = [i.room, i.item, [i.brand, i.model].filter(Boolean).join(" "), i.details].filter(Boolean).join(" · ");
    lines.push(`- ${bits}${i.note ? ` | agent's note (true): ${i.note}` : ""}${i.confidence && i.confidence !== "read on the label" ? ` [${i.confidence}]` : ""}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- the actions
// deno-lint-ignore no-explicit-any
async function act(b: any) {
  const k = clean(b.k, 60);
  const a = await agentFor(k);
  const action = clean(b.action, 30);
  const pub = (h: House) => fullHouse(a, h);

  switch (action) {
    case "me":
      return { agent: { name: a.name, brokerage: a.brokerage, license: a.license }, houses: [...a.houses].sort((x, y) => y.updated.localeCompare(x.updated)) };

    case "profile": {
      Object.assign(a, (await readJson<Agent>(`agents/${k}.json`)) ?? {});
      a.name = clean(b.name, 80) || a.name; a.brokerage = clean(b.brokerage, 120); a.license = clean(b.license, 40);
      await writeJson(`agents/${k}.json`, a);
      return { agent: { name: a.name, brokerage: a.brokerage, license: a.license } };
    }

    case "house_new": {
      if (a.houses.length >= 200) throw new Fail("Too many houses on this link. Text Jason.");
      const h: House = {
        id: rid(10), slug: a.slug, created: now(), updated: now(),
        address: clean(b.address, 200), listing_url: clean(b.listing_url, 500), notes: clean(b.notes, 8000),
        ideas: [], picked: "",
      };
      await saveHouse(k, a, h, true);   // adds it to the agent's list
      return { house: await pub(h) };
    }

    case "house_get":
      return { house: await pub(await houseFor(a, clean(b.house, 20))) };

    case "house_save": {
      const h = await houseFor(a, clean(b.house, 20));
      if (b.address !== undefined) h.address = clean(b.address, 200);
      if (b.listing_url !== undefined) h.listing_url = clean(b.listing_url, 500);
      if (b.notes !== undefined) h.notes = clean(b.notes, 8000);
      await saveHouse(k, a, h);
      return { house: await pub(h) };
    }

    case "upload_url": {
      const h = await houseFor(a, clean(b.house, 20));
      const kind = clean(b.kind, 10);
      const ext = clean(b.ext, 5).toLowerCase();
      let path = "";
      if (kind === "photo") path = `${a.slug}/${h.id}/photos/${rid(8)}.jpg`;
      else if (kind === "clip" && /^(mp4|mov|webm|m4v)$/.test(ext)) { await spend(a, "clip"); path = `${a.slug}/${h.id}/clips/${clean(b.card, 20).replace(/[^a-z0-9]/g, "")}_${Date.now()}.${ext}`; }
      else throw new Fail("That kind of file is not taken here.");
      const { data, error } = await sb.storage.from(BUCKET).createSignedUploadUrl(path);
      if (error || !data) throw new Fail("Upload could not start: " + (error?.message ?? "?"), 500);
      return { path, url: data.signedUrl };
    }

    case "item_add": {
      const h = await houseFor(a, clean(b.house, 20));
      const path = clean(b.path, 200), note = clean(b.note, 600);
      if (path && !new RegExp(`^${a.slug}/${h.id}/photos/[a-z0-9]{8}\\.jpg$`).test(path)) throw new Fail("That photo is not from this house.");
      if (!path && !note) throw new Fail("Add a photo or a note.");
      const { data: have } = await sb.storage.from(BUCKET).list(`${a.slug}/${h.id}/items`, { limit: 500 });
      if ((have?.length ?? 0) >= 150) throw new Fail("That's a lot of features for one house. Start a new house or text Jason.");
      const it: Item = { id: rid(8), photo: path || undefined, at: now(), note, status: path ? "reading" : "done" };
      if (!path) { it.item = note.slice(0, 60); it.room = clean(b.room, 40); }
      if (path) {
        await spend(a, "identify");
        try { Object.assign(it, await identify(path, note), { status: "done" }); }
        catch (e) { it.status = "failed"; it.details = (e as Error).message; }
      }
      await saveItem(a, h, it);
      await touchHouse(k, h.id);
      return { item: it };
    }

    case "item_save": {
      const h = await houseFor(a, clean(b.house, 20));
      const iid = clean(b.item, 20);
      const it = /^[a-z0-9]{6,12}$/.test(iid) ? await readJson<Item>(`${a.slug}/${h.id}/items/${iid}.json`) : null;
      if (!it) throw new Fail("That feature is gone.", 404);
      for (const f of ["note", "room", "item", "brand", "model", "details", "selling_point"] as const) {
        if (b[f] !== undefined) (it as Record<string, unknown>)[f] = clean(b[f], f === "details" || f === "note" ? 600 : 120);
      }
      if (b.retry && it.photo) {
        await spend(a, "identify");
        try { Object.assign(it, await identify(it.photo, it.note), { status: "done" }); }
        catch (e) { it.status = "failed"; it.details = (e as Error).message; }
      }
      await saveItem(a, h, it);
      return { item: it };
    }

    case "item_delete": {
      const h = await houseFor(a, clean(b.house, 20));
      const iid = clean(b.item, 20);
      if (!/^[a-z0-9]{6,12}$/.test(iid)) throw new Fail("That feature is gone.", 404);
      // the item file moves to removed/ (the photo stays): nothing is ever lost by a mis-tap
      const { error } = await sb.storage.from(BUCKET).move(`${a.slug}/${h.id}/items/${iid}.json`, `${a.slug}/${h.id}/removed/${iid}.json`);
      if (error) throw new Fail("That feature is gone.", 404);
      return { house: await pub(h) };
    }

    case "plan": {
      const h = await houseFor(a, clean(b.house, 20));
      const full = await fullHouse(a, h);
      const n = (full.items ?? []).filter((i) => i.status === "done").length;
      if (n < 3 && h.notes.length < 200) throw new Fail("Snap at least 3 features (or paste the listing details) first.");
      await spend(a, "plan");
      const out = await askJson(PLAN_SYSTEM, [{ type: "text", text: houseFacts(full) }], PLAN_SCHEMA, 9000, "medium");
      const fresh = await houseFor(a, h.id);   // the plan takes ~40 s: keep notes saved meanwhile
      // deno-lint-ignore no-explicit-any
      fresh.ideas = (out.ideas as any[]).slice(0, 3).map((i: any) => ({
        id: rid(6), title: clean(i.title, 80), hook: clean(i.hook, 200), why: clean(i.why, 300), seconds: Number(i.seconds) || 45,
        // deno-lint-ignore no-explicit-any
        cards: (i.cards as any[]).slice(0, 12).map((c: any, n2: number) => ({
          id: `c${n2 + 1}${rid(3)}`, kind: c.kind === "shoot" ? "shoot" : "talk", title: clean(c.title, 60),
          text: clean(c.text, 400), tip: clean(c.tip, 300), seconds: Math.max(1, Math.min(30, Number(c.seconds) || 5)),
        })),
      }));
      fresh.picked = "";
      await saveHouse(k, a, fresh);
      return { house: await pub(fresh) };
    }

    case "pick": {
      const h = await houseFor(a, clean(b.house, 20));
      const id = clean(b.idea, 20);
      if (id && !h.ideas.some((i) => i.id === id)) throw new Fail("That idea is gone.", 404);
      h.picked = id;
      await saveHouse(k, a, h);
      return { house: await pub(h) };
    }

    case "clip_done": {
      const h = await houseFor(a, clean(b.house, 20));
      const path = clean(b.path, 240);
      if (!path.startsWith(`${a.slug}/${h.id}/clips/`)) throw new Fail("That clip is not from this house.");
      const { data } = await sb.storage.from(BUCKET).list(`${a.slug}/${h.id}/clips`, { search: path.split("/").pop() });
      const f = data?.find((x) => `${a.slug}/${h.id}/clips/${x.name}` === path);
      // deno-lint-ignore no-explicit-any
      const bytes = Number((f?.metadata as any)?.size ?? 0);
      if (!f || bytes < 1000) throw new Fail("The clip did not arrive. Try again.", 400);
      await touchHouse(k, h.id);
      return { house: await pub(h), bytes };
    }
  }
  throw new Fail("Unknown action.");
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") ?? "";
  const headers = { ...cors(origin), "Content-Type": "application/json" };
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(origin) });
  if (req.method !== "POST") return new Response(JSON.stringify({ error: "POST only" }), { status: 405, headers });
  if (origin && !ORIGINS.has(origin)) return new Response(JSON.stringify({ error: "not allowed" }), { status: 403, headers });
  try {
    const b = await req.json().catch(() => null);
    if (!b || typeof b !== "object" || Array.isArray(b)) throw new Fail("Bad request.");
    return new Response(JSON.stringify(await act(b)), { headers });
  } catch (e) {
    const f = e instanceof Fail ? e : new Fail("Something went wrong. Try again.", 500);
    if (!(e instanceof Fail)) console.error("agent-walk", (e as Error)?.message);
    return new Response(JSON.stringify({ error: f.message }), { status: f.status, headers });
  }
});
