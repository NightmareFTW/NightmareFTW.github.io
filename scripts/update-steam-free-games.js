/* Steam free-game promo alerts (run locally and by
   .github/workflows/update-steam-free-games.yml).

   Sources — all pointing at the same thing (a normally-paid Steam game that's
   temporarily free to keep on Steam's own store), collected the same way:
   scan each for store.steampowered.com/app/<id> links, then let Steam's own
   appdetails API be the real filter.
     1. The "Free Games Info!!!" Steam group announcements RSS
        (steamcommunity.com/groups/freegamesinfoo) — a group dedicated to
        posting these promos; its "[ENDED]"/"[EXPIRED]" reposts also retract
        entries (see below).
     2. The "Free Game Findings" Steam group RSS
        (steamcommunity.com/groups/freegamefindings) — the Steam-side mirror
        of r/FreeGameFindings; its game-giveaway posts add coverage the first
        group misses (non-game posts simply carry no app link and drop out).
     3. Steam's own store search for current free specials
        (store search, specials=1 & maxprice=free) — first-party and
        authoritative: a game only appears here if it is on sale AND priced
        free, i.e. an actual discounted-to-free promo. Always-free F2P titles
        are not "specials", so this source can't introduce F2P false
        positives. Catches store-wide promos no community post mentioned.
   New sources just get added to SOURCES below; everything downstream (the
   appdetails validation, the free-price check, the merge/prune) is shared.

   The community feeds are freeform human-written posts, not a structured API,
   so we don't trust their formatting too closely: we regex-scan each item for
   any store.steampowered.com/app/<id> link, then verify every candidate
   against Steam's own public appdetails API. That's the real filter — it also
   self-corrects false positives from the regex scan (an unrelated or garbage
   appid just fails validation and gets dropped).

   Filter: trust the sources' curation (they exist specifically to track
   "normally-paid game, temporarily free" promos) rather than Steam's live
   is_free flag — during an official "free to keep" giveaway (like Deponia,
   Aug 2026) Valve flips the app's own is_free to true for the claim window,
   which is indistinguishable from a permanently-free F2P title in the API
   response. Relying on it would silently drop exactly the promos we want.
   "[ENDED]"/"[EXPIRED]" post titles are what retract an entry instead (see
   below) — that's a much more reliable per-item signal than a price flag.

   A feed window only holds the most recent handful of posts, so results are
   merged with the previous data/steam-free-games.json and pruned by age
   (KEEP_DAYS) rather than recomputed from scratch each run — otherwise an
   item would vanish the moment it scrolls out of the feed, not when the
   promo actually ends.

   Writes data/steam-free-games.json, read same-origin by the site.
   Node 18+ (global fetch), no dependencies. */

const fs = require("fs");
const path = require("path");

const OUT_DIR = path.join(__dirname, "..", "data");
const OUT_FILE = path.join(OUT_DIR, "steam-free-games.json");
// Community RSS groups scanned for store.steampowered.com/app links. Order
// matters: earlier groups win on conflicts (their deadline hint and their
// "[ENDED]" retraction are applied first), so keep the most reliable,
// promo-focused group first. Steam's own free-specials search runs after
// these (see gatherPosts) purely to add coverage.
const GROUPS = [
  { id: "freegamesinfoo", name: "Free Games Info!!!" },
  { id: "freegamefindings", name: "Free Game Findings" },
];
const STEAM_SEARCH_URL = "https://store.steampowered.com/search/results/?query&specials=1&maxprice=free&infinite=1&json=1&cc=us&l=en";
const APPDETAILS_DELAY_MS = 350;   // be polite to Steam's store API
const KEEP_DAYS = 14;              // most free-game promos run days, not weeks
const MAX_ITEMS = 30;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 NightmareFTW-bot";

async function fetchT(url, opts = {}, ms = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctrl.signal, headers: { "User-Agent": UA, ...(opts.headers || {}) } }); }
  finally { clearTimeout(t); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- text helpers (same lenient approach as update-news.js) -----------------
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
const decodeEntities = (s = "") => s
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCp(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, n) => safeCp(parseInt(n, 10)))
  .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_, e) => NAMED[e] || "");
const safeCp = (n) => { try { return String.fromCodePoint(n); } catch { return ""; } };
const decode = (s = "") => decodeEntities(s).replace(/\s+/g, " ").trim();
// Decode entities BEFORE stripping tags — otherwise an entity-encoded tag
// (e.g. "&lt;script&gt;") has no raw "<"/">" to be caught by the stripper and
// only turns into a real tag once decoded, right after the filter ran.
const stripTags = (s = "") => decodeEntities(s).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const tag = (block, name) => {
  const m = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  return m ? decode(m[1].replace(/<!\[CDATA\[|\]\]>/g, "")) : "";
};

