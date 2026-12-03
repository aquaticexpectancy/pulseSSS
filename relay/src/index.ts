// pulseSSS relay + forbandelse.com - live heart rate for website visitors.
//
//   https://forbandelse.com/          the site: just the live pulse
//   wss://forbandelse.com/source      pulseSSS connects here (Authorization: Bearer PUSH_TOKEN)
//   wss://forbandelse.com/live        visitors' browsers connect here (read-only)
//   https://forbandelse.com/now       current value as JSON
//   https://forbandelse.com/embed.js  drop-in script for any page
//   https://forbandelse.com/widget    bare pulse page for iframes
//   POST https://forbandelse.com/push the pulseSSS Phone app (Authorization: Bearer <phone key>)
//   POST https://forbandelse.com/settings  the phone app's admin panel: scraper mode and honeypot
//   POST https://forbandelse.com/track     now playing, from the Scandium SoundCloud client (phone key)
//
// Every pulse message also carries `viewers` (people on the site right now; pulseSSS itself and
// scrapers don't count) and `track` (what's playing, or null).
//
// Scrapers (set from the phone's admin panel, off by default):
//   Requests to /now and /live that look scripted (bot user agent, no browser headers, or a page on
//   another site) count as scrapers. "fake" serves them a made-up heart rate that looks real; "block"
//   refuses them. "prank" serves rotating text (yours or built-in) and silly numbers, 9999 viewers and
//   a rickroll as now playing. "climb" serves a believable heart rate that only ever goes up (survives
//   a scraper that parses it as a number). pulseSSS on the PC sends PUSH_TOKEN on /live, never a scraper.
//   Honeypot: a hidden link on the site and paths robots.txt forbids. Only bots open them; their IP is
//   caught for 7 days and gets fake data (or nothing, in block mode) everywhere.
//   ALLOWED_ORIGINS (comma-separated, e.g. "https://myblog.com") lists other sites allowed to embed.
//
// Sources, in priority order:
//   1. pulseSSS on the PC (direct Bluetooth, no middleman)
//   2. the pulseSSS Phone app (the iPhone holds the Air and posts readings here)
//   3. Pulsoid (phone app connected to the Air) - used only while visitors are watching and
//      pulseSSS isn't live, e.g. when you're away from the PC. pulseSSS sends the Pulsoid token
//      (kept in this object's storage); the PULSOID_TOKEN secret is used if it never has.
//
// One Durable Object holds every connection with the Hibernation API. pulseSSS only streams while
// someone is watching; otherwise it sends "ping", which is auto-answered without waking the object,
// so an unwatched relay costs nothing.

import { DurableObject } from "cloudflare:workers";

interface Env {
  PULSE: DurableObjectNamespace<Pulse>;
  PUSH_TOKEN: string;
  PULSOID_TOKEN?: string;  // optional fallback; token with data:heart_rate:read
  PULSOID_URL?: string;    // override for local testing
  ALLOWED_ORIGINS?: string; // other sites allowed to embed, comma-separated origins
}

type Reading = { bpm: number | null; t: number; online: boolean };
type Via = "pc" | "phone" | "pulsoid" | null;
type Snapshot = {
  type: "pulse"; bpm: number | null; online: boolean; age: number | null; via: Via;
  viewers?: number; countries?: [string, number][]; track?: PublicTrack | null;
};
/** Now playing. `until` is when it lapses unless refreshed (Scandium re-sends every 60 s while playing).
 *  `position` (ms) was the playback position at time `at`; it keeps counting while `playing`. */
type NowPlaying = {
  title: string; artist: string; url?: string; artwork?: string; until: number; via: "scandium" | "phone";
  playing?: boolean; duration?: number; position?: number; at?: number;
};
type PublicTrack = {
  title: string; artist: string; url?: string; artwork?: string; ttl: number;
  playing: boolean; duration: number | null; position: number | null;
};

const EMPTY: Reading = { bpm: null, t: 0, online: false };
const OFFLINE: Snapshot = { type: "pulse", bpm: null, online: false, age: null, via: null };
const STALE_MS = 20_000;          // a reading older than this counts as offline
const SOURCE_GRACE_MS = 3_000;    // give pulseSSS this long to answer a new viewer before falling back
const PULSOID_DEFAULT = "https://dev.pulsoid.net/api/v1/data/real_time";
const PHONE_STALE_MS = 40_000;    // the phone checks in every 15 s even when nobody is watching
const PHONE_SAVE_MS = 20_000;     // persist the phone's reading at most this often (storage writes cost)
const PHONE_EVERY_WATCHED = 2;    // seconds between phone posts while someone is watching
const PHONE_EVERY_IDLE = 15;
const TRACK_SCANDIUM_MS = 150_000; // Scandium heartbeats every 60 s while playing
const TRACK_PAUSED_MS = 15 * 60_000; // a paused track stays up this long (iOS stops Scandium soon after pausing)
const TRACK_PHONE_MS = 45_000;     // the phone's typed track rides along with each push (every 2-15 s)

export type PushResult = { ok: boolean; viewers: number; every: number };

// ---------- scrapers ----------
type ScraperMode = "off" | "fake" | "prank" | "climb" | "block";
/** `prank`: your own line for prank mode (plain text); empty = the built-in ones. */
type Shield = { scrapers: ScraperMode; honeypot: boolean; prank: string; climbStart?: number };
/** What a scraper gets: like a pulse message, but in prank mode `bpm` can be text. */
type Bait = Omit<Snapshot, "bpm"> & { bpm: number | string | null };
type Trap = { at: number; until: number; hits: number; ua: string; country: string };
/** Who's asking, worked out by the Worker and passed to the Durable Object. */
type Visitor = { ip: string; ua: string; country: string; scripted: boolean; trusted: boolean };
export type ShieldResult = Shield & {
  decoys: number;
  trapped: { ip: string; at: number; hits: number; ua: string; country: string }[];
};

