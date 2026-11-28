/* Aniimo — Map.
   A real interactive map: actual pixel positions for Aniimo spawns, chests,
   Lumin Amber, eggs, Pathfinder Challenges, points of interest, landmarks and
   named Alpha and Omega Aniimo encounters, pinned on the game's own world map
   images. Three areas — Breezy Plains, Whisperwake Isles and Astra — each a
   full-image map you can switch between, pan and zoom. Sourced from Game8's
   Aniimo Interactive Map (see scripts/update-aniimo-map.js for how and why).
   Aniimo pins link into our database where the creature is known; the region
   browser below the map (built from the official site's own region art plus
   the Aniimo database's habitats) still covers "where does X live" for the
   rest. Region description/mechanics text is run through the shared
   cross-reference linker (assets/js/vs-xref.js), and this page accepts
   ?slug=<creature> or ?region=<name> deep-links from other Aniimo tools.
   Data: data/aniimo/map.json + data/aniimo/regions.json +
   data/aniimo/creatures.json. */

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const ELEMENT_COLOR = {
  Fire: "#f2543d", Water: "#3d9bf2", Grass: "#6bbf3f", Electric: "#e0c23a", Ice: "#38b6e0",
  Wind: "#7fd9c4", Dark: "#a866e0", Holy: "#f2e6a3", Rock: "#a9835a",
};
const MIN_ZOOM_STEP = 0.15, WHEEL_ZOOM_STEP = 0.08, MAX_SCALE = 2.5;
// Categories that would otherwise bury everything else are off by default.
const DEFAULT_OFF = new Set(["Chest", "Lumin Amber"]);
const isDesktopPointer = () => window.matchMedia("(hover: hover) and (pointer: fine)").matches;

function buildXrefEntities(creatures, regions) {
  const entities = [];
  for (const c of creatures) entities.push({ name: c.name, type: "creature", href: `aniimo.html?slug=${c.slug}` });
  for (const r of regions) entities.push({ name: r.name, type: "region", href: `map.html?region=${encodeURIComponent(r.name)}` });
  return entities;
}

let MAP = null, REGIONS = null, CREATURES = null, XREF = null;
let MARKER_BY_ID = new Map(), CATEGORY_BY_ID = new Map();
let activeAreaId = null;
let activeAniimoSlug = "", query = "", regionQuery = "";
let scale = 0.2, fitScale = 0.2;
let hiddenCategories = new Set();
let openPopupMarkerId = null;
// Click-drag panning on desktop (wheel is reserved for zoom there — see
// bindMapInteractions()); a single set of window-level listeners tracks it
// so buildMapStage() can freely recreate the wrap element on resize/area
// switch without piling up duplicate listeners.
const drag = { active: false, startX: 0, startY: 0, startLeft: 0, startTop: 0, wrap: null };
document.addEventListener("mousemove", (e) => {
  if (!drag.active) return;
  drag.wrap.scrollLeft = drag.startLeft - (e.clientX - drag.startX);
  drag.wrap.scrollTop = drag.startTop - (e.clientY - drag.startY);
});
document.addEventListener("mouseup", () => {
  if (!drag.active) return;
  drag.active = false;
  drag.wrap.classList.remove("am-dragging");
});

const els = {
  areaTabs: document.getElementById("am-area-tabs"),
  toolbar: document.getElementById("am-toolbar"),
  legend: document.getElementById("am-legend"),
  mapContainer: document.getElementById("am-map-container"),
  attribution: document.getElementById("am-attribution"),
  controls: document.getElementById("am-controls"),
  grid: document.getElementById("am-grid"),
  detail: document.getElementById("am-detail"),
};
const opt = (v, label, sel) => `<option value="${esc(v)}" ${v === sel ? "selected" : ""}>${esc(label)}</option>`;
const curArea = () => MAP.areas.find((a) => a.id === activeAreaId) || MAP.areas[0];

// ---- area switcher ----------------------------------------------------------
function buildAreaTabs() {
  els.areaTabs.innerHTML = MAP.areas.map((a) =>
    `<button type="button" class="am-area-tab${a.id === activeAreaId ? " active" : ""}" data-area="${esc(a.id)}">${esc(a.name)} <span class="am-area-count">${a.markers.length}</span></button>`
  ).join("");
  els.areaTabs.querySelectorAll("[data-area]").forEach((b) => b.addEventListener("click", () => setArea(b.dataset.area)));
}

function setArea(id) {
  if (id === activeAreaId) return;
  activeAreaId = id;
  closePopup();
  buildAreaTabs();
  buildLegend();
  buildMapStage();
}