// Best-effort "claim it before this date" extraction from the post's own
// freeform text (e.g. "Free to keep when you get it before 20 Aug"). Kept as
// the raw matched phrase rather than a parsed Date — the source has no fixed
// format/locale/year, and a wrong guess is worse than showing nothing.
function deadlineHint(text) {
  const m = String(text || "").match(/\b(?:before|until|by)\s+((?:\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3,9}|[A-Za-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?)(?:,?\s*\d{4})?)/i);
  return m ? m[1].trim() : "";
}

// ---- feeds -> candidate appids ------------------------------------------------
// One Steam group's announcements RSS -> posts. Same freeform scan for every
// group: any store.steampowered.com/app link in the item is a candidate.
async function fetchGroupPosts(group) {
  const url = `https://steamcommunity.com/groups/${group.id}/rss/`;
  let xml = "";
  try { xml = await (await fetchT(url)).text(); } catch { return []; }
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)];
  const posts = [];
  for (const m of items) {
    const block = m[1];
    const title = tag(block, "title");
    const link = tag(block, "link");
    const pubDate = tag(block, "pubDate");
    const description = tag(block, "description");
    const date = new Date(pubDate || Date.now()).toISOString();
    // Any Steam store app link mentioned anywhere in the post (title, link or
    // description) is a candidate — the appdetails check below is what
    // actually validates it, so we can afford to be permissive here.
    const appids = [...new Set([...block.matchAll(/store\.steampowered\.com\/app\/(\d+)/gi)].map((x) => Number(x[1])))].slice(0, 5);
    if (!appids.length) continue;
    posts.push({ title: stripTags(title), sourceUrl: link, sourceName: group.name, postedAt: date, appids, deadline: deadlineHint(description) || deadlineHint(title) });
  }
  return posts;
}

// Steam's own store search for current free specials (specials=1 &
// maxprice=free). First-party and authoritative — a title only shows up here
// while it's a live discounted-to-free promo — so each hit becomes a
// one-appid candidate "post". No deadline is available from the search; the
// appdetails check and the isCurrentlyFree re-check manage its lifetime.
async function fetchSteamFreeSpecials() {
  let json;
  try { json = await (await fetchT(STEAM_SEARCH_URL)).json(); } catch { return []; }
  const html = (json && json.results_html) || "";
  const now = new Date().toISOString();
  const posts = [];
  const seen = new Set();
  // Each result row carries data-ds-appid (a single id, or comma-joined for a
  // bundle — take the first) followed by its <span class="title">.
  for (const m of html.matchAll(/data-ds-appid="([\d,]+)"[\s\S]*?<span class="title">([^<]*)<\/span>/gi)) {
    const appid = Number(m[1].split(",")[0]);
    if (!appid || seen.has(appid)) continue;
    seen.add(appid);
    posts.push({ title: decode(m[2]), sourceUrl: `https://store.steampowered.com/app/${appid}/`, sourceName: "Steam store (free specials)", postedAt: now, appids: [appid], deadline: "" });
  }
  return posts;
}

// All sources, in priority order: the community groups first (their deadline
// hints and "[ENDED]" retractions win on overlap), then Steam's own
// free-specials search to add anything the groups didn't mention.
async function gatherPosts() {
  const posts = [];
  for (const group of GROUPS) posts.push(...await fetchGroupPosts(group));
  posts.push(...await fetchSteamFreeSpecials());
  return posts;
}

// ---- appdetails validation ----------------------------------------------------
async function appDetails(appid) {
  try {
    const url = `https://store.steampowered.com/api/appdetails?appids=${appid}&cc=us&l=en`;
    const j = await (await fetchT(url)).json();
    const entry = j && j[appid];
    if (!entry || !entry.success || !entry.data) return null;
    return entry.data;
  } catch { return null; }
}

// A "free to keep" grant doesn't always zero out price_overview.final the way
// a normal sale does — a Steam quirk seen live on real promos (e.g. Microsoft
// Flight Simulator's "Themes Reimagined": final stayed at the full 999 cents
// while discount_percent read 100 and final_formatted read "Free"). Checking
// final alone would misclassify that as ended, so treat any of these three as
// "still free": zero final, a 100% discount, or an explicit "Free" label. No
// price_overview at all means a genuine always-free F2P title, which never
// "ends" via this check (KEEP_DAYS/an [ENDED] repost handle that instead).
function isCurrentlyFree(data) {
  const price = data.price_overview;
  if (!price) return true;
  return price.final === 0 || price.discount_percent === 100 || price.final_formatted === "Free";
}