const SHIELD_DEFAULT: Shield = { scrapers: "off", honeypot: false, prank: "" };
const PRANK_LINES = [
  "stop scraping me", "get your own heart", "404: heart not found", "nice try", "skill issue",
  "ask next time", "i can see you", "pulselog? more like pulse-flop", "touch grass", "error: too nosy",
];
const PRANK_NUMBERS = [0, 420, 1337, 69, 9001, -1, 3, 300];
// A harmless animated rainbow "NICE TRY" card, served as the now-playing artwork in prank mode. If a
// scraper's page renders now-playing art (our own embed.js does: img.src = artwork), they embed this.
// It is a plain image in the image field - not injected markup - so it can't run code on their page.
const PRANK_IMAGE = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI1MDAiIGhlaWdodD0iNTAwIiB2aWV3Qm94PSIwIDAgNTAwIDUwMCI+PGRlZnM+PGxpbmVhckdyYWRpZW50IGlkPSJnIiB4MT0iMCIgeTE9IjAiIHgyPSIxIiB5Mj0iMSI+PHN0b3Agb2Zmc2V0PSIwIiBzdG9wLWNvbG9yPSIjZmYxZTFlIi8+PHN0b3Agb2Zmc2V0PSIuMTciIHN0b3AtY29sb3I9IiNmZjk1MDAiLz48c3RvcCBvZmZzZXQ9Ii4zMyIgc3RvcC1jb2xvcj0iI2ZmZTYwMCIvPjxzdG9wIG9mZnNldD0iLjUiIHN0b3AtY29sb3I9IiMyM2QxNjAiLz48c3RvcCBvZmZzZXQ9Ii42NiIgc3RvcC1jb2xvcj0iIzBhYTVmZiIvPjxzdG9wIG9mZnNldD0iLjgzIiBzdG9wLWNvbG9yPSIjOWI1Y2ZmIi8+PHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjZmYzYmFjIi8+PGFuaW1hdGVUcmFuc2Zvcm0gYXR0cmlidXRlTmFtZT0iZ3JhZGllbnRUcmFuc2Zvcm0iIHR5cGU9InJvdGF0ZSIgZnJvbT0iMCAuNSAuNSIgdG89IjM2MCAuNSAuNSIgZHVyPSI3cyIgcmVwZWF0Q291bnQ9ImluZGVmaW5pdGUiLz48L2xpbmVhckdyYWRpZW50PjwvZGVmcz48cmVjdCB3aWR0aD0iNTAwIiBoZWlnaHQ9IjUwMCIgZmlsbD0idXJsKCNnKSIvPjx0ZXh0IHg9IjI1MCIgeT0iMjMyIiBmb250LWZhbWlseT0ibW9ub3NwYWNlIiBmb250LXNpemU9IjYyIiBmb250LXdlaWdodD0iYm9sZCIgZmlsbD0iI2ZmZiIgdGV4dC1hbmNob3I9Im1pZGRsZSIgc3R5bGU9InBhaW50LW9yZGVyOnN0cm9rZTtzdHJva2U6IzAwMDY7c3Ryb2tlLXdpZHRoOjQiPk5JQ0UgVFJZPC90ZXh0Pjx0ZXh0IHg9IjI1MCIgeT0iMjkyIiBmb250LWZhbWlseT0ibW9ub3NwYWNlIiBmb250LXNpemU9IjI2IiBmaWxsPSIjZmZmIiB0ZXh0LWFuY2hvcj0ibWlkZGxlIiBzdHlsZT0icGFpbnQtb3JkZXI6c3Ryb2tlO3N0cm9rZTojMDAwNjtzdHJva2Utd2lkdGg6MyI+Z2V0IHlvdXIgb3duIGhlYXJ0PC90ZXh0Pjwvc3ZnPg==";
const RICKROLL = { title: "Never Gonna Give You Up", artist: "Rick Astley",
  url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", artwork: PRANK_IMAGE,
  ttl: 600_000, playing: true, duration: 213_000 };
const TRAP_MS = 7 * 24 * 3600_000;   // a caught IP stays caught this long
const TRAP_SAVE_MS = 60_000;         // persist repeat hits at most this often (storage writes cost)
const TRAP_MAX = 500;
const TRAP_PATHS = new Set(["/api/v1/live.json", "/api/heartrate"]);
const BOT_UA = /curl|wget|\bnode\b|deno|\bbun\/|python|httpx|aiohttp|requests|urllib|node-fetch|undici|axios|go-http|okhttp|java\/|libwww|scrapy|httpclient|headless|phantom|puppeteer|playwright|selenium|postman|insomnia|powershell|^$/i;

/** A believable heart rate that drifts smoothly over minutes. The same at a given moment for everyone. */
function fakeBpm(now = Date.now()): number {
  const t = now / 1000;
  const wobble = ((Math.floor(t / 2) * 2654435761) >>> 0) % 3 - 1;  // ±1, steady for 2 s
  return Math.round(78 + 9 * Math.sin(t / 211) + 5 * Math.sin(t / 47 + 1.3) + 2.5 * Math.sin(t / 9 + 0.7)) + wobble;
}

function fakeSnapshot(): Snapshot {
  return { type: "pulse", bpm: fakeBpm(), online: true, age: 300 + (Date.now() % 1400), via: "pc" };
}

/** Prank mode: every 8 s a new line (yours, or a built-in one), with a silly number every third turn. */
function prankSnapshot(line: string): Bait {
  const turn = Math.floor(Date.now() / 8000);
  const custom = line.trim();
  let bpm: number | string;
  if (turn % 3 === 2) bpm = PRANK_NUMBERS[turn % PRANK_NUMBERS.length];
  else if (custom && turn % 2 === 0) bpm = custom;
  else bpm = PRANK_LINES[turn % PRANK_LINES.length];
  const position = (Date.now() % RICKROLL.duration);
  return { type: "pulse", bpm, online: true, age: 0, via: "pc", viewers: 9999, track: { ...RICKROLL, position } };
}

const CLIMB_BASE = 72;        // where the runaway heart rate starts
const CLIMB_STEP_MS = 2_000;  // +1 bpm every this long, forever (never comes back down)

/** climb mode: a believable number that only ever goes up since `start`. Survives his parseInt. */
function climbSnapshot(start: number): Bait {
  const bpm = Math.min(99_999, CLIMB_BASE + Math.floor(Math.max(0, Date.now() - start) / CLIMB_STEP_MS));
  return { type: "pulse", bpm, online: true, age: 300 + (Date.now() % 1400), via: "pc" };
}

