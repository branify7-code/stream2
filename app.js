"use strict";
/* =====================================================================
   StreamPlay SPA — hash router, Archive.org movies & series,
   iptv-org / Free-TV live channels, HLS player, PWA install.
   ===================================================================== */

/* ---------------- tiny helpers ---------------- */
const $app = document.getElementById("app");
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const posterURL = (id) => `https://archive.org/services/img/${encodeURIComponent(id)}`;
const stripTags = (s) => String(s == null ? "" : s).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

let routeSeq = 0;          // bumped on every route change; stale async fills bail out
let timers = [];           // intervals cleared on route change
let currentHls = null;     // hls.js instance destroyed on route change
const sessionCache = {};   // simple memo per page session

async function tryFetch(url, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms || 18000);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r;
  } finally { clearTimeout(t); }
}

function html(href, cls, inner) {
  return `<a class="${cls}" href="${href}">${inner}</a>`;
}

function setMsg(node, msg, retryFn) {
  node.innerHTML = `<div class="state-msg">${esc(msg)}${
    retryFn ? '<br><button class="btn btn-ghost">Retry</button>' : ""
  }</div>`;
  if (retryFn) node.querySelector("button").addEventListener("click", retryFn);
}

/* ---------------- Archive.org data layer ---------------- */
const ARCHIVE = {
  async search(q, opts) {
    opts = opts || {};
    const rows = opts.rows || 24, page = opts.page || 1, sort = opts.sort || "-downloads";
    const url = "https://archive.org/advancedsearch.php?q=" + encodeURIComponent(q) +
      "&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=year&fl%5B%5D=downloads" +
      "&sort%5B%5D=" + encodeURIComponent(sort) +
      "&rows=" + rows + "&page=" + page + "&output=json";
    const d = await (await tryFetch(url, 20000)).json();
    const docs = (d && d.response && d.response.docs) || [];
    return {
      total: (d && d.response && d.response.numFound) != null ? d.response.numFound : docs.length,
      items: docs.map((x) => ({
        id: x.identifier,
        title: (typeof x.title === "string" ? x.title : (x.title && x.title[0]) || "") || x.identifier,
        year: x.year || "",
        dl: x.downloads || 0,
      })),
    };
  },
  async scrape(q, count) {
    const url = "https://archive.org/services/search/v1/scrape?q=" + encodeURIComponent(q) +
      "&fields=identifier,title,year,downloads&count=" + (count || 100);
    const d = await (await tryFetch(url, 20000)).json();
    const items = (d && d.items) || (d && d.response && d.response.items) || [];
    return {
      total: (d && d.total) != null ? d.total : items.length,
      items: items.map((x) => ({
        id: x.identifier,
        title: (typeof x.title === "string" ? x.title : (x.title && x.title[0]) || "") || x.identifier,
        year: x.year || "",
        dl: x.downloads || 0,
      })),
    };
  },
  async safeSearch(q, opts) {
    try { return await this.search(q, opts); }
    catch (e) {
      try {
        const page = (opts && opts.page) || 1, rows = (opts && opts.rows) || 24;
        const all = await this.scrape(q, Math.min(rows * page, 300));
        return { total: all.total, items: all.items.slice((page - 1) * rows, page * rows) };
      } catch (e2) { throw e; }
    }
  },
  async meta(id) {
    const d = await (await tryFetch("https://archive.org/metadata/" + encodeURIComponent(id), 20000)).json();
    const m = (d && d.metadata) || {};
    const cols = Array.isArray(m.collection) ? m.collection : (m.collection ? [m.collection] : []);
    return {
      id,
      title: m.title || id,
      year: m.year || "",
      desc: stripTags(m.description),
      collection: cols.find((c) => !/^(movies|archiveorg|movingimage|additional_collections)$/i.test(c)) || "",
    };
  },
};