async function run() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  let previous = { updated: null, items: [] };
  try { previous = JSON.parse(fs.readFileSync(OUT_FILE, "utf8")); } catch { /* first run */ }
  const byAppid = new Map((previous.items || []).map((it) => [it.appid, it]));

  // A source re-posts (or edits) an entry with an "[ENDED]"/"[EXPIRED]" title
  // once a promo is over — that's a much more reliable signal than any time
  // window, so it both blocks adding an already-ended promo and retracts one
  // we'd previously listed as active. Posts are gathered newest-first and in
  // source priority order, so the first time we see a given appid in this run
  // is the one that wins (keeping its deadline hint and source).
  const posts = await gatherPosts();
  const seenAppids = new Set();
  for (const post of posts) {
    const ended = /\[(ended|expired)\]/i.test(post.title);
    for (const appid of post.appids) {
      if (seenAppids.has(appid)) continue;   // a newer/higher-priority post already settled this appid
      seenAppids.add(appid);
      if (ended) { byAppid.delete(appid); continue; }
      await sleep(APPDETAILS_DELAY_MS);
      const data = await appDetails(appid);
      if (!data) continue;   // not a real Steam app — bad/garbage appid
      // A source doesn't reliably repost an "[ENDED]" retraction, and a feed
      // window can hold a post for well over a week — re-validate the promo is
      // still actually free every time we see it, not just once.
      if (!isCurrentlyFree(data)) { byAppid.delete(appid); continue; }
      const price = data.price_overview;
      const prev = byAppid.get(appid);
      byAppid.set(appid, {
        appid,
        name: data.name || post.title,
        image: data.header_image || "",
        url: `https://store.steampowered.com/app/${appid}/`,
        normalPrice: price ? price.initial_formatted || price.final_formatted || "" : "",
        deadline: post.deadline || (prev && prev.deadline) || "",
        // Keep the first time we ever saw this promo, so the bell ordering and
        // KEEP_DAYS clock don't reset each run (the Steam search has no post
        // date of its own — it would otherwise stamp "now" every time).
        postedAt: (prev && prev.postedAt) || post.postedAt,
        sourceTitle: post.title,
        sourceUrl: post.sourceUrl,
        sourceName: post.sourceName || "",
      });
    }
  }

  // The RSS window only holds a handful of posts, so a promo can outlive the
  // "[ENDED]" repost we'd otherwise rely on to retract it (it can scroll out
  // before we ever see it). Re-check every carried-over item this run didn't
  // already touch — isCurrentlyFree going false is unambiguous proof the
  // promo ended (unlike is_free, this can't be confused with the app having
  // been free all along, since a real F2P title has no price_overview at all).
  for (const [appid, it] of [...byAppid]) {
    if (seenAppids.has(appid)) continue;
    await sleep(APPDETAILS_DELAY_MS);
    const data = await appDetails(appid);
    if (!data) continue;   // couldn't verify (network/region) — leave it, KEEP_DAYS is the fallback
    if (!isCurrentlyFree(data)) { byAppid.delete(appid); continue; }
    const price = data.price_overview;
    if (price) byAppid.set(appid, { ...it, name: data.name || it.name, image: data.header_image || it.image, normalPrice: price.initial_formatted || price.final_formatted || it.normalPrice });
  }

  const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  const items = [...byAppid.values()]
    .filter((it) => new Date(it.postedAt).getTime() >= cutoff)
    .sort((a, b) => new Date(b.postedAt) - new Date(a.postedAt))
    .slice(0, MAX_ITEMS);

  const out = {
    updated: new Date().toISOString(),
    sources: [
      ...GROUPS.map((g) => ({ name: g.name, url: `https://steamcommunity.com/groups/${g.id}` })),
      { name: "Steam store (free specials)", url: "https://store.steampowered.com/search/?specials=1&maxprice=free" },
    ],
    // Back-compat: the first community group remains the primary `source`.
    source: `https://steamcommunity.com/groups/${GROUPS[0].id}`,
    items,
  };
  fs.writeFileSync(OUT_FILE, JSON.stringify(out));
  console.log(`steam-free-games: ${items.length} active (from ${posts.length} posts across ${GROUPS.length + 1} sources, ${seenAppids.size} candidate appids checked)`);
}

run().catch((e) => require("./lib/keep")(OUT_FILE, e));