/** Prank text goes into other people's pages: keep it short plain text with nothing HTML-ish in it. */
function cleanPrank(v: unknown): string {
  return typeof v === "string" ? v.replace(/[<>&"'`\\]/g, "").replace(/\s+/g, " ").trim().slice(0, 60) : "";
}

function originAllowed(origin: string, url: URL, env: Env): boolean {
  let host: string;
  try { host = new URL(origin).host; } catch { return false; }
  if (host === url.host) return true;
  return (env.ALLOWED_ORIGINS ?? "").split(",").map(s => s.trim()).filter(Boolean).includes(origin);
}

/** Does this request look like a script rather than someone's browser on the site? */
function looksScripted(request: Request, url: URL, env: Env, websocket: boolean): boolean {
  if (BOT_UA.test(request.headers.get("User-Agent") ?? "")) return true;
  const origin = request.headers.get("Origin");
  if (origin) return !originAllowed(origin, url, env);
  if (websocket) return true;                       // browsers always send Origin on WebSockets
  return !request.headers.get("Sec-Fetch-Mode");    // browsers send Sec-Fetch-*; scripts rarely do
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

export class Pulse extends DurableObject<Env> {
  // Pulsoid fallback state. Only exists while the object is awake (an open outbound socket keeps it so).
  private pulsoid: WebSocket | null = null;
  private pulsoidStarting = false;
  private pulsoidBpm: number | null = null;
  private pulsoidT = 0;
  private pulsoidBackoff = 5_000;
  private token: string | undefined | null = null;  // null = not loaded from storage yet
  // Phone app state. Kept in memory, saved to storage now and then so it survives hibernation.
  private phone: Reading | null = null;              // null = not loaded from storage yet
  private phoneSaved = 0;
  private phoneKeyHash: string | undefined | null = null;
  // Scraper settings and the honeypot's catch, loaded from storage on first use.
  private shield: Shield | null = null;
  private trapped: Record<string, Trap> | null = null;
  private trapSaved = 0;
  // Now playing. undefined = not loaded from storage yet.
  private track: NowPlaying | null | undefined = undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  // ---------- connections ----------
  private sources(except?: WebSocket) {
    return this.ctx.getWebSockets("source").filter(ws => ws !== except);
  }

  private viewers(except?: WebSocket) {
    return this.ctx.getWebSockets("viewer").filter(ws => ws !== except);
  }

  /** People watching: viewer sockets minus pulseSSS on the PC (tagged "pc"). */
  private publicViewers(except?: WebSocket): number {
    return this.viewers(except).filter(ws => !this.ctx.getTags(ws).includes("pc")).length;
  }

  /** Countries of the people watching (viewer sockets minus the PC), most first. No IPs, no cities. */
  private publicCountries(except?: WebSocket): [string, number][] {
    const count: Record<string, number> = {};
    for (const ws of this.viewers(except)) {
      if (this.ctx.getTags(ws).includes("pc")) continue;
      const cc = (ws.deserializeAttachment() as { c?: string } | null)?.c;
      if (cc && /^[A-Z]{2}$/.test(cc)) count[cc] = (count[cc] ?? 0) + 1;
    }
    return Object.entries(count).sort((a, b) => b[1] - a[1]).slice(0, 8);
  }

  private publicTrack(): PublicTrack | null {
    const t = this.track;
    const ttl = t ? t.until - Date.now() : 0;
    if (!t || ttl <= 0) return null;
    const playing = t.playing ?? true;
    let position: number | null = null;
    if (typeof t.position === "number" && typeof t.at === "number") {
      position = t.position + (playing ? Date.now() - t.at : 0);
      if (t.duration) position = Math.min(position, t.duration);
    }
    return { title: t.title, artist: t.artist, url: t.url, artwork: t.artwork, ttl,
      playing, duration: t.duration ?? null, position };
  }

  /** Adds the watching count and now playing to a pulse message. */
  private dress(msg: Snapshot, except?: WebSocket): Snapshot {
    return { ...msg, viewers: this.publicViewers(except), countries: this.publicCountries(except), track: this.publicTrack() };
  }

  // The latest PC reading lives on the source socket's attachment, which survives hibernation.
  private reading(except?: WebSocket): Reading {
    const src = this.sources(except)[0];
    return src ? ((src.deserializeAttachment() as Reading | null) ?? EMPTY) : EMPTY;
  }

  private pcLive(except?: WebSocket): boolean {
    const r = this.reading(except);
    return r.online && r.bpm != null && Date.now() - r.t < STALE_MS;
  }

  private phoneLive(): boolean {
    const r = this.phone;
    return !!r && r.online && r.bpm != null && Date.now() - r.t < PHONE_STALE_MS;
  }

  private async loadPhone() {
    if (this.phone === null) this.phone = (await this.ctx.storage.get<Reading>("phone")) ?? EMPTY;
    if (this.track === undefined) this.track = (await this.ctx.storage.get<NowPlaying>("track")) ?? null;
  }

  private pulsoidLive(): boolean {
    return this.pulsoidBpm != null && Date.now() - this.pulsoidT < STALE_MS;
  }

  async snapshot(): Promise<Snapshot> {
    await this.loadPhone();
    return this.now();
  }

  now(except?: WebSocket): Snapshot {
    return this.dress(this.bare(except), except);
  }

  private bare(except?: WebSocket): Snapshot {
    if (this.pcLive(except)) {
      const r = this.reading(except);
      return { type: "pulse", bpm: r.bpm, online: true, age: Date.now() - r.t, via: "pc" };
    }
    if (this.phoneLive()) {
      const r = this.phone!;
      return { type: "pulse", bpm: r.bpm, online: true, age: Date.now() - r.t, via: "phone" };
    }
    if (this.pulsoidLive()) {
      return { type: "pulse", bpm: this.pulsoidBpm, online: true, age: Date.now() - this.pulsoidT, via: "pulsoid" };
    }
    return OFFLINE;
  }

  private broadcast(msg: Snapshot, except?: WebSocket) {
    const text = JSON.stringify(this.dress(msg, except));
    for (const ws of this.viewers(except)) {
      try { ws.send(text); } catch { /* closing */ }
    }
    // Scrapers in fake/prank mode get made-up data whenever real viewers get an update.
    const decoys = this.ctx.getWebSockets("decoy").filter(ws => ws !== except);
    if (decoys.length) {
      const fake = JSON.stringify(this.bait("fake"));
      for (const ws of decoys) {
        try { ws.send(fake); } catch { /* closing */ }
      }
    }
  }

  private tellSource(except?: WebSocket) {
    const msg = JSON.stringify({ type: "viewers", n: this.viewers(except).length });
    for (const ws of this.sources(except)) {
      try { ws.send(msg); } catch { /* closing */ }
    }
  }

  // ---------- Pulsoid fallback ----------
  private async pulsoidToken(): Promise<string | undefined> {
    if (this.token === null) {
      const saved = await this.ctx.storage.get<string>("pulsoidToken");
      this.token = saved === undefined ? this.env.PULSOID_TOKEN : saved || undefined;
    }
    return this.token;
  }

  private async setPulsoidToken(token: string) {
    const clean = /^[\w.-]{8,200}$/.test(token) ? token : "";
    await this.ctx.storage.put("pulsoidToken", clean);  // "" = explicitly none
    if ((clean || undefined) === this.token) return;
    this.token = clean || undefined;
    const wasShowing = this.pulsoidLive();
    this.stopPulsoid();
    if (wasShowing) this.broadcast(this.now());
    this.pulsoidBackoff = 5_000;
    await this.checkFallback();
  }

  private async checkFallback(except?: WebSocket, allowGrace = false) {
    await this.loadPhone();
    const wanted = this.viewers(except).length > 0 && !!(await this.pulsoidToken())
      && !this.pcLive(except) && !this.phoneLive();
    if (!wanted) return this.stopPulsoid();
    if (this.pulsoid || this.pulsoidStarting) return;
    if (allowGrace && this.sources(except).length > 0) {
      // pulseSSS is connected but idle (nobody was watching); it normally answers within a moment.
      await this.ctx.storage.setAlarm(Date.now() + SOURCE_GRACE_MS);
      return;
    }
    await this.startPulsoid();
  }

  private async startPulsoid() {
    this.pulsoidStarting = true;
    try {
      const token = await this.pulsoidToken();
      if (!token) return;
      const base = this.env.PULSOID_URL || PULSOID_DEFAULT;
      const url = `${base}?access_token=${encodeURIComponent(token)}&response_mode=text_plain_only_heart_rate`;
      const resp = await fetch(url, { headers: { Upgrade: "websocket" } });
      const ws = resp.webSocket;
      if (!ws) {
        console.log(`Pulsoid refused the connection: ${resp.status}`);
        return this.retryPulsoid(resp.status === 401 || resp.status === 403 ? 10 * 60_000 : undefined);
      }
      ws.accept();
      this.pulsoid = ws;
      this.pulsoidBackoff = 5_000;
      ws.addEventListener("message", e => this.onPulsoid(e.data));
      const closed = () => {
        if (this.pulsoid !== ws) return;
        this.pulsoid = null;
        this.pulsoidBpm = null;
        if (!this.pcLive() && !this.phoneLive()) this.broadcast(OFFLINE);
        this.retryPulsoid();
      };
      ws.addEventListener("close", closed);
      ws.addEventListener("error", closed);
    } catch (err) {
      console.log(`Pulsoid connection failed: ${err}`);
      this.retryPulsoid();
    } finally {
      this.pulsoidStarting = false;
    }
  }

  private onPulsoid(data: string | ArrayBuffer) {
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    let bpm = Number.parseInt(text, 10);
    if (Number.isNaN(bpm)) {
      try { bpm = JSON.parse(text)?.data?.heart_rate; } catch { return; }
    }
    if (!(bpm > 20 && bpm < 260)) return;
    this.pulsoidBpm = Math.round(bpm);
    this.pulsoidT = Date.now();
    if (!this.pcLive() && !this.phoneLive())
      this.broadcast({ type: "pulse", bpm: this.pulsoidBpm, online: true, age: 0, via: "pulsoid" });
  }

  private stopPulsoid() {
    const ws = this.pulsoid;
    this.pulsoid = null;
    this.pulsoidBpm = null;
    if (ws) try { ws.close(1000, "not needed"); } catch { /* already closed */ }
  }

  private retryPulsoid(ms?: number) {
    const delay = ms ?? this.pulsoidBackoff;
    this.pulsoidBackoff = Math.min(this.pulsoidBackoff * 2, 120_000);
    this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + delay));
  }

  // ---------- phone app ----------
  private async phoneKey(): Promise<string | undefined> {
    if (this.phoneKeyHash === null) this.phoneKeyHash = (await this.ctx.storage.get<string>("phoneKeyHash")) || undefined;
    return this.phoneKeyHash;
  }

  private async setPhoneKeyHash(hash: string) {
    const clean = /^[0-9a-f]{64}$/.test(hash) ? hash : "";
    if ((clean || undefined) === (await this.phoneKey())) return;
    this.phoneKeyHash = clean || undefined;
    await this.ctx.storage.put("phoneKeyHash", clean);
    // A new or removed key: whatever the old phone sent no longer counts.
    await this.loadPhone();
    if (this.phone?.online) {
      const wasLive = this.phoneLive();
      this.phone = { ...this.phone, online: false };
      await this.ctx.storage.put("phone", this.phone);
      if (wasLive && !this.pcLive()) this.broadcast(this.now());
      await this.checkFallback();
    }
  }

  /** A reading (or null = stopped) from the phone app. `keyHash` is sha256 of its bearer key. */
  private async phoneKeyOk(keyHash: string): Promise<boolean> {
    const want = await this.phoneKey();
    const enc = new TextEncoder();
    const a = enc.encode(keyHash), b = enc.encode(want ?? "");
    return !!want && a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
  }

  async push(keyHash: string, bpm: number | null, typed?: unknown): Promise<PushResult | null> {
    if (!(await this.phoneKeyOk(keyHash))) return null;

    await this.loadPhone();
    await this.phoneTrack(typed, bpm);
    const wasLive = this.phoneLive();
    const now = Date.now();
    if (bpm != null && bpm > 20 && bpm < 260) {
      this.phone = { bpm: Math.round(bpm), t: now, online: true };
      this.stopPulsoid();
      if (!this.pcLive()) this.broadcast({ type: "pulse", bpm: this.phone.bpm, online: true, age: 0, via: "phone" });
      if (!wasLive) await this.ctx.storage.setAlarm(now + PHONE_STALE_MS + 1_000);  // notices the phone going quiet
    } else {
      this.phone = { ...(this.phone ?? EMPTY), online: false };
      if (wasLive && !this.pcLive()) this.broadcast(this.now());
      await this.checkFallback();
    }
    if (now - this.phoneSaved > PHONE_SAVE_MS || !this.phone.online || !wasLive) {
      this.phoneSaved = now;
      await this.ctx.storage.put("phone", this.phone);
    }
    const viewers = this.viewers().length;
    return { ok: true, viewers, every: viewers > 0 ? PHONE_EVERY_WATCHED : PHONE_EVERY_IDLE };
  }

  // ---------- now playing ----------
  private async saveTrack(t: NowPlaying | null) {
    this.track = t;
    await this.ctx.storage.put("track", t);
  }

  /** The phone's typed track (admin panel), sent with each push. Scandium's live one wins while fresh. */
  private async phoneTrack(typed: unknown, bpm: number | null) {
    const cur = this.track;
    const scandiumLive = cur?.via === "scandium" && cur.until > Date.now();
    if (typeof typed === "string" && typed.trim() && bpm != null) {
      if (scandiumLive) return;
      const title = typed.trim().slice(0, 120);
      const changed = cur?.via !== "phone" || cur.title !== title;
      this.track = { title, artist: "", until: Date.now() + TRACK_PHONE_MS, via: "phone" };
      if (changed) await this.saveTrack(this.track);  // the broadcast that follows the reading carries it
    } else if (cur?.via === "phone") {
      await this.saveTrack(null);
    }
  }

  /** Scandium: what's playing (or `playing: false`). */
  async setTrack(keyHash: string, body: Record<string, unknown>): Promise<boolean> {
    if (!(await this.phoneKeyOk(keyHash))) return false;
    await this.loadPhone();
    const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
    const https = (v: unknown, host: RegExp) => {
      const text = str(v, 400);
      try {
        const u = new URL(text);
        return u.protocol === "https:" && host.test(u.hostname) ? u.toString() : undefined;
      } catch { return undefined; }
    };
    const title = str(body.title, 160);
    const ms = (v: unknown) => (typeof v === "number" && v >= 0 && v < 24 * 3600_000 ? Math.round(v) : undefined);
    if (title) {
      // Playing, or paused (still loaded). No title = stopped, which clears it below.
      const playing = body.playing === true;
      const now = Date.now();
      const prev = this.publicTrack();
      const next: NowPlaying = {
        title,
        artist: str(body.artist, 80),
        url: https(body.url, /(^|\.)soundcloud\.com$/),
        artwork: https(body.artwork, /(^|\.)sndcdn\.com$/),
        until: now + (playing ? TRACK_SCANDIUM_MS : TRACK_PAUSED_MS),
        via: "scandium",
        playing, duration: ms(body.duration), position: ms(body.position), at: now,
      };
      await this.saveTrack(next);
      // Heartbeats that only confirm what viewers already show don't need a broadcast.
      const drift = prev?.position != null && next.position != null ? Math.abs(prev.position - next.position) : Infinity;
      const changed = !prev || prev.title !== next.title || prev.artist !== next.artist
        || prev.playing !== playing || drift > 2_000;
      if (changed) this.broadcast(this.bare());
    } else if (this.track?.via === "scandium") {
      await this.saveTrack(null);
      this.broadcast(this.bare());
    }
    return true;
  }

  // ---------- scrapers and honeypot ----------
  private async loadShield(): Promise<Shield> {
    if (this.shield === null) this.shield = { ...SHIELD_DEFAULT, ...(await this.ctx.storage.get<Shield>("shield")) };
    return this.shield;
  }

  private async loadTrapped(): Promise<Record<string, Trap>> {
    if (this.trapped === null) {
      this.trapped = (await this.ctx.storage.get<Record<string, Trap>>("trapped")) ?? {};
      const now = Date.now();
      for (const [ip, t] of Object.entries(this.trapped)) if (t.until < now) delete this.trapped[ip];
    }
    return this.trapped;
  }

  /** What a visitor to /now or /live gets: the real feed, a fake one, or nothing. */
  /** Fake data for a scraper; prank mode overrides plain fake (trapped IPs included). */
  private bait(action: "fake" | "prank" | "climb"): Bait {
    const shield = this.shield ?? SHIELD_DEFAULT;
    const mode = action === "fake" ? shield.scrapers : action;  // trapped IPs follow the current mode
    if (mode === "prank") return prankSnapshot(shield.prank);
    if (mode === "climb") return climbSnapshot(shield.climbStart ?? Date.now());
    return fakeSnapshot();
  }

  private async actionFor(v: Visitor): Promise<"real" | "fake" | "prank" | "climb" | "block"> {
    if (v.trusted) return "real";
    const shield = await this.loadShield();
    if (shield.honeypot && v.ip) {
      const t = (await this.loadTrapped())[v.ip];
      if (t && t.until > Date.now()) return shield.scrapers === "off" ? "fake" : shield.scrapers;
    }
    if (v.scripted && shield.scrapers !== "off") {
      console.log(`scraper (${shield.scrapers}): ${v.ip} ${v.country} ${v.ua.slice(0, 80)}`);
      return shield.scrapers;
    }
    return "real";
  }

  async nowFor(v: Visitor): Promise<Snapshot | Bait | "block"> {
    const action = await this.actionFor(v);
    if (action === "block") return "block";
    if (action !== "real") return this.bait(action);
    return this.snapshot();
  }

  /** Someone opened a honeypot path. Returns null when the honeypot is off (the path is a plain 404). */
  async trap(v: Visitor): Promise<Bait | null> {
    const shield = await this.loadShield();
    if (!shield.honeypot || v.trusted || !v.ip) return null;
    const trapped = await this.loadTrapped();
    const now = Date.now();
    const old = trapped[v.ip];
    trapped[v.ip] = {
      at: now, until: now + TRAP_MS, hits: (old?.hits ?? 0) + 1,
      ua: v.ua.slice(0, 120), country: v.country,
    };
    if (!old) console.log(`honeypot caught ${v.ip} ${v.country} ${v.ua.slice(0, 80)}`);
    const ips = Object.keys(trapped);
    if (ips.length > TRAP_MAX) {
      ips.sort((a, b) => trapped[a].at - trapped[b].at);
      for (const ip of ips.slice(0, ips.length - TRAP_MAX)) delete trapped[ip];
    }
    if (!old || now - this.trapSaved > TRAP_SAVE_MS) {
      this.trapSaved = now;
      await this.ctx.storage.put("trapped", trapped);
    }
    return this.bait("fake");
  }

  /** The phone's admin panel: read and change the scraper settings. */
  async settings(keyHash: string, change: { scrapers?: unknown; honeypot?: unknown; prank?: unknown; clearTrapped?: unknown })
    : Promise<ShieldResult | null> {
    if (!(await this.phoneKeyOk(keyHash))) return null;
    const shield = await this.loadShield();
    const trapped = await this.loadTrapped();
    let dirty = false;
    if (change.scrapers === "off" || change.scrapers === "fake" || change.scrapers === "prank"
        || change.scrapers === "climb" || change.scrapers === "block") {
      // Start (or restart) the climb when switching into it, so it begins at the base each time.
      if (change.scrapers === "climb" && shield.scrapers !== "climb") shield.climbStart = Date.now();
      shield.scrapers = change.scrapers;
      dirty = true;
    }
    if (typeof change.honeypot === "boolean") {
      shield.honeypot = change.honeypot;
      dirty = true;
    }
    if (typeof change.prank === "string") {
      shield.prank = cleanPrank(change.prank);
      dirty = true;
    }
    if (dirty) await this.ctx.storage.put("shield", shield);
    if (change.clearTrapped === true) {
      this.trapped = {};
      await this.ctx.storage.put("trapped", {});
    }
    const list = Object.entries(this.trapped ?? trapped)
      .map(([ip, t]) => ({ ip, at: t.at, hits: t.hits, ua: t.ua, country: t.country }))
      .sort((a, b) => b.at - a.at)
      .slice(0, 50);
    return { ...shield, decoys: this.ctx.getWebSockets("decoy").length, trapped: list };
  }

  async alarm() {
    await this.loadPhone();
    if (this.phone?.online) {
      if (this.phoneLive()) {
        // Still posting: check again once its latest reading would go stale.
        await this.ctx.storage.setAlarm(this.phone.t + PHONE_STALE_MS + 1_000);
      } else {
        // The phone went quiet (app killed, out of signal): tell visitors.
        this.phone = { ...this.phone, online: false };
        await this.ctx.storage.put("phone", this.phone);
        if (!this.pcLive()) this.broadcast(this.now());
      }
    }
    await this.checkFallback();
  }

  // ---------- WebSocket lifecycle ----------
  async fetch(request: Request): Promise<Response> {
    let role: "source" | "viewer" | "decoy" = new URL(request.url).pathname === "/source" ? "source" : "viewer";
    let trusted = false;
    let country = "";
    if (role === "viewer") {
      // The Worker always sets this header (overwriting anything the client sent).
      let v: Visitor;
      try { v = JSON.parse(request.headers.get("X-Pulse-Visitor") ?? ""); } catch { return new Response("Bad request", { status: 400 }); }
      const action = await this.actionFor(v);
      if (action === "block") return new Response("Forbidden", { status: 403 });
      if (action === "fake" || action === "prank" || action === "climb") role = "decoy";
      trusted = v.trusted;
      country = v.country;
    }
    const [client, server] = Object.values(new WebSocketPair());
    if (role === "source") {
      for (const old of this.sources()) old.close(4000, "replaced by a newer connection");
      server.serializeAttachment(EMPTY);
    }
    // pulseSSS on the PC reads the feed too; tag it so it isn't counted as someone watching.
    this.ctx.acceptWebSocket(server, role === "viewer" && trusted ? [role, "pc"] : [role]);
    // Remember just the viewer's country (for "watching from 🇩🇰"), never their IP.
    if (role === "viewer" && !trusted) server.serializeAttachment({ c: country });
    if (role === "decoy") {
      // Not counted as a viewer, so a scraper doesn't keep pulseSSS and the phone streaming.
      server.send(JSON.stringify(this.bait("fake")));
      return new Response(null, { status: 101, webSocket: client });
    }
    await this.loadPhone();
    if (role === "viewer") this.broadcast(this.bare());  // the newcomer's first message, and a new count for everyone
    this.tellSource();
    if (role === "viewer") await this.checkFallback(undefined, true);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (!this.ctx.getTags(ws).includes("source") || typeof message !== "string") return;
    let m: { type?: string; bpm?: number; token?: string; hash?: string };
    try { m = JSON.parse(message); } catch { return; }

    if (m.type === "hr" && typeof m.bpm === "number" && m.bpm > 20 && m.bpm < 260) {
      await this.loadPhone();  // also loads now playing, which the broadcast carries
      const bpm = Math.round(m.bpm);
      ws.serializeAttachment({ bpm, t: Date.now(), online: true } satisfies Reading);
      this.stopPulsoid();  // the PC is live again, it wins
      this.broadcast({ type: "pulse", bpm, online: true, age: 0, via: "pc" });
    } else if (m.type === "pulsoid-token" && typeof m.token === "string") {
      await this.setPulsoidToken(m.token);
    } else if (m.type === "phone-key" && typeof m.hash === "string") {
      await this.setPhoneKeyHash(m.hash);
    } else if (m.type === "offline") {
      const prev = (ws.deserializeAttachment() as Reading | null) ?? EMPTY;
      ws.serializeAttachment({ ...prev, online: false });
      await this.loadPhone();
      this.broadcast(this.now());
      await this.checkFallback();
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    const tags = this.ctx.getTags(ws);
    const wasSource = tags.includes("source");
    try { ws.close(code, reason); } catch { /* already closed */ }
    if (tags.includes("decoy")) return;
    if (wasSource) {
      await this.loadPhone();
      if (this.sources(ws).length === 0) this.broadcast(this.now(ws), ws);
    } else {
      this.tellSource(ws);
      await this.loadPhone();
      this.broadcast(this.bare(ws), ws);  // one fewer watching
    }
    await this.checkFallback(ws);
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws, 1011, "error");
  }
}

async function tokenOk(header: string | null, token: string | undefined): Promise<boolean> {
  if (!token || !header) return false;
  const enc = new TextEncoder();
  const a = enc.encode(header), b = enc.encode(`Bearer ${token}`);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

const CORS = { "Access-Control-Allow-Origin": "*" };
const html = (body: string) =>
  new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const stub = env.PULSE.getByName("main");
    const upgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
    const visitor = async (websocket: boolean): Promise<Visitor> => ({
      ip: request.headers.get("CF-Connecting-IP") ?? "",
      ua: request.headers.get("User-Agent") ?? "",
      country: (request.cf?.country as string | undefined) ?? "",
      scripted: looksScripted(request, url, env, websocket),
      trusted: await tokenOk(request.headers.get("Authorization"), env.PUSH_TOKEN),
    });

    switch (url.pathname) {
      case "/":
        return html(SITE_HTML);

      case "/widget":
        return html(WIDGET_HTML);

      case "/source":
        if (!upgrade) return new Response("WebSocket required", { status: 426 });
        if (!(await tokenOk(request.headers.get("Authorization"), env.PUSH_TOKEN)))
          return new Response("Unauthorized", { status: 401 });
        return stub.fetch(request);

      case "/live": {
        if (!upgrade) return new Response("WebSocket required", { status: 426 });
        const forwarded = new Request(request);
        forwarded.headers.set("X-Pulse-Visitor", JSON.stringify(await visitor(true)));
        return stub.fetch(forwarded);
      }

      case "/now": {
        const result = await stub.nowFor(await visitor(false));
        if (result === "block") return new Response("Forbidden", { status: 403, headers: CORS });
        return Response.json(result, { headers: { ...CORS, "Cache-Control": "no-store" } });
      }

      case "/robots.txt":
        // Polite crawlers stay out of the honeypot.
        return new Response("User-agent: *\nDisallow: /api/\n", {
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" },
        });

      case "/track": {
        if (request.method !== "POST") return new Response("POST required", { status: 405 });
        const auth = request.headers.get("Authorization") ?? "";
        if (!auth.startsWith("Bearer ") || auth.length > 300) return new Response("Unauthorized", { status: 401 });
        let body: Record<string, unknown>;
        try { body = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
        if (!(await stub.setTrack(await sha256(auth.slice(7)), body ?? {}))) return new Response("Unauthorized", { status: 401 });
        return Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
      }

      case "/settings": {
        if (request.method !== "POST") return new Response("POST required", { status: 405 });
        const auth = request.headers.get("Authorization") ?? "";
        if (!auth.startsWith("Bearer ") || auth.length > 300) return new Response("Unauthorized", { status: 401 });
        let body: Record<string, unknown>;
        try { body = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
        const result = await stub.settings(await sha256(auth.slice(7)), body ?? {});
        if (!result) return new Response("Unauthorized", { status: 401 });
        return Response.json(result, { headers: { "Cache-Control": "no-store" } });
      }

      case "/push": {
        if (request.method !== "POST") return new Response("POST required", { status: 405 });
        const auth = request.headers.get("Authorization") ?? "";
        if (!auth.startsWith("Bearer ") || auth.length > 300) return new Response("Unauthorized", { status: 401 });
        let body: { bpm?: unknown; track?: unknown };
        try { body = await request.json(); } catch { return new Response("Bad JSON", { status: 400 }); }
        const bpm = typeof body.bpm === "number" ? body.bpm : null;
        const result = await stub.push(await sha256(auth.slice(7)), bpm, body.track);
        if (!result) return new Response("Unauthorized", { status: 401 });
        return Response.json(result, { headers: { "Cache-Control": "no-store" } });
      }

      case "/embed.js":
        return new Response(EMBED_JS, {
          headers: { ...CORS, "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=300" },
        });

      default:
        if (TRAP_PATHS.has(url.pathname)) {
          const bait = await stub.trap(await visitor(false));
          if (bait) return Response.json(bait, { headers: { ...CORS, "Cache-Control": "no-store" } });
        }
        return new Response("Not found", { status: 404 });
    }
  },
} satisfies ExportedHandler<Env>;

// ---------------------------------------------------------------------------------------------
// embed.js - <span data-pulse></span><script src="https://forbandelse.com/embed.js" defer></script>
// Renders: <span class="pulse is-live"><span class="pulse-heart">♥</span><span class="pulse-bpm">76</span>
//          <span class="pulse-unit">bpm</span></span>. Default styles use :where() so your CSS wins.
// Options on the element: data-offline="away" (offline text), data-unit="bpm".
// Also fills <span data-pulse-viewers></span> ("3 watching"), <span data-pulse-countries></span> (flag
// emoji of where viewers are) and <a data-pulse-track></a> (now playing,
// gets class is-playing while there is one).
// Each data-pulse element fires a "pulse" event: e.detail.bpm / .online / .via / .viewers / .track.
const EMBED_JS = `(() => {
  const me = document.currentScript;
  const origin = me ? new URL(me.src).origin : "https://forbandelse.com";
  if (!document.getElementById("pulse-style")) {
    const s = document.createElement("style");
    s.id = "pulse-style";
    s.textContent = \`
:where(.pulse) { display: inline-flex; align-items: baseline; gap: .3em; font-variant-numeric: tabular-nums; white-space: nowrap; }
:where(.pulse-heart) { color: #ff3b5c; display: inline-block; transform-origin: 50% 60%; }
:where(.pulse.is-live .pulse-heart) { animation: pulse-beat var(--pulse-period, 1s) ease-out infinite; }
:where(.pulse-unit) { opacity: .65; font-size: .75em; }
:where(.pulse.is-offline) { opacity: .5; }
:where(.pulse.is-offline .pulse-heart) { filter: grayscale(1); }
:where([data-pulse-track]:not(.is-playing)), :where([data-pulse-viewers]:empty), :where([data-pulse-countries]:empty), :where(.pulse-track-progress[hidden]) { display: none; }
:where(.pulse-track-progress) { display: flex; align-items: center; gap: .6em; font-size: .85em; font-variant-numeric: tabular-nums; }
:where(.pulse-track-bar) { flex: 1; height: 3px; border-radius: 2px; background: rgba(128, 128, 128, .3); overflow: hidden; }
:where(.pulse-track-fill) { display: block; height: 100%; width: 0; background: currentColor; }
@keyframes pulse-beat { 0% { transform: scale(1) } 12% { transform: scale(1.25) } 24% { transform: scale(1) }
  36% { transform: scale(1.1) } 55% { transform: scale(1) } }
@media (prefers-reduced-motion: reduce) { .pulse-heart { animation: none !important; } }\`;
    document.head.appendChild(s);
  }

  const els = [...document.querySelectorAll("[data-pulse]")].filter(el => !el.dataset.pulseReady);
  const viewerEls = [...document.querySelectorAll("[data-pulse-viewers]")];
  const countryEls = [...document.querySelectorAll("[data-pulse-countries]")];
  const trackEls = [...document.querySelectorAll("[data-pulse-track]")];
  if (!els.length && !viewerEls.length && !countryEls.length && !trackEls.length) return;
  for (const el of els) {
    el.dataset.pulseReady = "1";
    el.classList.add("pulse", "is-offline");
    el.innerHTML = '<span class="pulse-heart" aria-hidden="true">\\u2665</span><span class="pulse-bpm"></span><span class="pulse-unit"></span>';
    show(el, null, false, null, null, null);
  }

  function show(el, bpm, online, via, viewers, track, countries) {
    const live = online && bpm != null;
    el.classList.toggle("is-live", live);
    el.classList.toggle("is-offline", !live);
    el.querySelector(".pulse-bpm").textContent = live ? bpm : (el.dataset.offline || "offline");
    el.querySelector(".pulse-unit").textContent = live ? (el.dataset.unit ?? "bpm") : "";
    if (live) el.style.setProperty("--pulse-period", (60 / Math.max(bpm, 30)).toFixed(3) + "s");
    el.setAttribute("title", live ? bpm + " bpm, live" : "heart rate offline");
    el.dispatchEvent(new CustomEvent("pulse", { detail: { bpm: live ? bpm : null, online: live, via: live ? via : null, viewers, track, countries } }));
  }

  function showViewers(n) {
    for (const el of viewerEls) el.textContent = typeof n === "number" && n > 0 ? n + " watching" : "";
  }

  const flag = cc => /^[A-Z]{2}$/.test(cc) ? cc.replace(/./g, c => String.fromCodePoint(127397 + c.charCodeAt(0))) : "";
  function showCountries(list) {
    const parts = Array.isArray(list)
      ? list.map(x => { const f = flag(x[0]); return f ? (x[1] > 1 ? f + "×" + x[1] : f) : ""; }).filter(Boolean)
      : [];
    for (const el of countryEls) el.textContent = parts.join(" ");
  }

  // Playback position: counted forward locally between messages while playing.
  let trackTimer = 0, trackKey = "", prog = null, tick = 0;
  const fmt = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
  function paintProgress() {
    let pos = 0;
    if (prog) {
      pos = prog.position + (prog.playing ? Date.now() - prog.at : 0);
      if (prog.duration) pos = Math.min(pos, prog.duration);
    }
    for (const el of trackEls) {
      const row = el.querySelector(".pulse-track-progress");
      if (!row) continue;
      row.hidden = !prog;
      if (!prog) continue;
      row.querySelector(".pulse-track-fill").style.width = prog.duration ? (100 * pos / prog.duration).toFixed(2) + "%" : "0%";
      row.querySelector(".pulse-track-time").textContent =
        (prog.playing ? "" : "paused \\u00b7 ") + fmt(pos) + (prog.duration ? " / " + fmt(prog.duration) : "");
    }
  }

  function showTrack(t) {
    clearTimeout(trackTimer);
    clearInterval(tick);
    const key = t ? t.title + "\\n" + t.artist + "\\n" + (t.artwork || "") : "";
    if (t && t.ttl > 0) trackTimer = setTimeout(() => showTrack(null), t.ttl);
    prog = t && typeof t.position === "number"
      ? { position: t.position, duration: t.duration || 0, playing: t.playing !== false, at: Date.now() } : null;
    for (const el of trackEls) el.classList.toggle("is-paused", !!t && t.playing === false);
    if (key !== trackKey) buildTrack(t, key);
    paintProgress();
    if (prog && prog.playing) tick = setInterval(paintProgress, 500);
  }

  function buildTrack(t, key) {
    trackKey = key;
    for (const el of trackEls) {
      el.classList.toggle("is-playing", !!t);
      el.replaceChildren();
      if (!t) { el.removeAttribute("href"); continue; }
      if (t.url && el.tagName === "A") { el.href = t.url; el.target = "_blank"; el.rel = "noopener"; }
      const art = document.createElement(t.artwork ? "img" : "span");
      art.className = "pulse-track-art";
      if (t.artwork) { art.src = t.artwork; art.alt = ""; art.loading = "lazy"; } else art.textContent = "\\u266a";
      const text = document.createElement("span");
      text.className = "pulse-track-text";
      const title = document.createElement("span");
      title.className = "pulse-track-title";
      title.textContent = t.title;
      text.append(title);
      if (t.artist) {
        const artist = document.createElement("span");
        artist.className = "pulse-track-artist";
        artist.textContent = t.artist;
        text.append(artist);
      }
      const row = document.createElement("span");
      row.className = "pulse-track-progress";
      row.hidden = true;
      const bar = document.createElement("span");
      bar.className = "pulse-track-bar";
      const fill = document.createElement("span");
      fill.className = "pulse-track-fill";
      bar.append(fill);
      const time = document.createElement("span");
      time.className = "pulse-track-time";
      row.append(bar, time);
      text.append(row);
      el.append(art, text);
      el.title = t.artist ? t.artist + " - " + t.title : t.title;
    }
  }

  const render = (bpm, online, via, viewers, track, countries) => els.forEach(el => show(el, bpm, online, via, viewers, track, countries));

  let delay = 1000, stale = 0;
  function connect() {
    const ws = new WebSocket(origin.replace(/^http/, "ws") + "/live");
    ws.onopen = () => { delay = 1000; };
    ws.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type !== "pulse") return;
      const fresh = m.online && m.bpm != null && (m.age == null || m.age < 20000);
      render(m.bpm, fresh, m.via, m.viewers, m.track ?? null, m.countries ?? null);
      if ("viewers" in m) showViewers(m.viewers);
      if ("countries" in m) showCountries(m.countries);
      if ("track" in m) showTrack(m.track);
      clearTimeout(stale);
      if (fresh) stale = setTimeout(() => render(null, false, null, m.viewers, null, m.countries ?? null), 20000);
    };
    ws.onclose = () => {
      render(null, false, null, null, null, null);
      showViewers(null);
      showCountries(null);
      showTrack(null);
      setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30000);
    };
  }
  connect();
})();
`;

const HEART_ICON = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='%23ff3b5c' d='M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z'/%3E%3C/svg%3E";

// ---------------------------------------------------------------------------------------------
// forbandelse.com - the whole site: one live heartbeat, who's watching, and what's playing.
const SITE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>forbandelse</title>
<meta name="description" content="a heartbeat, live.">
<meta name="theme-color" content="#0c0c0c">
<link rel="icon" href="${HEART_ICON}">
<style>
  :root {
    --bg: #0c0c0c; --num: #d6d6d6; --text: #a8a8a8; --dim: #6e6e6e; --faint: #2c2c2c; --card: #141414;
    --red: #ff3b5c; --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
    color-scheme: dark;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; }
  body {
    min-height: 100vh; min-height: 100dvh; display: grid; grid-template-rows: 1fr auto;
    background: var(--bg); color: var(--text); font: 13px/1.6 var(--mono);
    -webkit-font-smoothing: antialiased;
  }
  main { display: grid; place-items: center; align-content: center; gap: 22px; padding: 40px 20px; text-align: center; }

  /* the number */
  .beat { position: relative; font-size: clamp(76px, 19vw, 148px); font-weight: 300; line-height: 1; gap: .12em;
    letter-spacing: -.03em; color: var(--num); }
  .beat::before { content: ""; position: absolute; left: 50%; top: 50%; width: 1.9em; height: 1.9em; z-index: -1;
    transform: translate(-50%, -50%) scale(.9); border-radius: 50%; opacity: 0;
    background: radial-gradient(closest-side, rgba(255, 59, 92, .16), rgba(255, 59, 92, 0)); }
  .beat.is-live::before { animation: glow var(--pulse-period, 1s) ease-out infinite; }
  .beat .pulse-heart { font-size: .26em; align-self: center; margin-right: .25em; letter-spacing: 0; }
  .beat .pulse-bpm { color: var(--num); }
  .beat .pulse-unit { font-size: 13px; letter-spacing: .08em; color: var(--dim); opacity: 1; }
  .beat.is-offline { opacity: 1; }
  .beat.is-offline .pulse-heart { display: none; }
  .beat.is-offline .pulse-bpm { font-size: 13px; letter-spacing: .04em; color: var(--dim); }
  @keyframes glow { 0% { opacity: 0; transform: translate(-50%, -50%) scale(.85) }
    14% { opacity: 1; transform: translate(-50%, -50%) scale(1) } 70% { opacity: 0; transform: translate(-50%, -50%) scale(1.08) }
    100% { opacity: 0 } }

  /* live · watching */
  .meta { display: flex; align-items: center; justify-content: center; gap: 10px; min-height: 20px; margin: 0;
    color: var(--dim); font-size: 12px; letter-spacing: .04em; }
  .meta .live { display: none; align-items: center; gap: 7px; color: var(--text); }
  .meta .live::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--red);
    box-shadow: 0 0 0 0 rgba(255, 59, 92, .5); animation: ping 2s ease-out infinite; }
  body.is-live .meta .live { display: inline-flex; }
  .meta .sep { display: none; color: var(--faint); }
  body.is-live .meta [data-pulse-viewers]:not(:empty) { display: inline; }
  body.is-live .meta .live + .sep:has(+ [data-pulse-viewers]:not(:empty)) { display: inline; }
  .meta .flags { letter-spacing: 2px; }
  body:not(.is-live) .meta .flags { display: none; }
  @keyframes ping { 0% { box-shadow: 0 0 0 0 rgba(255, 59, 92, .45) } 70%, 100% { box-shadow: 0 0 0 7px rgba(255, 59, 92, 0) } }

  /* now playing */
  .track { display: none; align-items: center; gap: 12px; width: min(340px, calc(100vw - 40px)); padding: 9px 14px 9px 9px;
    background: var(--card); border: 1px solid var(--faint); border-radius: 12px; color: var(--text); text-decoration: none;
    text-align: left; transition: border-color .2s, transform .2s; }
  .track.is-playing { display: inline-flex; animation: rise .35s ease-out; }
  a.track[href]:hover, a.track[href]:focus-visible { border-color: #3d3d3d; outline: none; transform: translateY(-1px); }
  .track .pulse-track-art { flex: none; width: 40px; height: 40px; border-radius: 7px; object-fit: cover;
    display: grid; place-items: center; background: #1d1d1d; color: var(--dim); font-size: 16px; }
  .track .pulse-track-text { display: grid; flex: 1; min-width: 0; line-height: 1.45; }
  .track .pulse-track-title, .track .pulse-track-artist { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .track .pulse-track-title { color: var(--num); }
  .track .pulse-track-artist { color: var(--dim); font-size: 12px; }
  .track .pulse-track-progress { margin-top: 5px; gap: 9px; color: var(--dim); font-size: 11px; }
  .track .pulse-track-bar { height: 3px; background: #262626; }
  .track .pulse-track-fill { background: var(--num); transition: width .5s linear; }
  .track.is-paused .pulse-track-fill { background: var(--dim); }
  .track.is-paused .pulse-track-art { opacity: .55; }
  .track.is-paused .pulse-track-title { color: var(--text); }
  .track .label { flex: none; margin-left: 4px; color: var(--dim); font-size: 14px; }
  .track .label::before { content: "\\266a"; }
  @keyframes rise { from { opacity: 0; transform: translateY(4px) } to { opacity: 1; transform: none } }

  footer { padding: 22px 16px; text-align: center; color: var(--faint); font-size: 11px; letter-spacing: .04em; }
  .how { font: inherit; color: var(--dim); background: none; border: 0; padding: 4px 6px; margin-left: 6px; cursor: pointer; }
  .how:hover, .how:focus-visible { color: var(--num); outline: none; text-decoration: underline; }
  dialog { width: min(440px, calc(100vw - 32px)); max-height: calc(100vh - 48px); overflow: auto; padding: 24px 24px 18px;
    background: var(--bg); color: var(--text); border: 1px solid var(--faint); border-radius: 12px; font: 13px/1.7 var(--mono); }
  dialog::backdrop { background: rgba(0, 0, 0, .7); }
  dialog h2 { margin: 0 0 8px; font: inherit; color: var(--dim); }
  dialog h2 + p, dialog p + h2 { margin-top: 0; }
  dialog p { margin: 0 0 14px; }
  dialog a { color: var(--num); }
  dialog .close { display: block; margin: 6px 0 0 auto; padding: 4px 0 4px 8px; }
  .feed { position: absolute; left: -9999px; width: 1px; height: 1px; overflow: hidden; }
  @media (prefers-reduced-motion: reduce) { .beat::before, .meta .live::before, .track { animation: none !important; } }
</style>
</head>
<body>
<main>
  <span class="beat" id="beat" data-pulse data-offline="away"></span>
  <p class="meta" aria-live="polite"><span class="live">live</span><span class="sep">&middot;</span><span data-pulse-viewers></span><span class="flags" data-pulse-countries></span></p>
  <a class="track" data-pulse-track aria-label="now playing"></a>
</main>
<!-- live json feed: /api/v1/live.json -->
<a href="/api/v1/live.json" class="feed" tabindex="-1" aria-hidden="true" rel="nofollow">live feed</a>
<footer>forbandelse<button class="how" id="how" type="button" aria-haspopup="dialog">how?</button></footer>
<dialog id="howto" aria-labelledby="howto-title">
  <h2 id="howto-title">how it works</h2>
  <p>a fitbit air on my wrist broadcasts my heart rate over bluetooth.</p>
  <p>at my pc, a small app reads it straight from the air. when i'm away, my phone does it instead and keeps
    sending in the background.</p>
  <p>either one sends it to a tiny cloudflare worker, which pushes it to this page live, about every 2 seconds
    while someone's watching. no pulsoid, no fitbit cloud, nothing in between.</p>
  <p>"away" means neither is connected right now. the song underneath is whatever i'm playing on soundcloud,
    when i'm sharing it.</p>
  <h2>make your own</h2>
  <p>it's all open source: <a href="https://github.com/aquaticexpectancy/pulseSSS" target="_blank" rel="noopener">github.com/aquaticexpectancy/pulseSSS</a>.
    works with most bluetooth heart-rate straps and watches that can broadcast heart rate. the readme walks
    through the desktop app, your own relay and the phone app.</p>
  <button class="how close" id="howclose" type="button">close</button>
</dialog>
<script>
  const dlg = document.getElementById("howto");
  document.getElementById("how").onclick = () => dlg.showModal();
  document.getElementById("howclose").onclick = () => dlg.close();
  dlg.addEventListener("click", e => { if (e.target === dlg) dlg.close(); });
  document.getElementById("beat").addEventListener("pulse", e => document.body.classList.toggle("is-live", e.detail.online));
</script>
<script src="/embed.js" defer></script>
</body>
</html>
`;

// ---------------------------------------------------------------------------------------------
// Bare pulse for iframes. Options: ?bg=transparent|dark|light  ?color=ff3b5c  ?size=1
const WIDGET_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>pulse</title>
<style>
  :root { --bg: #0f1115; --fg: #e8eaef; --s: 1; color-scheme: dark; }
  html, body { margin: 0; height: 100%; }
  body { display: grid; place-items: center; background: var(--bg); color: var(--fg);
    font: 700 calc(64px * var(--s)) / 1 "Segoe UI", system-ui, sans-serif; }
  .pulse-unit { font-weight: 600; letter-spacing: .08em; }
</style>
</head>
<body>
<span data-pulse></span>
<script>
  const q = new URLSearchParams(location.search), r = document.documentElement.style;
  const bg = q.get("bg");
  if (bg === "transparent") r.setProperty("--bg", "transparent");
  if (bg === "light") { r.setProperty("--bg", "#ffffff"); r.setProperty("--fg", "#16181d"); r.colorScheme = "light"; }
  if (+q.get("size") > 0) r.setProperty("--s", +q.get("size"));
  if (/^[0-9a-f]{6}$/i.test(q.get("color") || "")) {
    const st = document.createElement("style");
    st.textContent = ".pulse-heart { color: #" + q.get("color") + " }";
    document.head.appendChild(st);
  }
</script>
<script src="/embed.js" defer></script>
</body>
</html>
`;