/* ---------------- Live TV data layer ---------------- */
function parseM3U(text) {
  const out = []; let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#EXTINF:")) {
      const ci = line.indexOf(",", 8);
      const attrPart = ci >= 0 ? line.slice(8, ci) : line.slice(8);
      const attrs = {};
      attrPart.replace(/([a-zA-Z0-9_-]+)="([^"]*)"/g, (m, k, v) => { attrs[k] = v; return m; });
      let name = ci >= 0 ? line.slice(ci + 1) : (attrs["tvg-name"] || "");
      name = name.replace(/\s*\(\d+p\)\s*/i, " ").replace(/\s*\[(Geo-blocked|Not 24\/7)\]\s*/gi, " ").trim();
      /* strip trailing catalog marker glyphs like Ⓢ Ⓣ Ⓨ (subscription / twitch / youtube flags) */
      name = name.replace(/\s+[\u24B6-\u24E9]+\s*$/, "").trim();
      cur = { name: name || "Channel", logo: attrs["tvg-logo"] || "", group: attrs["group-title"] || "" };
    } else if (line && !line.startsWith("#")) {
      if (cur) { cur.url = line; out.push(cur); cur = null; }
    }
  }
  return out;
}

const TV = {
  cats: ["entertainment", "movies", "news", "sports", "music", "kids", "documentary"],
  async cat(cat) {
    const key = "cat:" + cat;
    if (sessionCache[key]) return sessionCache[key];
    const r = await tryFetch(`https://iptv-org.github.io/iptv/categories/${encodeURIComponent(cat)}.m3u`, 20000);
    let list = parseM3U(await r.text()).filter((c) => /^https:/i.test(c.url) && !/geo-blocked/i.test(c.group || ""));
    const seen = new Set(); const dedup = [];
    for (const c of list) { const k = c.name.toLowerCase(); if (!seen.has(k)) { seen.add(k); dedup.push(c); } }
    return (sessionCache[key] = dedup.slice(0, 120));
  },
  async free() {
    if (sessionCache.free) return sessionCache.free;
    const r = await tryFetch("https://raw.githubusercontent.com/Free-TV/IPTV/master/playlist.m3u8", 20000);
    const list = parseM3U(await r.text()).filter((c) => /^https:/i.test(c.url));
    const seen = new Set(); const dedup = [];
    for (const c of list) { const k = c.name.toLowerCase(); if (!seen.has(k)) { seen.add(k); dedup.push(c); } }
    return (sessionCache.free = dedup);
  },
};

/* ---------------- card renderers ---------------- */
function movieCard(m) {
  const letter = esc((m.title || "?").trim().charAt(0).toUpperCase());
  return html(`#/title/${encodeURIComponent(m.id)}`, "card",
    `<div class="thumb" data-letter="${letter}">
       <img loading="lazy" src="${posterURL(m.id)}" alt="${esc(m.title)}"
            onerror="this.style.display='none';this.parentElement.classList.add('noimg')">
       <div class="play-hint"><span><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></span></div>
     </div>
     <div class="meta">
       <div class="t">${esc(m.title)}</div>
       <div class="s"><span class="tag free">FREE</span>${m.year ? `<span class="tag">${esc(m.year)}</span>` : ""}</div>
     </div>`);
}

function chanCard(cat, idx, ch) {
  const letter = esc((ch.name || "?").trim().charAt(0).toUpperCase());
  return html(`#/tv/${encodeURIComponent(cat)}/${idx}`, "card chan",
    `<div class="thumb" data-letter="${letter}">
       ${ch.logo ? `<img loading="lazy" src="${esc(ch.logo)}" alt="${esc(ch.name)}"
            onerror="this.style.display='none';this.parentElement.classList.add('noimg')">` : ""}
       <div class="play-hint"><span><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></span></div>
     </div>
     <div class="meta">
       <div class="t">${esc(ch.name)}</div>
       <div class="s"><span class="tag live">LIVE</span></div>
     </div>`);
}

/* row loader: shows skeleton, fills when data arrives */
function renderRow(host, opts) {
  const sec = document.createElement("section");
  sec.className = "block";
  sec.innerHTML =
    `<div class="row-head">
       <div><div class="kicker">${esc(opts.kicker || "")}</div><h2>${esc(opts.title)}</h2></div>
       ${opts.more ? `<a class="more" href="${opts.more}">More &rarr;</a>` : ""}
     </div>
     <div class="row-body"><div class="skel-row">${'<div class="skel"></div>'.repeat(7)}</div></div>`;
  host.appendChild(sec);
  const body = sec.querySelector(".row-body");
  const seq = routeSeq;
  opts.load().then((items) => {
    if (seq !== routeSeq) return;
    if (!items.length) { setMsg(body, "Nothing available here right now."); return; }
    body.innerHTML = `<div class="hscroll">${items.join("")}</div>`;
  }).catch(() => {
    if (seq !== routeSeq) return;
    setMsg(body, "Couldn't load this row (network hiccup).", () => renderRow(host, opts));
    const btn = body.querySelector("button");
    if (btn) { sec.querySelector(".row-body").lastChild; }
  });
}