// ---- toolbar + legend -------------------------------------------------------
function buildToolbar() {
  const aniimoOpts = [...CREATURES].sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => opt(c.slug, c.name, activeAniimoSlug)).join("");
  els.toolbar.innerHTML = `
    <input type="search" id="am-search" class="search-input" placeholder="Search the map…" autocomplete="off" value="${esc(query)}">
    <select id="am-jump" class="sort-select"><option value="">Jump to an Aniimo…</option>${aniimoOpts}</select>
    <button type="button" class="am-zoom-btn" id="am-zoom-out" title="Zoom out" aria-label="Zoom out">−</button>
    <button type="button" class="am-zoom-btn" id="am-zoom-reset" title="Reset zoom" aria-label="Reset zoom">⤢</button>
    <button type="button" class="am-zoom-btn" id="am-zoom-in" title="Zoom in" aria-label="Zoom in">+</button>`;
  document.getElementById("am-search").addEventListener("input", (e) => { query = e.target.value.trim().toLowerCase(); updatePinVisibility(); });
  document.getElementById("am-jump").addEventListener("change", (e) => jumpToAniimo(e.target.value));
  document.getElementById("am-zoom-out").addEventListener("click", () => setScale(scale - MIN_ZOOM_STEP));
  document.getElementById("am-zoom-in").addEventListener("click", () => setScale(scale + MIN_ZOOM_STEP));
  document.getElementById("am-zoom-reset").addEventListener("click", () => setScale(fitScale));
}

function buildLegend() {
  const markers = curArea().markers;
  els.legend.innerHTML = MAP.categories.map((c) => {
    const count = markers.filter((m) => m.categoryId === c.id).length;
    if (!count) return ""; // this category isn't present in the active area
    const off = hiddenCategories.has(c.id);
    return `<span class="am-legend-item${off ? " am-off" : ""}" data-cat="${esc(c.id)}" role="button" tabindex="0" title="${esc(c.group)}">
      ${c.icon ? `<img src="${esc(c.icon)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}${esc(c.name)} (${count})</span>`;
  }).join("");
  els.legend.querySelectorAll("[data-cat]").forEach((el) => {
    const toggle = () => {
      const id = el.dataset.cat;
      if (hiddenCategories.has(id)) hiddenCategories.delete(id); else hiddenCategories.add(id);
      el.classList.toggle("am-off");
      updatePinVisibility();
    };
    el.addEventListener("click", toggle);
    el.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
  });
}

// ---- the map itself ---------------------------------------------------------
function buildMapStage() {
  const area = curArea();
  els.mapContainer.innerHTML = `
    <div class="am-map-wrap" id="am-map-wrap">
      <div class="am-map-stage" id="am-map-stage">
        <img src="${esc(area.mapImage)}" alt="Aniimo map — ${esc(area.name)}" referrerpolicy="no-referrer">
      </div>
    </div>`;
  const wrap = document.getElementById("am-map-wrap");
  const wrapWidth = wrap.clientWidth || 900;
  // Desktop gets a fixed-height viewport (see the CSS) with no scrollbar —
  // panning is by click-drag and zooming by wheel — so it can fit the whole
  // map on both axes with nothing cut off. Touch devices keep the plain
  // scrollable box, fit to width only, since they still pan by finger-swipe.
  fitScale = isDesktopPointer()
    ? Math.min(wrapWidth / area.mapWidth, (wrap.clientHeight || 600) / area.mapHeight)
    : Math.min(1, wrapWidth / area.mapWidth);
  scale = fitScale;
  applyScale();
  renderPins();
  bindMapInteractions(wrap);
}

function applyScale() {
  const area = curArea();
  const stage = document.getElementById("am-map-stage");
  if (!stage) return;
  stage.style.width = `${area.mapWidth * scale}px`;
  stage.style.height = `${area.mapHeight * scale}px`;
}

// Zoom while keeping the map point under (px, py) — viewport-relative
// coordinates within `wrap` — fixed on screen, so zooming toward the cursor
// (wheel) or the viewport center (the +/- buttons) both feel anchored.
function zoomAtPoint(next, px, py) {
  const wrap = document.getElementById("am-map-wrap");
  const stage = document.getElementById("am-map-stage");
  if (!wrap || !stage) return;
  // The stage is centered with margin:auto when it's narrower than the wrap,
  // so its offset within the wrap shifts as we zoom across that threshold —
  // fold offsetLeft/Top into the world-point math so zoom stays anchored.
  const worldX = (wrap.scrollLeft + px - stage.offsetLeft) / scale;
  const worldY = (wrap.scrollTop + py - stage.offsetTop) / scale;
  scale = Math.max(fitScale, Math.min(MAX_SCALE, next));
  applyScale();
  wrap.scrollLeft = worldX * scale + stage.offsetLeft - px;
  wrap.scrollTop = worldY * scale + stage.offsetTop - py;
}