/* ---------------- views ---------------- */
const COLLECTIONS = {
  movies:    { nav: "movies",    kicker: "Feature films",    title: "Movies",            q: "collection:(feature_films) AND mediatype:(movies)" },
  bollywood: { nav: "bollywood", kicker: "Desi picks",       title: "Bollywood & Hindi", q: "(bollywood OR hindi) AND mediatype:(movies)" },
  series:    { nav: "series",    kicker: "Binge the classics", title: "Series & Serials", q: "collection:(classic_tv) AND mediatype:(movies)" },
  animation: { nav: "animation", kicker: "Cartoon gold",     title: "Animation",         q: "collection:(classic_cartoons) AND mediatype:(movies)" },
  midnight:  { nav: "midnight",  kicker: "After dark",       title: "Midnight Movies",   q: "collection:(SciFi_Horror) AND mediatype:(movies)" },
  noir:      { nav: "",          kicker: "Drama & Noir",     title: "Film Noir",         q: "collection:(film_noir) AND mediatype:(movies)" },
};

function skeletonHero(app) {
  app.innerHTML =
    `<div class="hero"><div class="backdrop"></div><div class="shade"></div>
       <div class="inner"><div class="txt">
         <div class="kicker">Featured</div>
         <div class="skel-line" style="width:320px;height:34px"></div>
         <div class="skel-line" style="width:220px"></div>
       </div></div>
       <div class="dots">${"<i></i>".repeat(5)}</div>
     </div>
     <div class="skel-line" style="width:200px"></div><div class="skel-row">${'<div class="skel"></div>'.repeat(7)}</div>`;
}

async function viewHome() {
  const seq = routeSeq;
  skeletonHero($app);

  /* hero */
  const heroHost = () => $app.querySelector(".hero");
  try {
    const trend = await ARCHIVE.safeSearch(COLLECTIONS.movies.q, { rows: 8 });
    if (seq !== routeSeq) return;
    const picks = trend.items.slice(0, 5);
    if (!picks.length) throw new Error("empty");
    let hi = 0;
    const paintHero = () => {
      const m = picks[hi % picks.length];
      const h = heroHost(); if (!h) return;
      h.querySelector(".backdrop").style.backgroundImage = `url(${posterURL(m.id)})`;
      h.querySelector(".inner").innerHTML =
        `<div class="txt">
           <div class="kicker">Featured on StreamPlay</div>
           <h1>${esc(m.title)}</h1>
           <div class="sub"><span class="tag free">FREE</span>${m.year ? `<span class="tag">${esc(m.year)}</span>` : ""}<span class="tag">PUBLIC DOMAIN</span></div>
           <p class="desc">Press play — this title streams instantly, free and full-length, straight from the Archive.org public collection.</p>
           <div class="actions">
             <a class="btn btn-accent btn-lg" href="#/title/${encodeURIComponent(m.id)}">
               <svg viewBox="0 0 24 24" fill="currentColor" style="width:16px;height:16px"><path d="M8 5v14l11-7z"/></svg>
               Watch now</a>
             <a class="btn btn-ghost btn-lg" href="#/movies">Browse movies</a>
           </div>
         </div>
         <div class="poster-box"><a href="#/title/${encodeURIComponent(m.id)}"><img src="${posterURL(m.id)}" alt="${esc(m.title)}"></a></div>`;
      h.querySelectorAll(".dots i").forEach((d, i) => d.classList.toggle("on", i === hi % picks.length));
    };
    paintHero();
    timers.push(setInterval(() => { hi++; paintHero(); }, 7000));
  } catch (e) {
    const h = heroHost();
    if (h) h.querySelector(".inner").innerHTML =
      `<div class="txt"><div class="kicker">Featured</div>
        <h1>StreamPlay</h1>
        <p class="desc">Movie catalog is taking a while to load. You can still watch live TV right now.</p>
        <div class="actions"><a class="btn btn-accent btn-lg" href="#/live">Watch Live TV</a></div></div>`;
  }

  /* rows */
  const rows = document.createElement("div");
  $app.appendChild(rows);
  renderRow(rows, {
    kicker: "Most watched", title: "Trending Now", more: "#/movies",
    load: async () => (await ARCHIVE.safeSearch(COLLECTIONS.movies.q, { rows: 18 })).items.map(movieCard),
  });
  renderRow(rows, {
    kicker: "On air right now", title: "Live TV Channels", more: "#/live",
    load: async () => (await TV.cat("movies")).slice(0, 16).map((c, i) => chanCard("movies", i, c)),
  });
  renderRow(rows, {
    kicker: COLLECTIONS.bollywood.kicker, title: COLLECTIONS.bollywood.title, more: "#/bollywood",
    load: async () => (await ARCHIVE.safeSearch(COLLECTIONS.bollywood.q, { rows: 18 })).items.map(movieCard),
  });
  renderRow(rows, {
    kicker: COLLECTIONS.noir.kicker, title: COLLECTIONS.noir.title, more: "#/search/film%20noir",
    load: async () => (await ARCHIVE.safeSearch(COLLECTIONS.noir.q, { rows: 18 })).items.map(movieCard),
  });
  renderRow(rows, {
    kicker: COLLECTIONS.series.kicker, title: COLLECTIONS.series.title, more: "#/series",
    load: async () => (await ARCHIVE.safeSearch(COLLECTIONS.series.q, { rows: 18 })).items.map(movieCard),
  });
  renderRow(rows, {
    kicker: COLLECTIONS.animation.kicker, title: COLLECTIONS.animation.title, more: "#/animation",
    load: async () => (await ARCHIVE.safeSearch(COLLECTIONS.animation.q, { rows: 18 })).items.map(movieCard),
  });
  renderRow(rows, {
    kicker: COLLECTIONS.midnight.kicker, title: COLLECTIONS.midnight.title, more: "#/midnight",
    load: async () => (await ARCHIVE.safeSearch(COLLECTIONS.midnight.q, { rows: 18 })).items.map(movieCard),
  });
}