function setScale(next) {
  const wrap = document.getElementById("am-map-wrap");
  if (!wrap) return;
  zoomAtPoint(next, wrap.clientWidth / 2, wrap.clientHeight / 2);
}

// Desktop-only: mouse wheel zooms (toward the cursor) instead of scrolling,
// and dragging the map (anywhere but a pin) pans it — see the shared `drag`
// state above, which persists across buildMapStage() rebuilding this wrap.
function bindMapInteractions(wrap) {
  wrap.addEventListener("wheel", (e) => {
    if (!isDesktopPointer()) return;
    e.preventDefault();
    const rect = wrap.getBoundingClientRect();
    zoomAtPoint(scale + (e.deltaY < 0 ? 1 : -1) * WHEEL_ZOOM_STEP, e.clientX - rect.left, e.clientY - rect.top);
  }, { passive: false });
  wrap.addEventListener("mousedown", (e) => {
    if (!isDesktopPointer() || e.target.closest(".am-pin")) return;
    drag.active = true;
    drag.wrap = wrap;
    drag.startX = e.clientX;
    drag.startY = e.clientY;
    drag.startLeft = wrap.scrollLeft;
    drag.startTop = wrap.scrollTop;
    wrap.classList.add("am-dragging");
  });
}

function pinMatchesQuery(m) {
  return !query || m.name.toLowerCase().includes(query) || (m.region || "").toLowerCase().includes(query);
}

// Toggling a legend category or typing a search term only flips the
// .am-hidden class on the pins that already exist (renderPins() is a full
// teardown + rebuild of every pin, fine once per area load but far too heavy
// to run on every keystroke).
function updatePinVisibility() {
  const stage = document.getElementById("am-map-stage");
  if (!stage) return;
  stage.querySelectorAll(".am-pin").forEach((pin) => {
    const m = MARKER_BY_ID.get(pin.dataset.markerId);
    pin.classList.toggle("am-hidden", hiddenCategories.has(m.categoryId) || !pinMatchesQuery(m));
  });
}