async function viewCollection(key) {
  const cfg = COLLECTIONS[key];
  if (!cfg) return viewHome();
  const seq = routeSeq;
  $app.innerHTML =
    `<div class="page-head"><div class="kicker">${esc(cfg.kicker)}</div>
       <h1>${esc(cfg.title)}</h1>
       <p>Click any poster to start watching instantly — everything here streams free and full-length.</p>
     </div>
     <div class="grid-wrap"><div class="skel-row">${'<div class="skel"></div>'.repeat(7)}</div></div>
     <div class="grid-host"></div><div class="load-more-wrap"></div>`;

  let page = 1;
  const gridHost = $app.querySelector(".grid-host");
  const moreWrap = $app.querySelector(".load-more-wrap");
  const loadPage = async (p) => {
    const res = await ARCHIVE.safeSearch(cfg.q, { rows: 24, page: p });
    return res.items;
  };
  loadPage(1).then((items) => {
    if (seq !== routeSeq) return;
    $app.querySelector(".grid-wrap").innerHTML =
      `<div class="grid">${items.map(movieCard).join("")}</div>` +
      (items.length ? "" : `<div class="state-msg">No titles found.</div>`);
    if (items.length >= 24) {
      moreWrap.innerHTML = `<button class="btn btn-ghost btn-lg">Load more</button>`;
      moreWrap.querySelector("button").addEventListener("click", async (ev) => {
        ev.target.disabled = true; ev.target.textContent = "Loading…";
        try {
          page++; const next = await loadPage(page);
          if (seq !== routeSeq) return;
          gridHost.querySelector(".grid").insertAdjacentHTML("beforeend", next.map(movieCard).join(""));
          if (next.length < 24) { moreWrap.innerHTML = ""; }
          else { ev.target.disabled = false; ev.target.textContent = "Load more"; }
        } catch (e) { if (seq === routeSeq) { ev.target.disabled = false; ev.target.textContent = "Load more"; showToast("Couldn't load more — check connection"); } }
      });
    }
  }).catch(() => {
    if (seq !== routeSeq) return;
    $app.querySelector(".grid-wrap").innerHTML = "";
    setMsg(gridHost, "Couldn't load the catalog (network hiccup).", () => viewCollection(key));
  });
}

/* live tv */
async function viewLive() {
  const seq = routeSeq;
  $app.innerHTML =
    `<div class="page-head"><div class="kicker">10,000+ channels · on air now</div>
       <h1>Live TV</h1>
       <p>Free, open-catalog channels from iptv-org &amp; Free-TV. Pick a category, tap a channel, and it plays right here.</p>
     </div>
     <div class="chips">
       <button class="chip on" data-cat="free">Free-TV Mix</button>
       ${TV.cats.map((c) => `<button class="chip" data-cat="${c}">${esc(c.charAt(0).toUpperCase() + c.slice(1))}</button>`).join("")}
     </div>
     <div class="grid-host"><div class="state-msg">Loading channels…</div></div>`;

  const host = $app.querySelector(".grid-host");
  const loadCat = async (cat) => (cat === "free" ? TV.free() : TV.cat(cat));
  const PAGE = 120;
  const renderChannels = (cat, list, from) => {
    const slice = list.slice(from, from + PAGE).map((c, i) => chanCard(cat, from + i, c)).join("");
    let grid = host.querySelector(".grid");
    if (!from || !grid) {
      host.innerHTML = `<div class="grid chan-grid">${slice}</div>`;
      grid = host.querySelector(".grid");
    } else {
      grid.insertAdjacentHTML("beforeend", slice);
    }
    const remaining = list.length - (from + PAGE);
    let btnHost = host.querySelector(".load-more-wrap");
    if (remaining > 0) {
      if (!btnHost) { btnHost = document.createElement("div"); btnHost.className = "load-more-wrap"; host.appendChild(btnHost); }
      btnHost.innerHTML = `<button class="btn btn-ghost btn-lg">Load more channels (${remaining} left)</button>`;
      btnHost.querySelector("button").addEventListener("click", () => renderChannels(cat, list, from + PAGE));
    } else if (btnHost) btnHost.remove();
  };
  const paint = async (cat) => {
    host.innerHTML = `<div class="state-msg">Loading channels…</div>`;
    try {
      const list = await loadCat(cat);
      if (seq !== routeSeq) return;
      if (!list.length) { setMsg(host, "No channels in this category right now."); return; }
      renderChannels(cat, list, 0);
    } catch (e) {
      if (seq !== routeSeq) return;
      setMsg(host, "Couldn't load channels (network hiccup).", () => paint(cat));
    }
  };
  $app.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      $app.querySelectorAll(".chip").forEach((c) => c.classList.remove("on"));
      chip.classList.add("on");
      paint(chip.dataset.cat);
    });
  });
  paint("free");
}

/* channel player */
async function viewChannel(cat, idx) {
  const seq = routeSeq;
  $app.innerHTML = `<div class="skel-line" style="width:260px"></div>
    <div class="watch"><div class="player-shell"><div class="player-frame"><div class="state-msg">Tuning in…</div></div></div></div>`;
  try {
    const list = await (cat === "free" ? TV.free() : TV.cat(cat));
    if (seq !== routeSeq) return;
    const ch = list[Number(idx)];
    if (!ch) { setMsg($app, "Channel not found.", () => { location.hash = "#/live"; }); return; }
    $app.innerHTML =
      `<a class="back-link" href="#/live">&larr; Back to Live TV</a>
       <div class="watch">
         <div class="player-shell">
           <div class="player-frame" id="playerFrame"></div>
         </div>
         <div class="watch-info">
           <div class="poster-sm"><div class="thumb chan-thumb" data-letter="${esc(ch.name.charAt(0).toUpperCase())}" style="position:relative;aspect-ratio:1;border-radius:12px;overflow:hidden;background:#16161f;border:1px solid var(--border);display:flex;align-items:center;justify-content:center">${ch.logo ? `<img src="${esc(ch.logo)}" alt="" style="width:64%;height:64%;object-fit:contain">` : ""}</div></div>
           <div class="info">
             <div class="live-dot"><i></i> LIVE CHANNEL</div>
             <h1 style="margin-top:6px">${esc(ch.name)}</h1>
             <div class="sub">${ch.group ? `<span class="tag">${esc(ch.group.split(";")[0])}</span>` : ""}<span class="tag free">FREE</span></div>
             <p class="desc">Streaming via the open ${cat === "free" ? "Free-TV" : "iptv-org"} catalog. Some channels are regional and may be offline at times — use “Open direct stream” if playback stalls.</p>
             <div class="actions" style="margin-top:14px;display:flex;gap:10px;flex-wrap:wrap">
               <a class="btn btn-ghost" href="${esc(ch.url)}" target="_blank" rel="noopener">Open direct stream</a>
               <a class="btn btn-ghost" href="#/live">All channels</a>
             </div>
           </div>
         </div>
       </div>`;
    attachHls("playerFrame", ch.url);
  } catch (e) {
    if (seq !== routeSeq) return;
    setMsg($app, "Couldn't load this channel (network hiccup).", () => viewChannel(cat, idx));
  }
}