function renderPins() {
  const stage = document.getElementById("am-map-stage");
  if (!stage) return;
  stage.querySelectorAll(".am-pin").forEach((p) => p.remove());
  const frag = document.createDocumentFragment();
  for (const m of curArea().markers) {
    const cat = CATEGORY_BY_ID.get(m.categoryId);
    const icon = m.img || (cat && cat.icon);
    const pin = document.createElement("button");
    pin.type = "button";
    pin.className = "am-pin" + (m.creatureSlug ? " am-pin-creature" : "");
    if (hiddenCategories.has(m.categoryId) || !pinMatchesQuery(m)) pin.classList.add("am-hidden");
    pin.style.left = `${m.x * 100}%`;
    pin.style.top = `${m.y * 100}%`;
    pin.title = m.name;
    pin.dataset.markerId = m.id;
    pin.innerHTML = icon ? `<img src="${esc(icon)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : "";
    pin.addEventListener("click", (e) => { e.stopPropagation(); openPopup(m, pin); });
    frag.appendChild(pin);
  }
  stage.appendChild(frag);
}

function openPopup(marker, pinEl) {
  closePopup();
  openPopupMarkerId = marker.id;
  const cat = CATEGORY_BY_ID.get(marker.categoryId);
  const icon = marker.img || (cat && cat.icon);
  const rect = pinEl.getBoundingClientRect();
  const popup = document.createElement("div");
  popup.className = "am-popup";
  popup.id = "am-popup";
  const sub = [cat && cat.name, marker.region].filter(Boolean).join(" · ");
  popup.innerHTML = `
    <button type="button" class="am-popup-close" aria-label="Close">✕</button>
    <div class="am-popup-title">${icon ? `<img src="${esc(icon)}" alt="" referrerpolicy="no-referrer">` : ""}${esc(marker.name)}</div>
    ${sub ? `<div class="am-popup-group">${esc(sub)}</div>` : ""}
    ${marker.desc ? `<p class="am-popup-desc">${esc(marker.desc)}</p>` : ""}
    <div class="am-popup-links">
      ${marker.creatureSlug ? `<a class="am-popup-link" href="aniimo.html?slug=${encodeURIComponent(marker.creatureSlug)}">View in database →</a>` : ""}
      ${marker.source ? `<a class="am-popup-link am-popup-ext" href="${esc(marker.source)}" target="_blank" rel="noopener">Game8 ↗</a>` : ""}
    </div>`;
  document.body.appendChild(popup);
  const pw = popup.offsetWidth, ph = popup.offsetHeight;
  let top = rect.top - ph - 10;
  if (top < 8) top = rect.bottom + 10;
  let left = Math.min(Math.max(8, rect.left - pw / 2), window.innerWidth - pw - 8);
  popup.style.top = `${top}px`;
  popup.style.left = `${left}px`;
  popup.querySelector(".am-popup-close").addEventListener("click", closePopup);
}
function closePopup() {
  const p = document.getElementById("am-popup");
  if (p) p.remove();
  openPopupMarkerId = null;
}
document.addEventListener("click", (e) => { if (openPopupMarkerId && !e.target.closest("#am-popup")) closePopup(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePopup(); });
window.addEventListener("resize", () => { if (document.getElementById("am-map-stage")) buildMapStage(); });

// Find a creature's pin across every area (first match), or null.
function findAniimoMarker(slug) {
  for (const a of MAP.areas) {
    const m = a.markers.find((k) => k.creatureSlug === slug);
    if (m) return { area: a, marker: m };
  }
  return null;
}

function jumpToAniimo(slug) {
  activeAniimoSlug = slug;
  if (!slug) { renderGrid(); return; }
  const hit = findAniimoMarker(slug);
  if (hit) {
    if (hit.area.id !== activeAreaId) setArea(hit.area.id); // rebuilds legend + stage
    els.mapContainer.scrollIntoView({ behavior: "smooth", block: "start" });
    hiddenCategories.clear();
    buildLegend();
    query = "";
    const search = document.getElementById("am-search");
    if (search) search.value = "";
    updatePinVisibility();
    requestAnimationFrame(() => {
      const wrap = document.getElementById("am-map-wrap");
      const stage = document.getElementById("am-map-stage");
      if (!wrap || !stage) return;
      wrap.scrollLeft = hit.marker.x * stage.clientWidth + stage.offsetLeft - wrap.clientWidth / 2;
      wrap.scrollTop = hit.marker.y * stage.clientHeight + stage.offsetTop - wrap.clientHeight / 2;
      const pin = stage.querySelector(`[data-marker-id="${CSS.escape(hit.marker.id)}"]`);
      if (pin) { pin.classList.add("am-target"); openPopup(hit.marker, pin); setTimeout(() => pin.classList.remove("am-target"), 4200); }
    });
  } else {
    closePopup();
    const first = REGIONS.regions.find((r) => r.creatures.some((c) => c.slug === slug));
    if (first) openRegion(first.name); else els.grid.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  renderGrid();
}

// ---- regions section (habitats, not pinned individually in-game) -----------
function buildControls() {
  els.controls.innerHTML = `<input type="search" id="f-search" class="search-input" placeholder="Search regions…" autocomplete="off" value="${esc(regionQuery)}">`;
  document.getElementById("f-search").addEventListener("input", (e) => { regionQuery = e.target.value.trim().toLowerCase(); renderGrid(); });
}

function regionHasAniimo(region) {
  return activeAniimoSlug && region.creatures.some((c) => c.slug === activeAniimoSlug);
}

function tile(region) {
  const highlight = regionHasAniimo(region);
  const style = highlight ? "outline:2px solid var(--accent);outline-offset:-1px" : "";
  return `<a class="game-card${highlight ? " am-highlight" : ""}" href="#" data-region="${esc(region.name)}" style="${style}">
    <span class="game-banner">${region.image
      ? `<img src="${esc(region.image)}" alt="" loading="lazy" onerror="this.parentElement.classList.add('no-img')">`
      : `<span style="display:flex;align-items:center;justify-content:center;height:100%;background:linear-gradient(135deg, var(--accent2, #4fbf8f)33, transparent);font-family:var(--mono);color:var(--muted)">no art yet</span>`}</span>
    <span class="game-card-body">
      <h3>${esc(region.name)}</h3>
      <p>${region.creatures.length} Aniimo${region.mechanics.length ? ` · ${region.mechanics.length} known mechanic${region.mechanics.length === 1 ? "" : "s"}` : ""}</p>
    </span>
  </a>`;
}

function renderGrid() {
  let list = REGIONS.regions;
  if (regionQuery) list = list.filter((r) => r.name.toLowerCase().includes(regionQuery));
  els.grid.innerHTML = list.length ? `<div class="tool-grid">${list.map(tile).join("")}</div>` : `<p class="no-results">No regions match.</p>`;
  els.grid.querySelectorAll("[data-region]").forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); openRegion(a.dataset.region); }));
}

function creatureChip(c) {
  const color = ELEMENT_COLOR[c.elements[0]] || null;
  return `<a class="vs-xref" style="display:inline-flex;align-items:center;gap:6px;text-decoration:none;margin:0 10px 8px 0" href="aniimo.html?slug=${encodeURIComponent(c.slug)}">
    <span class="ms-item-img" style="width:28px;height:28px;${color ? `border-color:${color}` : ""}"><img src="${esc(c.icon)}" alt="" loading="lazy" referrerpolicy="no-referrer"></span>
    ${esc(c.name)}
  </a>`;
}

function openRegion(name) {
  const region = REGIONS.regions.find((r) => r.name === name);
  if (!region) return;
  els.detail.innerHTML = `
    <section class="panel">
      ${region.image ? `<div style="position:relative;margin-bottom:12px"><img src="${esc(region.image)}" alt="" referrerpolicy="no-referrer" style="width:100%;max-height:280px;object-fit:cover;border-radius:var(--radius);border:1px solid var(--border);display:block">${region.imageSource === "game8" ? `<span style="position:absolute;top:8px;right:8px;font:600 9px/1 var(--mono);letter-spacing:.05em;text-transform:uppercase;color:rgba(255,255,255,.72);background:rgba(6,6,9,.5);padding:3px 6px;border-radius:5px">Game8</span>` : ""}</div>` : ""}
      <h1 style="margin:0 0 6px">${esc(region.name)}</h1>
      ${region.description ? `<p class="tool-note">${VSXref.linkify(region.description, XREF, region.name)}</p>` : `<p class="tool-note">No official description published yet for this region.</p>`}
      ${region.mechanics.length ? `<p class="pw-build-note"><b>Known mechanics</b>:</p><ul class="vs-sub-list">${region.mechanics.map((m) => `<li><b>${esc(m.name)}:</b> ${VSXref.linkify(m.description, XREF, region.name)}</li>`).join("")}</ul>` : ""}
      <p class="pw-build-note" style="margin-top:10px"><b>Aniimo found here</b> (${region.creatures.length}):</p>
      <p>${region.creatures.length ? region.creatures.map(creatureChip).join("") : `<span class="tool-note">None listed yet.</span>`}</p>
    </section>`;
  els.detail.scrollIntoView({ behavior: "smooth", block: "start" });
}

(async function init() {
  try {
    [MAP, REGIONS, CREATURES] = await Promise.all([
      fetch(`../../data/aniimo/map.json?cb=${Date.now()}`).then((r) => r.json()),
      fetch(`../../data/aniimo/regions.json?cb=${Date.now()}`).then((r) => r.json()),
      fetch(`../../data/aniimo/creatures.json?cb=${Date.now()}`).then((r) => r.json()).then((d) => d.creatures),
    ]);
    activeAreaId = MAP.areas[0].id;
    MARKER_BY_ID = new Map(MAP.areas.flatMap((a) => a.markers).map((m) => [m.id, m]));
    CATEGORY_BY_ID = new Map(MAP.categories.map((c) => [c.id, c]));
    // Chest and Lumin Amber alone account for the large majority of markers —
    // enough to bury everything else at a glance, so start with those off.
    // One legend click brings them back.
    for (const c of MAP.categories) if (DEFAULT_OFF.has(c.name)) hiddenCategories.add(c.id);
    XREF = VSXref.buildXrefIndex(buildXrefEntities(CREATURES, REGIONS.regions));
    VSXref.initXrefPopup(XREF);
    const upd = MAP.updated ? new Date(MAP.updated).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "";
    document.getElementById("am-updated").textContent = `${MAP.count} map markers across ${MAP.areas.length} areas · updated ${upd}`;
    els.attribution.innerHTML = `${esc(MAP.attribution || "")} <a href="${esc(MAP.source)}" target="_blank" rel="noopener">View on Game8 →</a>`;

    buildAreaTabs();
    buildToolbar();
    buildLegend();
    buildMapStage();

    buildControls();
    renderGrid();

    // Deep-link from another tool: ?slug=<creature> jumps to its map pin
    // (or region, if it isn't pinned individually), ?region=<name> opens
    // that region's detail panel directly.
    const params = new URLSearchParams(location.search);
    const wantSlug = params.get("slug");
    const wantRegion = params.get("region");
    if (wantSlug) jumpToAniimo(wantSlug);
    else if (wantRegion) openRegion(wantRegion);
  } catch (e) {
    els.mapContainer.innerHTML = `<p class="tool-note">Couldn't load Aniimo map data.</p>`;
    els.grid.innerHTML = `<p class="tool-note">Couldn't load Aniimo region data.</p>`;
  }
})();