function attachHls(frameId, url) {
  const frame = document.getElementById(frameId);
  if (!frame) return;
  const video = document.createElement("video");
  video.controls = true; video.autoplay = true; video.playsInline = true;
  frame.appendChild(video);

  const showError = (msg) => {
    const box = document.createElement("div");
    box.className = "player-err";
    box.innerHTML =
      `<div><b style="color:#fff">${esc(msg)}</b><br>This channel may be regional or temporarily offline.</div>
       <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center">
         <button class="btn btn-accent" id="retryVid">Retry</button>
         <a class="btn btn-ghost" href="${esc(url)}" target="_blank" rel="noopener">Open direct stream</a>
       </div>`;
    frame.appendChild(box);
    box.querySelector("#retryVid").addEventListener("click", () => {
      box.remove(); if (currentHls) { currentHls.destroy(); currentHls = null; }
      attachHls(frameId, url);
    });
  };

  if (window.Hls && window.Hls.isSupported()) {
    const hls = new window.Hls({ maxBufferLength: 30 });
    currentHls = hls;
    hls.loadSource(url);
    hls.attachMedia(video);
    hls.on(window.Hls.Events.ERROR, (_, data) => {
      if (data && data.fatal) {
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) showError("Stream unreachable");
        else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) { try { hls.recoverMediaError(); } catch (e) { showError("Playback error"); } }
        else showError("Playback error");
      }
    });
  } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = url;
    video.addEventListener("error", () => showError("Stream unreachable"));
  } else {
    showError("HLS playback isn't supported in this browser");
  }
}

/* title watch page */
async function viewTitle(id) {
  const seq = routeSeq;
  $app.innerHTML =
    `<div class="skel-line" style="width:200px"></div>
     <div class="watch"><div class="player-shell"><div class="player-frame"></div></div></div>`;
  const frameHTML =
    `<div class="player-frame"><iframe src="https://archive.org/embed/${encodeURIComponent(id)}"
        allowfullscreen="true" frameborder="0"
        allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
        referrerpolicy="no-referrer"></iframe></div>`;
  try {
    const meta = await ARCHIVE.meta(id);
    if (seq !== routeSeq) return;
    $app.innerHTML =
      `<a class="back-link" href="#/movies">&larr; Back to Movies</a>
       <div class="watch">
         <div class="player-shell">${frameHTML}</div>
         <div class="watch-info">
           <div class="poster-sm"><img src="${posterURL(id)}" alt="" onerror="this.style.display='none'"></div>
           <div class="info">
             <h1>${esc(meta.title)}</h1>
             <div class="sub"><span class="tag free">FREE · FULL LENGTH</span>${meta.year ? `<span class="tag">${esc(meta.year)}</span>` : ""}<span class="tag">ARCHIVE.ORG</span></div>
             <p class="desc">${esc(meta.desc || "Public-domain title streaming from the Archive.org collection.")}</p>
             <div class="actions" style="margin-top:14px">
               <a class="btn btn-ghost" href="https://archive.org/details/${encodeURIComponent(id)}" target="_blank" rel="noopener">View on Archive.org</a>
             </div>
           </div>
         </div>
       </div>
       <div id="moreLike"></div>`;
    if (meta.collection) {
      renderRow(document.getElementById("moreLike"), {
        kicker: "Because you're watching this", title: "More like this", more: null,
        load: async () => (await ARCHIVE.safeSearch(`collection:("${meta.collection}") AND mediatype:(movies)`, { rows: 16 }))
          .items.filter((m) => m.id !== id).slice(0, 14).map(movieCard),
      });
    }
  } catch (e) {
    if (seq !== routeSeq) return;
    $app.innerHTML =
      `<a class="back-link" href="#/movies">&larr; Back to Movies</a>
       <div class="watch"><div class="player-shell">${frameHTML}</div></div>`;
    showToast("Metadata unavailable — playing the title anyway");
  }
}

/* search */
async function viewSearch(q) {
  const seq = routeSeq;
  q = (q || "").trim();
  document.getElementById("q").value = q;
  $app.innerHTML =
    `<div class="page-head"><div class="kicker">Search</div>
       <h1>${q ? `Results for “${esc(q)}”` : "Search StreamPlay"}</h1>
       <p>Movies &amp; series from Archive.org${""}</p>
     </div>
     <div class="grid-host"><div class="state-msg">${q ? "Searching…" : "Type a movie, show or channel name in the search box above."}</div></div>
     <div id="tvResults"></div>`;
  if (!q) return;
  const host = $app.querySelector(".grid-host");
  try {
    const res = await ARCHIVE.safeSearch(`(${q}) AND mediatype:(movies)`, { rows: 30 });
    if (seq !== routeSeq) return;
    host.innerHTML = res.items.length
      ? `<div class="grid">${res.items.map(movieCard).join("")}</div>`
      : `<div class="state-msg">No movies found for “${esc(q)}”. Try another title.</div>`;
  } catch (e) {
    if (seq !== routeSeq) return;
    setMsg(host, "Search failed (network hiccup).", () => viewSearch(q));
  }
  /* live channels matching */
  renderRow(document.getElementById("tvResults"), {
    kicker: "Live TV", title: "Matching channels", more: "#/live",
    load: async () => {
      const free = await TV.free();
      const needle = q.toLowerCase();
      const hits = [];
      for (let i = 0; i < free.length && hits.length < 14; i++) {
        if (free[i].name.toLowerCase().includes(needle)) hits.push(chanCard("free", i, free[i]));
      }
      return hits;
    },
  });
}

/* ---------------- PWA install (header + footer) ---------------- */
let deferredPrompt = null;
const modal = document.getElementById("installModal");
const toastEl = document.getElementById("toast");

window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferredPrompt = e; });
window.addEventListener("appinstalled", () => { deferredPrompt = null; showToast("StreamPlay installed"); closeModal(); });

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  setTimeout(() => toastEl.classList.remove("show"), 3200);
}
function platform() {
  const ua = navigator.userAgent || "";
  const isIOS = /iphone|ipad|ipod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (isIOS) return "ios";
  if (/android/i.test(ua)) return "android";
  return "desktop";
}
function highlightTab() {
  const p = platform();
  document.querySelectorAll(".modal .tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === p));
}
function openModal() { highlightTab(); modal.hidden = false; document.body.style.overflow = "hidden"; }
function closeModal() { modal.hidden = true; document.body.style.overflow = ""; }
async function installClick() {
  if (deferredPrompt) {
    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === "accepted") { showToast("Installing StreamPlay…"); deferredPrompt = null; }
    return;
  }
  openModal();
}
document.querySelectorAll(".js-install").forEach((b) => b.addEventListener("click", installClick));
document.getElementById("modalClose").addEventListener("click", closeModal);
modal.addEventListener("click", (e) => { if (e.target === modal) closeModal(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });

/* ---------------- search box ---------------- */
document.getElementById("searchForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = document.getElementById("q").value.trim();
  if (v) location.hash = "#/search/" + encodeURIComponent(v);
});

/* ---------------- router ---------------- */
function setActiveNav(key) {
  const map = { "": "home", movies: "movies", live: "live", bollywood: "bollywood", series: "series", animation: "animation", midnight: "midnight" };
  document.querySelectorAll("#navLinks a").forEach((a) => a.classList.toggle("active", a.dataset.nav === (map[key] || key)));
}

function cleanup() {
  timers.forEach(clearInterval); timers = [];
  if (currentHls) { try { currentHls.destroy(); } catch (e) {} currentHls = null; }
}

function route() {
  cleanup();
  routeSeq++;
  let h = location.hash.replace(/^#\/?/, "");
  try { h = decodeURIComponent(h); } catch (e) {}
  const parts = h.split("/").filter(Boolean);
  window.scrollTo(0, 0);
  const head = parts[0] || "";
  setActiveNav(head);
  if (!head) return viewHome();
  if (head === "live") return viewLive();
  if (head === "tv" && parts.length >= 3) return viewChannel(parts[1], parts[2]);
  if (head === "title" && parts[1]) return viewTitle(parts[1]);
  if (head === "search") return viewSearch(parts.slice(1).join("/") || "");
  if (COLLECTIONS[head]) return viewCollection(head);
  return viewHome();
}

window.addEventListener("hashchange", route);
route();

/* ---------------- service worker ---------------- */
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}
