/* KPL 数据站 · 前端（原生 JS，无构建、无依赖） */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const esc = s => String(s == null ? "" : s)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const presentPlayer = p => p?.lp_id === "LaoShuai"
  ? { ...p, current_name: "老帅", avatar_url: "/assets/player-portraits/laoshuai.png" }
  : p;
let PLAYER_PRESENTATION = {};
function applyPlayerPresentation(value) {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) { value.forEach(applyPlayerPresentation); return value; }
  const visual = PLAYER_PRESENTATION[value.player_key];
  if (visual) {
    if (visual.avatar_url) value.avatar_url = visual.avatar_url;
    if (visual.current_name && Object.hasOwn(value, "current_name")) value.current_name = visual.current_name;
  }
  Object.values(value).forEach(applyPlayerPresentation);
  return value;
}
const playerAvatar = (url, name, cls = "") => url
  ? `<img class="player-photo ${cls}" loading="lazy" decoding="async" src="${esc(url)}" alt="${esc(name)}头像">`
  : `<span class="player-photo player-photo-fallback ${cls}" aria-hidden="true">${esc((name || "?").slice(0,2))}</span>`;

const fmtDur = s => {
  if (!s || s <= 0) return "—";
  const m = Math.floor(s / 60), x = s % 60;
  return `${m}:${String(x).padStart(2, "0")}`;
};
const fmtNum = n => (n == null ? "—" : Number(n).toLocaleString("en-US"));
const fmtPct = v => (v == null ? "—" : (+v).toFixed(1) + "%");
const fmtGold = n => (n == null ? "—" : (n / 1000).toFixed(1) + "k");
const fmtHurt = fmtGold;
const fmtKDA = p => [p.kill_num, p.death_num, p.assist_num].map(v => v == null ? "—" : v).join("/");
const knownResult = r => r.winner_camp === 1 || r.winner_camp === 2;
const rateText = (wins, known) => known ? (100 * wins / known).toFixed(1) + "%" : "—";
const resultCell = (r, win) => knownResult(r)
  ? `<span class="wr ${win ? "hi" : "lo"}">${win ? "胜" : "负"}</span>`
  : '<span class="unknown" title="该源未收录逐局胜负">未收录</span>';

// Broken remote images retain a neutral, identifiable placeholder.
document.addEventListener("error", e => {
  if (!(e.target instanceof HTMLImageElement)) return;
  const img = e.target;
  const name = img.alt || img.title || img.parentElement?.textContent?.trim() || "图片";
  img.classList.add("missing-image"); img.title = `${name} · 图片暂不可用`;
  img.alt = name;
  if (!img.dataset.fallback) {
    img.dataset.fallback = "1";
    img.src = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="8" fill="#2a333c"/><path d="M18 44l10-12 7 8 6-6 8 10H18z" fill="#98a6b3"/><circle cx="23" cy="23" r="5" fill="#98a6b3"/></svg>');
  }
}, true);
const fmtHuge = n => {
  if (n == null) return "—";
  n = Number(n);
  if (n >= 1e8) return (n / 1e8).toFixed(2) + " 亿";
  if (n >= 1e4) return (n / 1e4).toFixed(1) + " 万";
  return fmtNum(n);
};

/* players_unified.roles 来自 Liquipedia，英文小写且大小写混用 */
const ROLE_CN = { top: "对抗路", "side lane": "对抗路", jungle: "打野",
                  mid: "中路", adc: "发育路", support: "游走",
                  hoksupport: "游走", sup: "游走", analyst: "分析师",
                  coach: "教练", caster: "解说" };
const roleCN = s => !s ? "" : String(s).split(",")
  .map(x => ROLE_CN[x.trim().toLowerCase()] || x.trim()).filter(Boolean).join("/");

/* 官方接口的 stage 是英文代码，只翻确定的几个；不确定的宁可不显示，
   也不要拿猜的中文误导 —— 赛事名（league_name）已经足够说明是哪场比赛。 */
const STAGE_CN = {
  regular_season: "常规赛", playoff: "季后赛", group_phase: "小组赛",
  select: "预选赛", kpl_select: "KPL预选赛", other_select: "其他预选赛",
  cgs1: "常规赛第一轮", cgs2: "常规赛第二轮", cgs3: "常规赛第三轮",
  kws: "卡位赛", jhs: "季后赛", js: "决赛",
  dbtts: "单败淘汰赛", sbtts: "双败淘汰赛", lts: "擂台赛",
};
const stageCN = s => (!s ? "" : (STAGE_CN[s] || ""));

// Page navigation and filters must never be overwritten by an older response.
let navigationId = 0;
const responseCache = new Map();
const pendingRequests = new Map();
function deferOnPage(task, delay) {
  const version = navigationId;
  return setTimeout(() => { if (version === navigationId) task(); }, delay);
}
async function api(path, params) {
  const version = navigationId;
  const qs = params ? "?" + new URLSearchParams(params).toString() : "";
  const url = "/api" + path + qs;
  const hit = responseCache.get(url);
  let request = hit && Date.now() - hit.time < 30000 ? Promise.resolve(hit.data) : pendingRequests.get(url);
  if (!request) {
    request = (async () => {
      let r;
      try { r = window.KPLPages ? await window.KPLPages.fetch(url) : await fetch(url, {signal: AbortSignal.timeout(20000)}); }
      catch (e) { throw new Error(e.name === "TimeoutError" ? "请求超时，请重试。" : "暂时无法连接数据服务，请稍后重试。"); }
      if (!r.ok) {
        let msg = "HTTP " + r.status;
        try { msg = (await r.json()).error || msg; } catch (_) {}
        throw new Error(msg);
      }
      const data = applyPlayerPresentation(await r.json());
      responseCache.set(url, {time:Date.now(), data});
      if (responseCache.size > 80) responseCache.delete(responseCache.keys().next().value);
      return data;
    })();
    pendingRequests.set(url, request);
    request.finally(() => pendingRequests.delete(url)).catch(() => {});
  }
  const data = await request;
  if (version !== navigationId) throw new DOMException("Navigation superseded", "AbortError");
  return data;
}

async function ensureHeroes() {
  if (S.heroes.length) return;
  const h = await api("/heroes", {size:200});
  S.heroes = h.rows;
  for (const x of h.rows) S.heroMap[x.hero_id] = {name:x.hero_name, icon:x.hero_icon};
}
async function ensureFilters() {
  await Promise.all([
    ensureHeroes(),
    S.teams.length ? null : api("/teams", {size:500}).then(d => { S.teams = d.rows; mergeTeamIcons(d.rows); }),
    S.players.length ? null : api("/players", {size:2000}).then(d => { S.players = d.rows; }),
  ]);
}

/* ------------------------------------------------------------------ 状态 */

const FILTER_KEYS = ["league", "team", "player", "hero", "position"];

const S = {
  meta: null,
  leagueCatalog: [],
  teams: [], players: [], heroes: [],   // 数据页下拉用的完整候选（boot 时加载）
  heroMap: {},                          // id -> {name, icon}
  f: {}, page: 1, size: 50, sort: "date", order: "desc", view: "game",
};
let EVENT_ICON_OVERRIDES = {};
let TEAM_ICON_MAP = {};
function mergeTeamIcons(rows) {
  for (const t of rows || []) if (t?.team_id && t.icon) TEAM_ICON_MAP[String(t.team_id)] = t.icon;
}
const blankFilters = () => ({
  league: [], team: [], player: [], hero: [], position: [], source: [],
  bp: "any", year_from: "", year_to: "",
  exclude: {league:false,team:false,player:false,hero:false,position:false,year:false,bp:false},
  relations: [],
});
S.f = blankFilters();

function heroOf(id) {
  return S.heroMap[String(id)] || { name: id == null ? "未收录" : String(id), icon: "" };
}

function leagueIconOf(id, name = "") {
  const leagues = S.meta?.leagues || [];
  const league = leagues.find(l => id != null && String(l.league_id) === String(id)) ||
    (name ? leagues.find(l => l.league_name === name) : null);
  return EVENT_ICON_OVERRIDES[String(league?.league_id ?? id)] || league?.icon || "";
}
function eventMarkFor(id, name, cls = "event-mark-inline") {
  return eventMark(leagueIconOf(id, name), name, cls);
}

function bigMatchRow({date, team1Id, team1Name, score1, team2Id, team2Name, score2, leagueId, leagueName, gameId, winCamp, durationSec}) {
  const iconOf = id => TEAM_ICON_MAP[String(id)] || S.teams.find(t => String(t.team_id) === String(id))?.icon || "";
  const team = (id, name, side) => {
    const icon = iconOf(id);
    const label = esc(name || "队伍未收录");
    const badge = icon ? `<img loading="lazy" decoding="async" src="${esc(icon)}" alt="">` : `<span class="big-match-logo-fallback">${label.slice(0,1)}</span>`;
    return `<span class="big-match-team ${winCamp === side ? "is-winner" : winCamp ? "is-loser" : ""}">${side === 1 ? `${label}${badge}` : `${badge}${label}`}</span>`;
  };
  const score = `<b class="${winCamp === 1 ? "wr hi" : winCamp === 2 ? "wr lo" : ""}">${score1 == null ? "—" : esc(score1)}</b><i>:</i><b class="${winCamp === 2 ? "wr hi" : winCamp === 1 ? "wr lo" : ""}">${score2 == null ? "—" : esc(score2)}</b>`;
  const href = `#/game/${encodeURIComponent(gameId || "")}`;
  return `<a class="big-match-row" href="${href}" title="查看比赛详情">
    <time class="big-match-date">${esc(date || "日期未收录")}</time>
    <span class="big-match-teams">${team(team1Id,team1Name,1)}<strong class="big-match-score">${score}</strong>${team(team2Id,team2Name,2)}</span>
    <span class="big-match-event">${eventMarkFor(leagueId,leagueName)}<span>${esc(leagueName || "赛事未收录")}</span></span>
    ${durationSec===undefined?"":`<span class="big-match-duration">${durationSec>0?fmtDur(durationSec):"—"}</span>`}
  </a>`;
}

/* 把接口返回的本页英雄合并进全局表 */
function mergeHeroes(dict) {
  for (const [k, v] of Object.entries(dict || {})) S.heroMap[k] = v;
}

/* ------------------------------------------------------------------ URL 状态 */

function queryToState(qs) {
  const p = new URLSearchParams(qs || "");
  const f = blankFilters();
  for (const k of FILTER_KEYS) {
    const v = p.get(k);
    if (v) f[k] = v.split(",").filter(Boolean);
  }
  f.bp = p.get("bp") || "any";
  f.year_from = p.get("year_from") || "";
  f.year_to = p.get("year_to") || "";
  for (const k of Object.keys(f.exclude)) f.exclude[k] = p.get(`exclude_${k}`) === "1";
  try { f.relations = JSON.parse(p.get("relations") || "[]"); } catch (_) { f.relations = []; }
  if (!Array.isArray(f.relations)) f.relations = [];
  S.f = f;
  S.view = ["game","player","hero"].includes(p.get("view")) ? p.get("view")
    : f.player.length ? "player" : f.hero.length ? "hero" : "game";
  S.page = Math.max(1, parseInt(p.get("page"), 10) || 1);
  const sz = parseInt(p.get("size"), 10);
  S.size = [25, 50, 100, 200].includes(sz) ? sz : 50;
  S.sort = p.get("sort") || "date";
  S.order = p.get("order") === "asc" ? "asc" : "desc";
}

function stateToHash() {
  const p = new URLSearchParams();
  p.set("view", S.view);
  for (const k of FILTER_KEYS) if (S.f[k].length) p.set(k, S.f[k].join(","));
  if ((S.f.hero.length || S.view === "hero") && S.f.bp !== "any") p.set("bp", S.f.bp);
  if (S.f.year_from) p.set("year_from", S.f.year_from);
  if (S.f.year_to) p.set("year_to", S.f.year_to);
  for (const [k,v] of Object.entries(S.f.exclude)) if (v) p.set(`exclude_${k}`,"1");
  if (S.f.relations.length) p.set("relations", JSON.stringify(S.f.relations));
  if (S.page > 1) p.set("page", S.page);
  if (S.size !== 50) p.set("size", S.size);
  if (S.sort !== "date") p.set("sort", S.sort);
  if (S.order !== "desc") p.set("order", S.order);
  const qs = p.toString();
  return "#/data" + (qs ? "?" + qs : "");
}

/* 用 replaceState 写 URL：不触发 hashchange，避免和 route() 互相打转 */
function syncURL() {
  const h = stateToHash();
  if (location.hash !== h) history.replaceState(null, "", h);
}

/* ------------------------------------------------------------------ 分页组件 */

function pagerBar(total, size, page, sizeOptions) {
  const pages = Math.max(1, Math.ceil(total / size));
  const sizeSel = sizeOptions && sizeOptions.length > 1
    ? `<span class="info" style="margin-left:6px">每页</span><select class="sel" data-size>${
        sizeOptions.map(n => `<option ${n === size ? "selected" : ""}>${n}</option>`).join("")}</select>`
    : "";
  return `<div class="pager">
    <button ${page <= 1 ? "disabled" : ""} data-go="1">« 首页</button>
    <button ${page <= 1 ? "disabled" : ""} data-go="${page - 1}">‹ 上一页</button>
    <span class="info">第 ${page} / ${pages} 页 · 共 ${fmtNum(total)} 条</span>
    <button ${page >= pages ? "disabled" : ""} data-go="${page + 1}">下一页 ›</button>
    <button ${page >= pages ? "disabled" : ""} data-go="${pages}">末页 »</button>
    ${sizeSel}
    <input class="jump" value="${page}" title="输入页码后回车">
  </div>`;
}

function wirePager(root, total, size, page, onGo, onSize) {
  const pages = Math.max(1, Math.ceil(total / size));
  const clamp = n => Math.min(pages, Math.max(1, n));
  $$("[data-go]", root).forEach(b => b.onclick = () => {
    const n = clamp(+b.dataset.go);
    if (n !== page) onGo(n);
  });
  const j = $(".jump", root);
  if (j) {
    const go = () => { const n = clamp(parseInt(j.value, 10) || 1); if (n !== page) onGo(n); };
    j.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); go(); } };
    j.onblur = go;
  }
  const sz = $("[data-size]", root);
  if (sz && onSize) sz.onchange = () => onSize(+sz.value);
}

/* ------------------------------------------------------------------ 下拉多选 */
/* 关键：下拉 DOM 常驻，不做整页重渲染 —— 否则每点一个选项组件就被重建、面板被迫关闭，
   多选选手/英雄时根本没法用。 */

function dropdown(label, key, items, onChange) {
  const wrap = document.createElement("div");
  wrap.className = "dd";
  wrap.innerHTML = `<button class="btn" type="button" aria-expanded="false" aria-label="筛选${esc(label)}"><span class="lb">${esc(label)}</span> <span class="n" hidden></span><span aria-hidden="true">⌄</span></button>
    <div class="pop">
      <div class="poptop"><input placeholder="搜索…"><button type="button" class="exclude-toggle" aria-pressed="false">包含</button><span class="reset">清空</span></div>
      <div class="list"></div>
    </div>`;
  const btn = $(".btn", wrap), pop = $(".pop", wrap), list = $(".list", wrap),
        inp = $("input", wrap), cnt = $(".n", wrap), excludeButton = $(".exclude-toggle",wrap);

  function paint() {
    const f = inp.value.trim().toLowerCase();
    const sel = S.f[key];
    const available = key === "league" && S.f.league.includes("__kpl__")
      ? items.filter(i=>i.value==="__kpl__" || isKplLeague(S.meta.leagues.find(l=>l.league_id===i.value))) : items;
    const shown = f
      ? available.filter(i => (i.label + " " + (i.meta || "")).toLowerCase().includes(f))
      : available;
    list.innerHTML = shown.length ? "" : `<div class="empty">无匹配</div>`;
    for (const it of shown.slice(0, 400)) {
      const d = document.createElement("div");
      d.className = "item";
      d.tabIndex = 0; d.setAttribute("role", "checkbox");
      d.setAttribute("aria-checked", String(sel.includes(it.value)));
      d.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); d.click(); } };
      const itemLabel = key === "league" && it.value !== "__kpl__"
        ? `${eventMarkFor(it.value,it.label)}${esc(it.label)}` : esc(it.label);
      d.innerHTML = `<span class="tick">${sel.includes(it.value) ? "✓" : ""}</span>
        <span class="event-name-link">${itemLabel}</span>${it.meta ? `<span class="meta">${esc(it.meta)}</span>` : ""}`;
      d.onclick = e => {
        e.stopPropagation();
        const i = sel.indexOf(it.value);
        if (i >= 0) sel.splice(i, 1); else sel.push(it.value);
        sync(); paint(); onChange && onChange();
      };
      list.appendChild(d);
    }
  }
  function sync() {
    const n = S.f[key].length;
    cnt.hidden = !n; cnt.textContent = n;
    btn.classList.toggle("on", n > 0);
    btn.classList.toggle("is-excluding",S.f.exclude[key]);
    excludeButton.textContent=S.f.exclude[key]?"排除":"包含";
    excludeButton.setAttribute("aria-pressed",String(S.f.exclude[key]));
    if (key === "league") $(".lb",wrap).textContent = n === 1 ? labelOf(key,S.f[key][0]) : "全部赛事";
  }
  $(".reset", wrap).onclick = e => {
    e.stopPropagation();
    if (!S.f[key].length) return;
    S.f[key] = [];
    sync(); paint(); onChange && onChange();
  };
  excludeButton.onclick = e => {
    e.stopPropagation();
    S.f.exclude[key] = !S.f.exclude[key];
    sync();
    onChange && onChange();
  };
  btn.onclick = e => {
    e.stopPropagation();
    const wasOpen = wrap.classList.contains("open");
    closeDropdowns();
    if (!wasOpen) { wrap.classList.add("open"); inp.value = ""; paint(); inp.focus(); }
    btn.setAttribute("aria-expanded", String(!wasOpen));
  };
  inp.oninput = paint;
  pop.onclick = e => e.stopPropagation();
  wrap.refresh = sync;
  sync();
  return wrap;
}

function closeDropdowns() {
  $$(".dd.open").forEach(x => { x.classList.remove("open"); $(".btn",x).setAttribute("aria-expanded","false"); });
}
document.addEventListener("click", closeDropdowns);
document.addEventListener("click", e => {
  $$(".query-add[open],.query-advanced[open]").forEach(d=>{if(!d.contains(e.target))d.open=false;});
});
document.addEventListener("keydown", e => { if (e.key === "Escape") closeDropdowns(); });

/* 单选按钮组（返回常驻元素） */
function segBox(options, current, onPick) {
  const d = document.createElement("div");
  d.className = "seg";
  d.innerHTML = options.map(o =>
    `<button data-v="${esc(o.v)}" class="${o.v === current ? "on" : ""}">${esc(o.t)}</button>`).join("");
  $$("button", d).forEach(b => b.onclick = () => onPick(b.dataset.v));
  return d;
}

/* ------------------------------------------------------------------ 顶栏 / 页脚 */

function paintTop() {
  if (!S.meta) return;
  const t = S.meta.totals;
  $("#topstat").textContent =
    `${fmtNum(t.games)} 场对局  /  ${S.meta.leagues.length} 项赛事`;
  $("#foot").textContent =
    `KPL 数据站 · 三源合并（官方 ${fmtNum(t.official)} 局 + Liquipedia ${fmtNum(t.liquipedia)} 局`
    + ` + 玩加电竞 ${fmtNum(t.wanplus || 0)} 局）` +
    `　|　战队 ${t.teams_with_games} · 选手 ${t.players_with_games} · 英雄 ${t.heroes}` +
    `　|　数据截至 ${(t.latest_date || "").slice(0, 7) || "—"}`;
}

/* ------------------------------------------------------------------ 首页 */

async function renderHome() {
  const [recent, heroes, players, teams, leagues] = await Promise.all([
    api("/games", { size: 60, sort: "date", order: "desc" }),
    api("/heroes", { size: 12 }),
    api("/players", { size: 12 }),
    /* 首页大场对阵需要每支队伍的队标；战队榜仍只显示前 12 名。 */
    api("/teams", { size: 500 }),
    api("/leagues"),
  ]);
  mergeHeroes(recent.heroes);
  mergeTeamIcons(teams.rows);
  const t = S.meta.totals;
  const hmax = Math.max(1, ...heroes.rows.map(h => h.picks));
  const recentChamp = leagues.leagues.filter(l => l.champion).slice(0, 12);

  $("#app").innerHTML = `
    <div class="home-intro"><div><div class="eyebrow">HONOR OF KINGS · 2016—2026</div>
      <h1>KPL 比赛与数据</h1><p>从一场对决，到整个职业生涯。查询历年比赛、选手、战队与英雄表现。</p></div>
      <a class="primary-link" href="#/data">探索比赛数据 <span>↗</span></a></div>
    <div class="grid g4" style="margin-bottom:14px">
      <div class="kpi"><div class="v">${fmtNum(t.games)}</div><div class="l">总局数（2016–2026）</div></div>
      <div class="kpi"><div class="v">${fmtNum(t.players_with_games)}</div><div class="l">有逐局出场的选手</div></div>
      <div class="kpi"><div class="v">${t.teams_with_games}</div><div class="l">有逐局记录的战队</div></div>
      <div class="kpi"><div class="v">${t.heroes}</div><div class="l">英雄</div></div>
    </div>
    <div class="grid home-main">
      <div class="card recent-card"><h2>最新比赛<span class="more"><a href="#/data">全部 →</a></span></h2>
        <div class="big-match-list">${(() => {
          /* 逐局按大场聚合：一个 match_key 一行，比分按胜方计数 */
          const seen = new Map();
          for (const r of recent.rows) {
            if (!seen.has(r.match_key)) seen.set(r.match_key, []);
            seen.get(r.match_key).push(r);
          }
          return [...seen.values()].map(games => {
            const r0 = games[0];
            /* 逐局换边：每局的 team1/team2 是该局真实红蓝方，
               胜方要按「局内阵营 -> 队」归属，不能拿 r0 的固定两列数 1/2 */
            const wteam = g => g.winner_camp === 1 ? g.team1_id : g.team2_id;
            const score = new Map();
            games.filter(knownResult).forEach(g => {
              const t = wteam(g);
              if (t) score.set(t, (score.get(t) || 0) + 1);
            });
            const s1 = score.get(r0.team1_id) || 0, s2 = score.get(r0.team2_id) || 0;
            const bo = Number(r0.bo) || 0;
            /* 窗口切片可能把最早的大场截断：没打到定胜负的局数就不展示，
               免得出现 2:2 这种假比分 */
            const done = s1 + s2 >= bo || Math.max(s1, s2) > bo / 2;
            if (!done) return "";
            const t1w = s1 > s2, t2w = s2 > s1;
            return bigMatchRow({date:r0.date,team1Id:r0.team1_id,team1Name:r0.team1_name,score1:s1,
              team2Id:r0.team2_id,team2Name:r0.team2_name,score2:s2,leagueId:r0.league_id,
              leagueName:r0.league_name,gameId:r0.game_id,winCamp:t1w?1:t2w?2:null});
          }).join("");
        })()}</div>
      </div>
      <div class="card"><h2>英雄出场榜<span class="more"><a href="#/heroes">全部 →</a></span></h2>
        ${heroes.rows.map(h => `<div class="kv"><span class="k heroflex">
          <img loading="lazy" decoding="async" class="hico" src="${esc(h.hero_icon)}">
          <a href="#/hero/${h.hero_id}">${esc(h.hero_name)}</a></span>
          <span class="barcell">
            <span class="bar" style="width:90px"><i style="width:${100 * h.picks / hmax}%"></i></span>
            <span class="lbl">${fmtNum(h.picks)} 出 / ${fmtNum(h.bans)} ban</span></span></div>`).join("")}
      </div>
    </div>
    <div class="card"><h2>历届冠军<span class="more"><a href="#/leagues">全部赛季 →</a></span></h2>
      <div class="champgrid">${recentChamp.map(l => `
        <a class="champchip" href="#/league/${encodeURIComponent(l.league_id)}">
          <span class="cy">${l.year}</span>
          <span class="cn">${eventMark(l.icon, l.league_name, 'event-mark-inline')} ${esc(l.league_name)}</span>
          <span class="cc">${l.champion.icon ? `<img loading="lazy" decoding="async" src="${esc(l.champion.icon)}">` : ""}${esc(l.champion.name)}</span>
        </a>`).join("")}</div>
    </div>
    <div class="grid g2">
      <div class="card"><h2>出场最多选手<span class="more"><a href="#/players">全部 →</a></span></h2>
        <table><thead><tr><th>选手</th><th>主位置</th><th class="num">局数</th><th class="num">游戏内MVP</th></tr></thead>
        <tbody>${players.rows.map(p => `<tr>
          <td><a href="#/player/${encodeURIComponent(p.player_key)}">${esc(p.current_name)}</a></td>
          <td>${p.main_role ? `<span class="tag">${esc(p.main_role)}</span>` : `<span class="tag dim">—</span>`}</td>
          <td class="num mono">${p.games}</td><td class="num mono">${nz(p.mvps)}</td></tr>`).join("")}</tbody></table>
      </div>
      <div class="card"><h2>战队对局榜<span class="more"><a href="#/teams">全部 →</a></span></h2>
        <table><thead><tr><th>战队</th><th class="num">局数</th><th class="num">胜</th><th class="num">胜率</th></tr></thead>
        <tbody>${teams.rows.slice(0, 12).map(x => `<tr>
          <td><a href="#/team/${encodeURIComponent(x.team_id)}" class="tm">${x.icon ? `<img loading="lazy" decoding="async" src="${esc(x.icon)}">` : ""}<span>${esc(x.team_name)}</span></a></td>
          <td class="num mono">${x.games}</td><td class="num mono">${x.wins}</td>
          <td class="num wr ${x.games && x.wins / x.games >= .5 ? "hi" : "lo"}">${rateText(x.wins, x.known_games)}</td></tr>`).join("")}</tbody></table>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ 数据页 */

const COL_GROUP = { league: "赛季", team: "战队", player: "选手", hero: "英雄", position: "位置" };

function isKplLeague(l) {
  return l && (l.league_id.startsWith("L:King Pro League/") || l.league_name.includes("年度总决赛") ||
    (l.league_name.includes("KPL") && !/[杯]|选拔/.test(l.league_name)));
}

function labelOf(kind, v) {
  if (kind === "league") {
    if (v === "__kpl__") return "KPL 联赛";
    const l = (S.meta?.leagues || []).find(x => x.league_id === v);
    return l ? l.league_name : v;
  }
  if (kind === "team") return (S.teams.find(t => t.team_id === v) || {}).team_name || v;
  if (kind === "player") return (S.players.find(p => p.player_key === v) || {}).current_name || v;
  if (kind === "hero") return heroOf(v).name;
  return v;
}

/* 筛选器只在首次进入数据页时构建一次，之后原地更新 —— 面板不被重建 */
function buildFilters() {
  const row = $("#frow");
  const lg = [{value:"__kpl__", label:"KPL 联赛", meta:"春 / 夏 / 秋季赛及年度总决赛"}, ...(S.meta.leagues || []).map(l => ({
    value: l.league_id, label: l.league_name, meta: `${l.year} · ${l.n} 局`
  }))];
  const tm = S.teams.filter(t => t.games > 0).map(t => ({
    value: t.team_id, label: t.team_name, meta: `${t.games} 局`
  }));
  const pl = S.players.filter(p => p.games > 0).map(p => ({
    value: p.player_key, label: presentPlayer(p).current_name,
    meta: `${p.games} 局${p.main_role ? " · " + p.main_role : ""}`
  }));
  const hz = S.heroes.map(h => ({
    value: String(h.hero_id), label: h.hero_name, meta: `${h.picks} 出`
  }));
  const ps = (S.meta.positions || []).map(p => ({ value: p.name, label: p.name, meta: `${fmtNum(p.n)} 局` }));

  row.append(dropdown("赛季", "league", lg, onFilter));
  const picker = $("#condition-picker");
  picker.append(
    dropdown("战队", "team", tm, onFilter),
    dropdown("选手", "player", pl, onFilter),
    dropdown("英雄", "hero", hz, onFilter),
  );
  $("#advanced-filters").appendChild(dropdown("位置", "position", ps, onFilter));
  const bpControls = segBox(
    [{ v: "any", t: "出场+禁用" }, { v: "pick", t: "仅出场" }, { v: "ban", t: "仅禁用" }],
    S.f.bp, v => { S.f.bp = v; onFilter(true); });
  bpControls.id="bp-controls"; $("#advanced-filters").appendChild(bpControls);
  const bpExclude=document.createElement("label");bpExclude.id="bp-exclude";bpExclude.className="filter-exclude";bpExclude.innerHTML='<input type="checkbox" aria-label="排除 BP 条件"><span>排除 BP</span>';
  $("input",bpExclude).checked=S.f.exclude.bp;$("input",bpExclude).onchange=e=>{S.f.exclude.bp=e.target.checked;onFilter();};
  $("#advanced-filters").appendChild(bpExclude);

  const mkYear = (key, ph) => {
    const sel = document.createElement("select");
    sel.className = "sel";
    sel.setAttribute("aria-label",ph);
    sel.innerHTML = `<option value="">${ph}</option>` +
      (S.meta.years || []).map(y => `<option value="${y.year}">${y.year} 年</option>`).join("");
    sel.value = S.f[key] || "";
    sel.onchange = () => { S.f[key] = sel.value; onFilter(); };
    return sel;
  };
  row.appendChild(mkYear("year_from", "起始年"));
  row.appendChild(mkYear("year_to", "截止年"));
  const yearExclude=document.createElement("label");yearExclude.className="filter-exclude";yearExclude.innerHTML='<input type="checkbox" aria-label="排除年份范围"><span>排除年份</span>';
  $("input",yearExclude).checked=S.f.exclude.year;$("input",yearExclude).onchange=e=>{S.f.exclude.year=e.target.checked;onFilter();};
  row.appendChild(yearExclude);
}

function relationOptions(kind, id) {
  const opts = [{value:"", label:"任意"}];
  const add = (rel, targetKind, prefix) => S.f[targetKind].forEach(target => {
    if (kind === targetKind && id === target) return;
    opts.push({value:JSON.stringify([rel,target]), label:`${prefix}：${labelOf(targetKind,target)}`});
  });
  if (kind === "team") add("opponent_team", "team", "对战对手");
  if (kind === "player") {
    add("own_team", "team", "归属战队");
    add("opponent_team", "team", "对战战队");
    add("opponent_player", "player", "对战选手");
  }
  if (kind === "hero") {
    add("owner_player", "player", "归属选手");
    add("opponent_player", "player", "对战选手");
  }
  return opts;
}

function pruneRelations() {
  S.f.relations = S.f.relations.filter(r => r && S.f[r.kind]?.includes(r.id) &&
    relationOptions(r.kind, r.id).some(o => o.value === JSON.stringify([r.rel,r.target])));
}

function conditionRow(kind, id) {
  const row = document.createElement("div");
  row.className = "condition-row";
  const player = kind === "player" ? presentPlayer(S.players.find(p=>p.player_key===id)||{}) : null;
  const icon = kind === "team" ? S.teams.find(t=>t.team_id===id)?.icon
    : kind === "hero" ? heroOf(id).icon : player?.avatar_url;
  const name = labelOf(kind,id);
  const current = S.f.relations.find(r=>r.kind===kind&&r.id===id);
  const role = S.f.exclude[kind] ? "排除条件" : kind === "player" ? "出场选手" : kind === "team" ? (current ? "比赛对阵" : "参赛战队")
    : current?.rel === "owner_player" ? "使用英雄" : current?.rel === "opponent_player" ? "对方英雄" : S.f.bp === "ban" ? "禁用英雄" : "英雄条件";
  const options = relationOptions(kind,id);
  row.innerHTML = `<span class="condition-role">${role}</span><span class="condition-entity">${icon ? `<img src="${esc(icon)}" alt="" decoding="async">` : ""}<b>${esc(name)}</b></span>${options.length>1 ? `<select class="relation-select" aria-label="${esc(name)}的关联条件"></select>` : '<span class="relation-unset"></span>'}<button class="condition-remove" type="button" aria-label="移除${esc(name)}条件">×</button>`;
  const select = $("select",row);
  if (select) {
    for (const o of options) {
      const option=document.createElement("option"); option.value=o.value;
      option.textContent=o.value ? o.label : "任意关系"; select.appendChild(option);
    }
    select.value=current ? JSON.stringify([current.rel,current.target]) : "";
    select.onchange=()=>{
      S.f.relations=S.f.relations.filter(r=>r.kind!==kind||r.id!==id);
      if(select.value){const [rel,target]=JSON.parse(select.value);S.f.relations.push({kind,id,rel,target});}
      onFilter();
    };
  }
  $("button",row).onclick=()=>{
    S.f[kind]=S.f[kind].filter(v=>v!==id);
    $$(".dd",$(".filters")).forEach(d=>d.refresh?.());
    onFilter();
  };
  return row;
}

function queryDescription() {
  const parts=[];
  if(S.f.league.length) parts.push(`${S.f.exclude.league?"排除 ":""}${S.f.league.map(id=>labelOf("league",id)).join(" / ")}`);
  if(S.f.year_from||S.f.year_to) parts.push(`${S.f.exclude.year?"排除年份 ":""}${S.f.year_from||"最早"}—${S.f.year_to||"至今"}`);
  const priority={own_team:0,opponent_team:1,opponent_player:2,owner_player:3};
  for(const r of [...S.f.relations].sort((a,b)=>priority[a.rel]-priority[b.rel])){
    const name=labelOf(r.kind,r.id);
    const target=labelOf(r.rel.endsWith("team")?"team":"player",r.target);
    parts.push(r.rel==="own_team"?`${name}效力${target}期间`:r.rel==="owner_player"?`${target}使用${name}`:
      r.kind==="hero"?`${target}的对手使用${name}`:`${name}对战${target}`);
  }
  for(const kind of ["player","team","hero"]){
    const plain=S.f[kind].filter(id=>!S.f.relations.some(r=>(r.kind===kind&&r.id===id)||
      ((r.rel.endsWith("team")?"team":"player")===kind&&r.target===id)));
    if(plain.length)parts.push(`${S.f.exclude[kind]?"排除 ":""}${plain.map(id=>labelOf(kind,id)).join(" / ")}${kind==="player"?"出场":kind==="team"?"参赛":S.f.bp==="ban"?"被禁用":S.f.bp==="pick"?"被选用":"进入 BP"}`);
  }
  if(S.f.position.length)parts.push(`${S.f.exclude.position?"排除 ":""}${S.f.position.join(" / ")}`);
  return parts.join(" · ") || "全部赛事与对局";
}

function updateChips() {
  const box=$("#chipbox"); box.replaceChildren();
  // A team already named in another row's relationship does not need a second "any" row.
  for(const kind of ["player","team","hero"]){
    for(const id of S.f[kind]){
      if(kind==="team" && !S.f.relations.some(r=>r.kind===kind&&r.id===id) &&
        S.f.relations.some(r=>r.rel.endsWith("team")&&r.target===id))continue;
      box.appendChild(conditionRow(kind,id));
    }
  }
  for(const id of S.f.position){
    const chip=document.createElement("button");chip.className="chip position-condition";
    chip.textContent=`${S.f.exclude.position?"排除位置":"位置"} ${id} ×`;chip.setAttribute("aria-label",`移除${id}位置条件`);
    chip.onclick=()=>{S.f.position=S.f.position.filter(v=>v!==id);$$(".dd",$(".filters")).forEach(d=>d.refresh?.());onFilter();};
    box.appendChild(chip);
  }
  const any=FILTER_KEYS.some(k=>S.f[k].length)||S.f.year_from||S.f.year_to;
  $("#clear-query").hidden=!any;
  $("#query-description").textContent=queryDescription();
  $$("[data-view]",$("#query-views")).forEach(b=>{b.classList.toggle("on",b.dataset.view===S.view);b.setAttribute("aria-pressed",String(b.dataset.view===S.view));});
  $("#bp-controls").hidden=S.view!=="hero"&&!S.f.hero.length;
  $("#bp-exclude").hidden=(S.view!=="hero"&&!S.f.hero.length)||S.f.bp==="any";
}

/* 筛选条件变化：回到第 1 页，再刷新表格 */
function onFilter(resetSeg) {
  S.page = 1;
  if (S.f.league.includes("__kpl__")) {
    for (let i=S.f.league.length-1;i>=0;i--) {
      const id=S.f.league[i];
      if (id!=="__kpl__" && !isKplLeague(S.meta.leagues.find(l=>l.league_id===id))) S.f.league.splice(i,1);
    }
    $$(".dd",$(".filters")).forEach(d=>d.refresh?.());
  }
  pruneRelations();
  updateChips();
  if (resetSeg) refreshSegs();
  refreshTable();
}

/* 把两个 seg 的选中态同步回 DOM（详情见 buildFilters 中的调用） */
function refreshSegs() {
  const segs = $$(".seg", $("#advanced-filters"));
  if (segs[0]) $$("button", segs[0]).forEach(b => b.classList.toggle("on", b.dataset.v === S.f.bp));
}

async function renderData() {
  await ensureFilters();
  pruneRelations();
  const app = $("#app");
  if (!$("#frow")) {
    app.innerHTML = `
      <div class="pagehead"><h1>比赛数据</h1></div>
      <div class="query-views" id="query-views" aria-label="查询类型">${[["game","比赛"],["player","选手表现"],["hero","英雄 BP"]].map(([key,name])=>`<button type="button" data-view="${key}" aria-pressed="${S.view===key}">${name}</button>`).join("")}</div>
      <div class="filters query-builder">
        <div class="query-toolbar"><div class="frow" id="frow"></div><details class="query-add"><summary>＋ 添加条件</summary><div class="query-picker" id="condition-picker"></div></details><details class="query-advanced"><summary>更多筛选</summary><div id="advanced-filters"></div></details><button type="button" class="query-clear" id="clear-query">清空</button></div>
        <div class="condition-list" id="chipbox"></div>
      </div>
      <div class="query-results"><p id="query-description"></p><div class="sumbar" id="sumbar"></div><span id="query-status" role="status" aria-live="polite"></span></div>
      <div class="tblwrap" id="tbl"></div>`;
    buildFilters();
    refreshSegs();
    $$("[data-view]",$("#query-views")).forEach(b=>b.onclick=()=>{
      S.view=b.dataset.view;S.sort="date";S.order="desc";onFilter();
    });
    $("#clear-query").onclick=()=>{
      S.f=blankFilters();
      $$(".dd",$(".filters")).forEach(d=>d.refresh?.());
      $$("#frow select").forEach(s=>s.value="");
      $$(".filter-exclude input").forEach(input=>input.checked=false);
      onFilter(true);
    };
  }
  updateChips();
  await refreshTable();
}

let dataRequestId = 0;
async function refreshTable() {
  const version = navigationId;
  try { return await refreshTableResult(); }
  catch (e) {
    if (version !== navigationId || e.name === "AbortError") return;
    const box = $("#tbl");
    if (box) {
      box.innerHTML = `<div class="errbox"><p>${esc(e.message)}</p><button class="retry-btn">重新加载</button></div>`;
      $(".retry-btn",box).onclick = () => refreshTable();
    }
  }
}
async function refreshTableResult() {
  const requestId = ++dataRequestId;
  syncURL();
  const params = { page: S.page, size: S.size, sort: S.sort, order: S.order, view: S.view };
  for (const k of FILTER_KEYS) if (S.f[k].length) params[k] = S.f[k].join(",");
  if ((S.f.hero.length || S.view === "hero") && S.f.bp !== "any") params.bp = S.f.bp;
  if (S.f.year_from) params.year_from = S.f.year_from;
  if (S.f.year_to) params.year_to = S.f.year_to;
  for(const [k,v] of Object.entries(S.f.exclude))if(v)params[`exclude_${k}`]="1";
  if (S.f.relations.length) params.relations = JSON.stringify(S.f.relations);

  $("#query-status").textContent="正在更新…";
  $("#tbl").setAttribute("aria-busy","true");
  let data;
  try { data = await api("/games", params); }
  finally {
    if(requestId===dataRequestId){
      const status=$("#query-status");if(status)status.textContent="";
      $("#tbl")?.removeAttribute("aria-busy");
    }
  }
  if (requestId !== dataRequestId) return;
  mergeHeroes(data.heroes);
  updateChips();

  // 页码越界（例如加条件后还停在第 9 页）→ 退回第 1 页
  if (data.rows.length === 0 && S.page > 1) {
    S.page = 1;
    return refreshTable();
  }
  S.page = data.page;

  const modeName = { game: "局比赛", player: "条选手表现", hero: "条 BP 记录" }[data.mode];
  const pages = Math.max(1, Math.ceil(data.total / S.size));
  $("#sumbar").innerHTML =
    `<b>${fmtNum(data.total)}</b> ${modeName}<span class="sep">·</span>第 ${S.page} / ${pages} 页`;

  renderTable(data);
}

function sortLink(label, col, extra = "") {
  const on = S.sort === col;
  const arrow = on ? (S.order === "asc" ? " ↑" : " ↓") : "";
  return `<th class="${extra}" data-sort="${col}" style="cursor:pointer;${on ? "color:var(--accent2)" : ""}">${esc(label)}${arrow}</th>`;
}

function bpCell(bp) {
  if (!bp || (!bp["1"] && !bp["2"])) return `<span class="tag dim">无 BP</span>`;
  const draw = side => {
    const p = (bp[side]?.pick || []).map(id =>
      `<img loading="lazy" decoding="async" src="${esc(heroOf(id).icon)}" title="${esc(heroOf(id).name)}">`).join("");
    const b = (bp[side]?.ban || []).map(id =>
      `<img loading="lazy" decoding="async" class="ban" src="${esc(heroOf(id).icon)}" title="禁用 ${esc(heroOf(id).name)}">`).join("");
    return `<span class="hlist">${p}${b}</span>`;
  };
  const empty = side => !bp[side] || (!(bp[side].pick || []).length && !(bp[side].ban || []).length);
  return `<span class="bp-stack">${["1", "2"].map(side => `<span class="bp-line"><span class="bp-label">${side}</span>${empty(side) ? '<span class="unknown">未收录</span>' : draw(side)}</span>`).join("")}</span>`;
}

function teamCell(id, name, win) {
  if (!id && !name) return "<span class='tag dim'>—</span>";
  const cls = win === 1 ? "win" : win === 0 ? "lose" : "";
  const link = id && !String(id).startsWith("L:")
    ? `href="#/team/${encodeURIComponent(id)}"` : "";
  const inner = `${link ? `<a ${link}>` : "<span>"}${esc(name)}${link ? "</a>" : "</span>"}`;
  return `<span class="tm ${cls}">${inner}</span>`;
}

function renderTable(data) {
  const box = $("#tbl");
  const rows = data.rows;
  if (!rows.length) {
    box.innerHTML = `<div class="empty2">没有匹配的局。放宽筛选条件试试。</div>`;
    return;
  }
  let head, body;

  if (data.mode === "game") {
    head = `<tr>
      ${sortLink("日期", "date")}
      <th>赛事</th><th>对阵（胜方高亮）</th>
      ${sortLink("时长", "duration", "num")}
      <th>游戏内MVP</th><th>BP（左 / 右，灰=禁用）</th><th></th></tr>`;
    body = rows.map(r => {
      const w1 = knownResult(r) ? (r.winner_camp === 1 ? 1 : 0) : "", w2 = knownResult(r) ? (r.winner_camp === 2 ? 1 : 0) : "";
      return `<tr>
        <td class="mono">${esc(r.date)}</td>
        <td><a class="event-name-link" href="#/league/${encodeURIComponent(r.league_id || "")}">${eventMarkFor(r.league_id,r.league_name)}${esc(r.league_name)}</a>${stageCN(r.stage) ? `<span class="tag dim">${esc(stageCN(r.stage))}</span>` : ""}</td>
        <td>${teamCell(r.team1_id, r.team1_name, w1)}<span class="vs">vs</span>${teamCell(r.team2_id, r.team2_name, w2)}</td>
        <td class="num mono">${fmtDur(r.duration_sec)}</td>
        <td>${r.mvp ? `<span class="badge mvp" title="游戏结算标记，不代表赛事官方评选">游戏内MVP</span> ${esc(r.mvp.name)} <span class="tag">${esc(r.mvp.hero)}</span>` : "<span class='tag dim'>—</span>"}</td>
        <td class="bpcol">${bpCell(r.bp)}</td>
        <td><a href="#/game/${encodeURIComponent(r.game_id)}">详情</a></td>
      </tr>`;
    }).join("");
  } else if (data.mode === "player") {
    head = `<tr>
      ${sortLink("日期", "date")}
      <th>赛事</th><th>对阵</th><th>选手</th><th>英雄</th><th>位置</th>
      <th class="num">K/D/A</th><th class="num">KDA</th><th class="num">伤害占比</th>
      <th class="num">经济</th><th class="num">参团</th><th></th></tr>`;
    body = rows.map(r => {
      const win = (r.camp === 1 && r.winner_camp === 1) || (r.camp === 2 && r.winner_camp === 2);
      const h = heroOf(r.hero_id);
      return `<tr>
        <td class="mono">${esc(r.date)}</td>
        <td><span class="event-name-link">${eventMarkFor(r.league_id,r.league_name)}${esc(r.league_name)}</span></td>
        <td>${teamCell(r.team1_id, r.team1_name)}<span class="vs">vs</span>${teamCell(r.team2_id, r.team2_name)}</td>
        <td>${r.player_key ? `<a href="#/player/${encodeURIComponent(r.player_key)}">${esc(r.player_name)}</a>` : esc(r.player_name)}
            ${r.is_mvp ? `<span class="badge mvp" title="游戏结算标记，不代表赛事官方评选">游戏内MVP</span>` : ""}</td>
        <td><img loading="lazy" decoding="async" class="hico" src="${esc(h.icon)}">${esc(h.name)}</td>
        <td>${r.position_desc ? `<span class="tag">${esc(r.position_desc)}</span>` : "<span class='tag dim'>—</span>"}</td>
        <td class="num mono">${fmtKDA(r)}</td>
        <td class="num mono ${r.kda == null || !knownResult(r) ? "unknown" : win ? "wr hi" : "wr lo"}">${r.kda == null ? "—" : r.kda}</td>
        <td class="num mono">${fmtPct(r.hurt_to_hero_total_rate)}</td>
        <td class="num mono">${fmtGold(r.gold)}</td>
        <td class="num mono">${fmtPct(r.participation_rate)}</td>
        <td><a href="#/game/${encodeURIComponent(r.game_id)}">详情</a></td>
      </tr>`;
    }).join("");
  } else {
    head = `<tr>
      ${sortLink("日期", "date")}
      <th>赛事</th><th>对阵</th><th>英雄</th><th>性质</th><th>使用者</th>
      <th class="num">KDA</th><th>结果</th><th></th></tr>`;
    body = rows.map(r => {
      const h = heroOf(r.hero_id);
      const win = (r.camp === 1 && r.winner_camp === 1) || (r.camp === 2 && r.winner_camp === 2);
      return `<tr>
        <td class="mono">${esc(r.date)}</td>
        <td><span class="event-name-link">${eventMarkFor(r.league_id,r.league_name)}${esc(r.league_name)}</span></td>
        <td>${teamCell(r.team1_id, r.team1_name)}<span class="vs">vs</span>${teamCell(r.team2_id, r.team2_name)}</td>
        <td><img loading="lazy" decoding="async" class="hico" src="${esc(h.icon)}">${esc(h.name)}</td>
        <td>${r.is_ban ? '<span class="badge ban">禁用</span>' : '<span class="badge pick">出场</span>'}</td>
        <td>${r.user_name ? esc(r.user_name) : "<span class='tag dim'>—</span>"}</td>
        <td class="num mono">${r.kda == null ? "—" : r.kda}</td>
        <td>${r.is_ban ? "—" : resultCell(r, win)}</td>
        <td><a href="#/game/${encodeURIComponent(r.game_id)}">详情</a></td>
      </tr>`;
    }).join("");
  }

  setScrollableTableHTML(box, `<table><thead>${head}</thead><tbody>${body}</tbody></table>
    ${pagerBar(data.total, S.size, S.page, [25, 50, 100, 200])}`);

  $$("th[data-sort]", box).forEach(th => th.onclick = () => {
    const c = th.dataset.sort;
    if (S.sort === c) S.order = S.order === "desc" ? "asc" : "desc";
    else { S.sort = c; S.order = "desc"; }
    S.page = 1;
    refreshTable();
  });
  wirePager(box, data.total, S.size, S.page,
    n => { S.page = n; refreshTable(); window.scrollTo({ top: 0, behavior: "smooth" }); },
    n => { S.size = n; S.page = 1; refreshTable(); });
}

/* ------------------------------------------------------------------ 战队 */

const T = { q: "", page: 1 };

async function renderTeams() {
  if (!$("#qbox")) {
    $("#app").innerHTML = `
      <div class="pagehead"><h1>战队档案</h1><span class="hint" id="tcount"></span></div>
      <div class="searchbar">
        <input id="qbox" placeholder="搜索战队名称或缩写…" aria-label="搜索战队">
        <span class="count" id="thint"></span>
      </div>
      <div id="tblbox"></div>`;
    let timer;
    $("#qbox").oninput = e => {
      clearTimeout(timer);
      const v = e.target.value;
      timer = deferOnPage(() => loadTeams(v.trim(), 1), 220);
    };
  }
  $("#qbox").value = T.q;
  await loadTeams(T.q, T.page);
}

let teamsRequestId = 0;
async function loadTeams(q, page) {
  const version = navigationId;
  try { return await loadTeamsResult(q, page); }
  catch (e) {
    if (version !== navigationId || e.name === "AbortError") return;
    const box = $("#tblbox");
    if (box) {
      box.innerHTML = `<div class="errbox"><p>${esc(e.message)}</p><button class="retry-btn">重新加载</button></div>`;
      $(".retry-btn",box).onclick = () => loadTeams(q, page);
    }
  }
}
async function loadTeamsResult(q, page) {
  const requestId = ++teamsRequestId;
  T.q = q; T.page = page;
  const size = 50;
  const d = await api("/teams", { q, page, size });
  if (requestId !== teamsRequestId) return;
  $("#tcount").textContent = `共 ${d.total} 支 · 官方 / Liquipedia / 玩加`;
  $("#thint").textContent = q ? `匹配 ${d.total} 支` : "";
  const box = $("#tblbox");
  if (!d.rows.length) {
    box.innerHTML = `<div class="tblwrap"><div class="empty2">没有匹配的战队。</div></div>`;
    return;
  }
  const rows = d.rows.map(t => {
    const wr = t.known_games ? (100 * t.wins / t.known_games).toFixed(0) : null;
    return `<tr>
      <td><a href="#/team/${encodeURIComponent(t.team_id)}" class="tm">${t.icon ? `<img loading="lazy" decoding="async" src="${esc(t.icon)}">` : ""}<span>${esc(t.team_name)}</span></a></td>
      <td>${t.abbr ? `<span class="tag">${esc(t.abbr)}</span>` : "<span class='tag dim'>—</span>"}</td>
      <td class="num mono">${t.games}</td>
      <td class="num mono">${t.known_games ? t.wins : "—"}</td>
      <td class="num wr ${wr == null ? "unknown" : wr >= 50 ? "hi" : "lo"}">${wr == null ? "—" : wr + "%"}</td>
      <td style="width:130px"><span class="bar" style="width:120px"><i style="width:${wr || 0}%"></i></span></td>
    </tr>`;
  }).join("");
  setScrollableTableHTML(box, `<div class="tblwrap"><table>
      <thead><tr><th>战队</th><th>缩写</th><th class="num">局数</th>
      <th class="num">胜</th><th class="num">胜率</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table>${pagerBar(d.total, size, page)}</div>`);
  wirePager(box, d.total, size, page, n => loadTeams(q, n));
}

async function renderTeam(id) {
  const d = await api("/team", { id });
  if (d.error) return $("#app").innerHTML = `<div class="empty2">未找到战队</div>`;
  const t = d.team, a = d.agg;
  const currentName = d.names?.find(n => n.segment === "official" && !n.to_date)?.alias || t.team_name;
  id = t.team_id;
  const wr = a.known_games ? (100 * a.wins / a.known_games).toFixed(1) : null;
  const hmax = Math.max(1, ...d.heroes.map(h => h.n));
  const totalPicks = d.heroes.reduce((n,h) => n + h.n, 0);
  const champions = (d.by_season || []).filter(y => y.placement === "冠军").map(y => {
    const event = S.leagueCatalog.find(l => String(l.league_id) === String(y.league_id));
    const year = Number(event?.year || y.d0?.slice(0,4) || y.name.match(/20\d{2}/)?.[0]);
    return {league_id:y.league_id, name:y.name, year,
      team_name:event?.champion?.name || currentName, ...eventTrophy(y.name, year)};
  });
  const eras = (d.names || []).map(n => {
    const dates = [n.from_date?.slice(0,7), n.to_date ? n.to_date.slice(0,7) : "至今"].filter(Boolean).join(" — ");
    const icon = n.icon ? `<img loading="lazy" decoding="async" src="${esc(n.icon)}" alt="${esc(n.alias)}队徽">` : `<span class="team-era-placeholder">${esc((n.alias || "?").slice(0,1))}</span>`;
    return `<div class="team-era">${icon}<span><b>${esc(n.alias)}</b><small>${esc(dates || (n.segment === "liquipedia" ? "Liquipedia 历史名称" : "历史名称"))}</small></span></div>`;
  }).join("");
  $("#app").innerHTML = `
    <div class="crumb"><a href="#/teams">战队档案</a> / ${esc(currentName)}</div>
    <div class="team-overview">
      <div class="pagehead entity-head team-profile-head">
        <span class="entity-avatar team-entity-avatar">${t.icon ? `<img loading="lazy" decoding="async" src="${esc(t.icon)}" alt="${esc(currentName)}">` : esc((t.abbr || currentName || "?").slice(0,2))}</span>
        <div class="team-profile-info"><h1>${esc(currentName)}</h1>
          ${t.abbr ? `<span class="hint">${esc(t.abbr)}</span>` : ""}
          <a class="entity-action" href="#/data?team=${encodeURIComponent(t.team_id)}">查看全部比赛 ↗</a>
        </div>
      </div>
      <div class="grid g4 team-kpis">
        <div class="kpi"><div class="v">${fmtNum(a.games || 0)}</div><div class="l">总对局</div></div>
        <div class="kpi"><div class="v">${a.known_games ? fmtNum(a.wins) : "—"}</div><div class="l">已收录胜场</div></div>
        <div class="kpi"><div class="v wr ${wr == null ? "unknown" : wr >= 50 ? "hi" : "lo"}">${wr == null ? "—" : wr + "%"}</div><div class="l">胜率 · 已知胜负 ${a.known_games} 局</div></div>
        <div class="kpi"><div class="v">${d.names.length}</div><div class="l">历史名称</div></div>
      </div>
    </div>
    ${playerHonours({champions}, "战队荣誉")}
    ${eras ? `<section class="card team-history"><h2>战队名历史<span class="more">按时间顺序</span></h2><div class="team-history-line">${eras}</div></section>` : ""}
    <div class="grid g2 team-detail-columns">
      <div class="card"><h2>参加赛事<span class="more">${d.by_season.length} 项赛事</span></h2><div class="profile-scroll" tabindex="0" aria-label="参加赛事列表，可上下滚动">
        ${(d.by_season || []).slice().reverse().map(y => `<div class="player-season-row team-season-row"><div class="player-season-name"><a href="#/league/${encodeURIComponent(y.league_id)}">${esc(y.name || y.league_id)}</a>${y.placement ? `<span class="placement placement-${({冠军:"gold",亚军:"silver",季军:"bronze",四强:"four"})[y.placement]}">${esc(y.placement)}</span>` : ""}</div>
          <div class="player-season-detail"><span class="season-stats">${y.n} 局 <span>·</span> ${y.known_games ? `${y.w} 胜 · ${rateText(y.w, y.known_games)}` : "胜负未完整收录"}</span>
          </div></div>`).join("") || "<div class='empty2'>未收录相关记录</div>"}
      </div></div>
      <div class="card"><h2>常用英雄<span class="more">局数 / 占比</span></h2><div class="profile-scroll" tabindex="0" aria-label="常用英雄列表，可上下滚动">
        ${d.heroes.map(h => `<div class="kv team-hero-row"><span class="k heroflex"><img loading="lazy" decoding="async" class="hico" src="${esc(h.hero_icon)}" alt="">${esc(h.hero_name)}</span>
          <span class="barcell"><span class="bar" style="width:76px"><i style="width:${100 * h.n / hmax}%"></i></span><span class="lbl">${h.n} <small>· ${totalPicks ? (100 * h.n / totalPicks).toFixed(1) : "0.0"}%</small></span></span></div>`).join("") || "<div class='empty2'>该源未收录本局 BP</div>"}
      </div></div>
    </div>
    ${d.roster && d.roster.length ? `<div class="card"><h2>队内选手<span class="more">按出场局数</span></h2>
      <table><thead><tr><th>选手</th><th>主位置</th><th class="num">出场局</th><th class="num">胜</th><th class="num">胜率</th></tr></thead>
      <tbody>${d.roster.map(p => `<tr>
        <td><a class="player-row-link" href="#/player/${encodeURIComponent(p.player_key)}">${playerAvatar(p.avatar_url,p.player_name)}<span>${esc(p.player_name)}</span></a></td>
        <td>${p.main_role ? `<span class="tag">${esc(p.main_role)}</span>` : "<span class='tag dim'>—</span>"}</td>
        <td class="num mono">${p.n}</td><td class="num mono">${p.known_games ? p.w : "—"}</td>
        <td class="num">${rateText(p.w, p.known_games)}</td></tr>`).join("")}</tbody></table></div>` : ""}
    <div class="card"><h2>最近比赛<span class="more"><a href="#/data?team=${encodeURIComponent(t.team_id)}">全部 →</a></span></h2>
      <table><thead><tr><th>日期</th><th>赛事</th><th>对阵</th><th>结果</th><th class="num">时长</th><th></th></tr></thead>
      <tbody>${d.recent.map(r => {
        const ids = d.team_ids || [id];
        const w = (r.winner_camp === 1 && ids.includes(r.team1_id)) || (r.winner_camp === 2 && ids.includes(r.team2_id));
        return `<tr><td class="mono">${esc(r.date)}</td><td><span class="event-name-link">${eventMarkFor(r.league_id,r.league_name)}${esc(r.league_name)}</span></td>
          <td>${esc(r.team1_name)}<span class="vs">vs</span>${esc(r.team2_name)}</td>
          <td>${resultCell(r, w)}</td>
          <td class="num mono">${fmtDur(r.duration_sec)}</td>
          <td><a href="#/game/${encodeURIComponent(r.game_id)}">详情</a></td></tr>`;
      }).join("")}</tbody></table></div>`;
  wireHonourTooltips();
}

/* ------------------------------------------------------------------ 选手 */

const P = { q: "", page: 1 };

async function renderPlayers() {
  if (!$("#qbox")) {
    $("#app").innerHTML = `
      <div class="pagehead"><h1>选手档案</h1><span class="hint" id="tcount"></span></div>
      <div class="searchbar">
        <input id="qbox" placeholder="搜索选手昵称、姓名或历史别名…" aria-label="搜索选手">
        <span class="count" id="thint"></span>
      </div>
      <div id="tblbox"></div>`;
    let timer;
    $("#qbox").oninput = e => {
      clearTimeout(timer);
      const v = e.target.value;
      timer = deferOnPage(() => loadPlayers(v.trim(), 1), 220);
    };
  }
  $("#qbox").value = P.q;
  await loadPlayers(P.q, P.page);
}

let playersRequestId = 0;
async function loadPlayers(q, page) {
  const version = navigationId;
  try { return await loadPlayersResult(q, page); }
  catch (e) {
    if (version !== navigationId || e.name === "AbortError") return;
    const box = $("#tblbox");
    if (box) {
      box.innerHTML = `<div class="errbox"><p>${esc(e.message)}</p><button class="retry-btn">重新加载</button></div>`;
      $(".retry-btn",box).onclick = () => loadPlayers(q, page);
    }
  }
}
async function loadPlayersResult(q, page) {
  const requestId = ++playersRequestId;
  P.q = q; P.page = page;
  const size = 60;
  const lookup = q.trim() === "老帅" ? "LaoShuai" : q;
  const d = await api("/players", { q: lookup, page, size });
  if (requestId !== playersRequestId) return;
  $("#tcount").textContent = `共 ${d.total} 人 · 出场局数排序`;
  $("#thint").textContent = q ? `匹配 ${d.total} 人` : "";
  const box = $("#tblbox");
  if (!d.rows.length) {
    box.innerHTML = `<div class="tblwrap"><div class="empty2">没有匹配的选手。</div></div>`;
    return;
  }
  const rows = d.rows.map(raw => { const p = presentPlayer(raw); return `<tr>
      <td><a class="player-row-link" href="#/player/${encodeURIComponent(p.player_key)}">${playerAvatar(p.avatar_url,p.current_name)}<span>${esc(p.current_name)}</span></a>
          ${p.real_name ? `<span class="tag dim">${esc(p.real_name)}</span>` : ""}</td>
      <td>${p.main_role ? `<span class="tag">${esc(p.main_role)}</span>` : "<span class='tag dim'>—</span>"}</td>
      <td>${p.team_id ? `<a class="tm" href="#/team/${encodeURIComponent(p.team_id)}"><span>${esc(p.team_name)}</span></a>`
                       : "<span class='tag dim'>—</span>"}</td>
      <td class="num mono">${p.seasons || "—"}</td>
      <td class="num mono">${fmtNum(p.games)}</td>
      <td class="num mono">${fmtNum(p.mvps)}</td>
    </tr>`; }).join("");
  setScrollableTableHTML(box, `<div class="tblwrap"><table>
      <thead><tr><th>选手</th><th>主位置</th><th>队伍</th><th class="num">参赛赛事</th>
      <th class="num">出场局</th><th class="num">游戏内MVP</th></tr></thead>
      <tbody>${rows}</tbody></table>${pagerBar(d.total, size, page)}</div>`);
  wirePager(box, d.total, size, page, n => loadPlayers(q, n));
}

const trophyCrops = {
  "silver-dragon": "10 12 540 510",
  "champion-cup": "565 90 430 395",
  "gold-phoenix": "1090 0 390 530",
  "ice-phoenix": "100 560 405 460",
  "world-phoenix": "600 495 370 515"
};

function trophyImage(kind, name) {
  if (kind === "holy-dragon") return `<img class="honour-trophy" loading="lazy" decoding="async" src="/assets/honours/holy-dragon.png" alt="${esc(name)}">`;
  const crop = trophyCrops[kind];
  return crop ? `<svg class="honour-trophy" viewBox="${crop}" role="img" aria-label="${esc(name)}" preserveAspectRatio="xMidYMax meet"><image href="/assets/honours/trophy-atlas.png" width="1536" height="1024"/></svg>` : "";
}

const fmvpSkinIcons = {
  "冠军飞将": "/assets/honours/skins/154-6.jpg",
  "久胜战神": "/assets/honours/skins/182-4.jpg",
  "猫影幻舞": "/assets/honours/skins/141-6.jpg",
  "云鹰飞将": "/assets/honours/skins/522-3.jpg",
  "炽阳神光": "/assets/honours/skins/531-3.jpg",
  "游龙清影": "/assets/honours/skins/523-4.jpg",
  "无双飞将": "/assets/honours/skins/518-4.jpg",
  "怒海麟威": "/assets/honours/skins/123-8.jpg",
  "灼幽烈阳": "/assets/honours/skins/187-4.jpg",
  "逐花归海": "/assets/honours/skins/528-5.jpg",
  "祥瑞亨通": "/assets/honours/skins/502-8.jpg",
  "云诺千山": "/assets/honours/skins/199-9.jpg",
  "长夜焕生": {
    "src": "/assets/honours/skins/wangzhaojun-poster.jpg",
    "viewBox": "260 20 225 225"
  },
  "意贯长戈": {
    "src": "/assets/honours/skins/dasiming-poster.jpg",
    "viewBox": "290 15 235 235"
  }
};

function selectionRank(award) {
  return award.rank === 1 ? "最佳一阵" : award.rank === 2 ? "最佳二阵" : "常规赛最佳阵容";
}

function annualSelectionPosition(position) {
  if (!position) return "";
  const role = /^(双边路|边路|上路|下路)$/.test(position) ? "边路" : position;
  return `最佳${role}`;
}

function honourTarget(h) {
  return h.league_id ? `href="#/league/${encodeURIComponent(h.league_id)}"`
    : `href="${esc(h.sources?.[0] || "#/leagues")}" target="_blank" rel="noopener noreferrer"`;
}

function honourTooltip(h, award, id, detail = "") {
  const identity = [h.team_name, h.player_name].filter(Boolean).join(".");
  return `<span class="honour-tip" role="tooltip" id="${id}"><b>${esc(h.name)}</b><span>${esc(award)}${h.position ? ` · ${esc(h.position)}` : ""}</span>${identity ? `<span>${esc(identity)}</span>` : ""}${detail ? `<span>${esc(detail)}</span>` : ""}</span>`;
}

function eventTrophy(name, year) {
  const [trophy, trophy_name] = /年度/.test(name) ? ["holy-dragon", "圣龙杯"]
    : /冬季|挑战者/.test(name) ? ["ice-phoenix", "冰凤凰杯"]
    : /KPL|King Pro League/.test(name) ? ["silver-dragon", "银龙杯"]
    : year >= 2022 ? ["world-phoenix", "世界冠军杯"]
    : year >= 2018 ? ["gold-phoenix", "金凤凰杯"] : ["champion-cup", "王者冠军杯"];
  return {trophy, trophy_name};
}

function playerHonours(honours = {}, title = "生涯荣誉") {
  const groups = [
    ["champions", "冠军", "冠军", "champion"],
    ["fmvp", "总决赛 FMVP", "FMVP", "fmvp"],
    ["annual_best", "年度最佳选手", "年度最佳选手", "annual-best"]
  ].filter(([key]) => honours[key]?.length);
  const primary = groups.map(([key,label,award,kind]) => {
    const items = honours[key];
    return `<div class="honour-group" data-honour-tier="primary" data-award-kind="${key}"><div class="honour-group-title">${label}<strong>${items.length}</strong></div><div class="honour-items">${items.map((h,i) => {
      const skin = h.skin;
      const detail = skin ? `${skin.hero} · ${skin.skin || "已选英雄，皮肤待公布"}` : "";
      const skinIcon = skin?.skin ? fmvpSkinIcons[skin.skin] : h.hero_icon;
      const skinVisual = skinIcon && (typeof skinIcon === "string"
        ? `<img class="honour-hero" loading="lazy" decoding="async" src="${esc(skinIcon)}" alt="${esc(detail || skin?.hero)}">`
        : `<svg class="honour-hero" viewBox="${esc(skinIcon.viewBox)}" role="img" aria-label="${esc(detail)}"><image href="${esc(skinIcon.src)}" width="1024" height="472"/></svg>`);
      const tip = [h.name, award, h.team_name, h.player_name, detail].filter(Boolean).join(" · ");
      const visual = key === "champions" ? trophyImage(h.trophy, h.trophy_name)
        : key === "fmvp" && skinVisual ? skinVisual
        : key === "annual_best" ? `<img class="honour-annual-trophy" src="/assets/honours/annual-best.png" alt="年度最佳选手奖杯" loading="lazy" decoding="async">`
        : `<span class="honour-award-mark" aria-hidden="true">FMVP<small>FINALS</small></span>`;
      const id = `honour-${key}-${i}`;
      return `<a class="honour-item honour-${kind}" ${honourTarget(h)} aria-label="${esc(tip)}" aria-describedby="${id}">
        ${visual}<span class="honour-year">${esc(String(h.year || h.name.match(/20\d{2}/)?.[0] || ""))}</span>
        ${honourTooltip(h, award, id, detail)}</a>`;
    }).join("")}</div></div>`;
  }).join("");
  const secondaryHonours = {...honours, annual_selection: [
    ...(honours.annual_selection || []), ...(honours.legacy_annual_selection || [])
  ].sort((a,b) => b.year - a.year)};
  const secondary = [
    ["regular_mvp", "常规赛 MVP", "常规赛最佳选手"],
    ["annual_selection", "年度最佳阵容", "年度最佳阵容"]
  ].filter(([key]) => secondaryHonours[key]?.length).map(([key, label, award]) => `
    <div class="honour-secondary-group" data-honour-tier="secondary" data-award-kind="${key}">
      <span class="honour-secondary-label">${label}<b>${secondaryHonours[key].length}</b></span>
      <div class="honour-secondary-items">${secondaryHonours[key].map((h, i) => {
        const id = `honour-${key}-${i}`;
        const year = h.year || h.name.match(/20\d{2}/)?.[0] || "";
        const position = annualSelectionPosition(h.position);
        const stamp = key === "regular_mvp" ? `${year}${h.name.includes("春") ? " 春" : h.name.includes("夏") ? " 夏" : h.name.includes("秋") ? " 秋" : ""}` : `${year}${position ? ` · ${position}` : ""}`;
        const display = key === "regular_mvp" ? h : {...h, position};
        return `<a class="honour-item honour-secondary-item ${key === "regular_mvp" ? "secondary-mvp" : ""}" ${honourTarget(h)} aria-label="${esc([h.name, award, display.position, h.team_name, h.player_name].filter(Boolean).join(" · "))}" aria-describedby="${id}"><span class="secondary-award-symbol" aria-hidden="true">${key === "regular_mvp" ? "MVP" : "◆"}</span><span>${esc(stamp)}</span>${honourTooltip(display, award, id)}</a>`;
      }).join("")}</div>
    </div>`).join("");
  return primary || secondary ? `<section class="card player-honours"><h2>${esc(title)}</h2>${primary ? `<div class="honour-groups">${primary}</div>` : ""}${secondary ? `<div class="honour-secondary">${secondary}</div>` : ""}</section>` : "";
}

function playerSelections(honours = {}) {
  const items = honours.season_selection || [];
  if (!items.length) return "";
  const rows = list => list.map(h => `<div class="selection-row">
    <a class="selection-event" href="#/league/${encodeURIComponent(h.league_id)}">${esc(h.name)}</a>
    <span class="selection-rank rank-${h.rank}">${selectionRank(h)}</span>
    <span class="selection-position">${esc(h.position)}</span>
    <span class="selection-identity">${h.team_icon ? `<img loading="lazy" decoding="async" src="${esc(h.team_icon)}" alt="">` : ""}${h.team_id ? `<a href="#/team/${encodeURIComponent(h.team_id)}">${esc(h.team_name)}</a>` : esc(h.team_name)}<span class="selection-nickname">${esc(h.player_name)}</span></span>
  </div>`).join("");
  return `<section class="card player-selections"><h2>最佳阵容</h2>
    <div class="selection-list">
      <div class="selection-row selection-header"><span>赛事</span><span>入选阵容</span><span>分路</span><span>获奖时身份</span></div>
      ${rows(items.slice(0, 6))}
      ${items.length > 6 ? `<details class="selection-more"><summary>查看其余 ${items.length - 6} 次入选</summary>${rows(items.slice(6))}</details>` : ""}
    </div></section>`;
}

let honourTooltipAnchor = null;
let honourTooltipReposition = null;
function hideHonourTooltip() {
  document.getElementById("honour-tooltip-layer")?.classList.remove("is-visible");
  honourTooltipAnchor = null;
  honourTooltipReposition = null;
}

function wireHonourTooltips() {
  hideHonourTooltip();
  let layer = document.getElementById("honour-tooltip-layer");
  if (!layer) {
    layer = document.createElement("span");
    layer.id = "honour-tooltip-layer";
    layer.className = "honour-tip";
    layer.setAttribute("role", "tooltip");
    document.body.appendChild(layer);
    // Keep viewport coordinates outside cards that establish a backdrop-filter containing block.
    window.addEventListener("scroll", () => {
      if (honourTooltipAnchor && document.activeElement === honourTooltipAnchor) honourTooltipReposition?.();
      else hideHonourTooltip();
    }, true);
    window.addEventListener("resize", hideHonourTooltip);
    document.addEventListener("keydown", e => { if (e.key === "Escape") hideHonourTooltip(); });
  }
  $$(".honour-item").forEach(item => {
    const source = $(".honour-tip", item);
    if (!source) return;
    item.setAttribute("aria-describedby", layer.id);
    const show = () => {
      honourTooltipAnchor = item;
      honourTooltipReposition = show;
      layer.innerHTML = source.innerHTML;
      layer.style.width = `${Math.min(window.innerWidth <= 700 ? 220 : 280, window.innerWidth - 32)}px`;
      layer.classList.add("is-visible");
      const visual = item.querySelector(".honour-trophy, .honour-hero, .honour-award-mark, .honour-annual-trophy") || item;
      const box = visual.getBoundingClientRect();
      const {width, height} = layer.getBoundingClientRect();
      layer.style.left = `${Math.max(16, Math.min(box.left + (box.width - width) / 2, window.innerWidth - width - 16))}px`;
      const top = box.top >= height + 20 ? box.top - height - 8 : box.bottom + 8;
      layer.style.top = `${Math.max(12, Math.min(top, window.innerHeight - height - 12))}px`;
    };
    item.addEventListener("pointerenter", show);
    item.addEventListener("focus", show);
    item.addEventListener("pointerleave", () => {
      if (honourTooltipAnchor === item && document.activeElement !== item) hideHonourTooltip();
    });
    item.addEventListener("blur", () => {
      if (honourTooltipAnchor === item && !item.matches(":hover")) hideHonourTooltip();
    });
  });
}

async function renderPlayer(key) {
  const [d] = await Promise.all([api("/player", { id: key }), ensureHeroes()]);
  if (d.error) return $("#app").innerHTML = `<div class="empty2">未找到选手</div>`;
  const u = presentPlayer(d.player), a = d.agg;
  const archive = a.games ? "" : `<div class="notice">该档案未收录逐局出场记录，不代表未参赛。以下仅展示已收录的个人资料与赛事名单。</div>`;
  const history = !a.games && d.history?.length ? `<div class="card"><h2>赛事名单记录</h2>
    <div class="table-scroll"><table><thead><tr><th>赛事</th><th>战队</th><th>名单身份 / 位置</th></tr></thead>
    <tbody>${d.history.map(h => `<tr><td>${h.league_id ? `<a href="#/league/${encodeURIComponent(h.league_id)}">${esc(h.season_cn || h.league_id)}</a>` : esc(h.season_cn)}</td>
      <td>${h.team_id ? `<a href="#/team/${encodeURIComponent(h.team_id)}">${esc(h.team_name)}</a>` : esc(h.team_name)}</td>
      <td>${esc(roleCN(h.position)) || "—"}</td></tr>`).join("")}</tbody></table></div></div>` : "";
  const hmax = Math.max(1, ...d.heroes.map(h => h.n));
  $("#app").innerHTML = `
    <div class="crumb"><a href="#/players">选手档案</a> / ${esc(u.current_name)}</div>
    <div class="player-overview">
      <div class="pagehead entity-head player-profile-head">
        <span class="entity-avatar player-entity-avatar">${playerAvatar(u.avatar_url,u.current_name)}</span>
        <div class="player-profile-info">
          <h1>${esc(u.current_name)}</h1>
          ${[u.real_name, u.display_roles].filter(Boolean).length ? `<span class="hint">${[u.real_name, u.display_roles].filter(Boolean).map(esc).join(" · ")}</span>` : ""}
          <a class="entity-action" href="#/data?player=${encodeURIComponent(key)}">查看全部出场 ↗</a>
        </div>
      </div>
      <div class="grid g4 player-kpis">
      <div class="kpi"><div class="v">${a.games ? fmtNum(a.games) : "—"}</div><div class="l">已收录出场局数</div></div>
      <div class="kpi"><div class="v">${a.kda ?? "—"}</div><div class="l">KDA · 技术统计 ${a.stat_games} 局</div></div>
      <div class="kpi"><div class="v">${fmtNum(a.mvps)}</div><div class="l">游戏内MVP · 官方局数据 ${a.mvp_games} 局</div></div>
      <div class="kpi"><div class="v">${fmtNum(a.kpl_kills)}</div><div class="l">KPL赛场累计人头</div></div>
      </div>
    </div>
    ${archive}
    ${playerHonours(d.honours)}
    <section class="card player-teams"><h2>效力队伍<span class="more">按出场时间</span></h2><div class="team-timeline">
      ${(d.team_timeline || []).map(t => `<a class="team-spell" href="#/team/${encodeURIComponent(t.team_id)}" title="${esc(t.names.map(n=>n.name).join(" → "))} · ${esc(t.start)} 至 ${esc(t.end)} · ${fmtNum(t.games)} 局">
        <span class="team-spell-names">${t.names.map(n => `<span class="team-spell-name">${n.icon ? `<img loading="lazy" decoding="async" src="${esc(n.icon)}" alt="">` : `<span class="team-icon-placeholder">${esc(n.name.slice(0,1))}</span>`}<b>${esc(n.name)}</b></span>`).join('<span class="team-name-arrow">→</span>')}</span>
        <small>${esc(t.start.slice(0,7))} — ${esc(t.end.slice(0,7))}</small>
      </a>`).join("") || "<div class='empty2'>未收录相关记录</div>"}
    </div></section>
    ${playerSelections(d.honours)}
    <div class="grid g2 player-detail-columns">
      <div class="card"><h2>参加赛事<span class="more">${d.by_season.length} 项赛事</span></h2><div class="profile-scroll" tabindex="0" aria-label="参加赛事列表，可上下滚动">
        ${(d.by_season || []).slice().reverse().map(s => `<div class="player-season-row"><div class="player-season-name">
          <a href="#/league/${encodeURIComponent(s.league_id)}">${esc(s.name || s.league_id)}</a>
          ${s.placement ? `<span class="placement placement-${({冠军:"gold",亚军:"silver",季军:"bronze",四强:"four"})[s.placement]}">${esc(s.placement)}</span>` : ""}</div>
          <div class="player-season-detail"><span class="season-team">${s.team_icon ? `<img loading="lazy" decoding="async" src="${esc(s.team_icon)}" alt="">` : ""}${esc(s.team_name)}</span>
          <span class="season-stats">${s.n} 局 <span>·</span> KDA ${nz(s.kda)} <span>·</span> 游戏内MVP ${nz(s.mvps)}</span></div></div>`).join("")
        || "<div class='empty2'>未收录相关记录</div>"}
      </div></div>
      <div class="card"><h2>常用英雄<span class="more">局数 / 胜率</span></h2><div class="profile-scroll" tabindex="0" aria-label="常用英雄列表，可上下滚动">
        ${d.heroes.map(h => `<div class="kv"><span class="k heroflex">
          <img loading="lazy" decoding="async" class="hico" src="${esc(h.hero_icon)}">${esc(h.hero_name)}</span>
          <span class="barcell"><span class="bar" style="width:60px"><i style="width:${100 * h.n / hmax}%"></i></span>
          <span class="lbl">${h.n} 局 · ${rateText(h.w, h.known_games)}</span></span></div>`).join("") || "<div class='empty2'>未收录相关记录</div>"}
      </div></div>
    </div>
    ${history}
    <div class="card"><h2>最近出场<span class="more">最近 30 场</span></h2>
      <table><thead><tr><th>日期</th><th>赛事</th><th>对阵</th><th>英雄</th><th>位置</th>
        <th class="num">K/D/A</th><th class="num">KDA</th><th>结果</th><th></th></tr></thead>
      <tbody>${d.recent.map(r => {
        const w = (r.camp === 1 && r.winner_camp === 1) || (r.camp === 2 && r.winner_camp === 2);
        const h = heroOf(r.hero_id);
        return `<tr><td class="mono">${esc(r.date)}</td><td><span class="event-name-link">${eventMarkFor(r.league_id,r.league_name)}${esc(r.league_name)}</span></td>
          <td>${esc(r.team1_name)}<span class="vs">vs</span>${esc(r.team2_name)}</td>
          <td><span class="heroflex"><img loading="lazy" decoding="async" class="hico" src="${esc(h.icon)}">${esc(r.hero_name || h.name)}</span></td>
          <td>${r.position_desc ? `<span class="tag">${esc(r.position_desc)}</span>` : "<span class='tag dim'>—</span>"}</td>
          <td class="num mono">${fmtKDA(r)}</td>
          <td class="num mono">${r.kda == null ? "—" : r.kda}</td>
          <td>${resultCell(r, w)}</td>
          <td><a href="#/game/${encodeURIComponent(r.game_id)}">详情</a></td></tr>`;
      }).join("")}</tbody></table></div>`;
  wireHonourTooltips();
}

/* ------------------------------------------------------------------ 英雄 */

async function renderHeroes() {
  await ensureHeroes();
  if (!$("#qbox")) {
    $("#app").innerHTML = `
      <div class="pagehead"><h1>英雄数据</h1><span class="hint" id="hhead"></span></div>
      <div class="searchbar"><input id="qbox" placeholder="搜索英雄名称…" aria-label="搜索英雄"><span class="count" id="hint"></span></div>
      <div id="hbox"></div>`;
    $("#qbox").oninput = () => paintHeroGrid($("#qbox").value);
  }
  paintHeroGrid($("#qbox").value);
}

function paintHeroGrid(q) {
  const f = (q || "").trim().toLowerCase();
  const list = S.heroes.filter(h => !f || h.hero_name.toLowerCase().includes(f));
  $("#hhead").textContent = `共 ${S.heroes.length} 个 · 出场 ${fmtNum(
    S.heroes.reduce((s, h) => s + h.picks, 0))} 次 · 禁用 ${fmtNum(
    S.heroes.reduce((s, h) => s + h.bans, 0))} 次`;
  $("#hint").textContent = f ? `匹配 ${list.length} 个` : "";
  $("#hbox").innerHTML = list.length ? `<div class="hrow">${list.map(h => `
    <a class="hcard" href="#/hero/${h.hero_id}" aria-label="${esc(h.hero_name)} 数据">
      <img loading="lazy" decoding="async" src="${esc(h.hero_icon)}"><div class="n">${esc(h.hero_name)}</div>
      <div class="s"><span>出场 <b>${fmtNum(h.picks)}</b></span><span>禁用 <b>${fmtNum(h.bans)}</b></span></div>
    </a>`).join("")}</div>`
    : `<div class="empty2">没有匹配的英雄。</div>`;
}

async function renderHero(id) {
  const d = await api("/hero", { id });
  if (d.error) return $("#app").innerHTML = `<div class="empty2">未找到英雄</div>`;
  const h = d.hero, a = d.agg;
  const ymax = Math.max(1, ...(d.by_season || []).map(y => y.picks + y.bans));
  const pmax = Math.max(1, ...d.positions.map(p => p.n));
  $("#app").innerHTML = `
    <div class="crumb"><a href="#/heroes">英雄数据</a> / ${esc(h.hero_name)}</div>
    <div class="pagehead entity-head"><span class="entity-avatar hero-avatar"><img loading="lazy" decoding="async" src="${esc(h.hero_icon)}" alt="${esc(h.hero_name)}"></span>
      <div><h1>${esc(h.hero_name)}</h1><span class="hint">历年出场、禁用与使用表现</span></div>
      <a class="entity-action" href="#/data?hero=${h.hero_id}">查看全部出场 ↗</a></div>
    <div class="grid g4" style="margin-bottom:14px">
      <div class="kpi"><div class="v">${fmtNum(a.picks)}</div><div class="l">出场次数</div></div>
      <div class="kpi"><div class="v">${fmtNum(a.bans)}</div><div class="l">被禁次数</div></div>
      <div class="kpi"><div class="v wr ${a.winrate == null ? "unknown" : a.winrate >= 50 ? "hi" : "lo"}">${a.winrate == null ? "—" : a.winrate + "%"}</div>
        <div class="l">出场胜率 · 已知胜负 ${a.known_picks} 局</div></div>
      <div class="kpi"><div class="v">${fmtNum(a.picks + a.bans)}</div><div class="l">BP 总次数</div></div>
    </div>
    <div class="grid g2">
      <div class="card"><h2>分赛季<span class="more">出场 / 禁用</span></h2>
        ${(d.by_season || []).map(y => `<div class="kv"><span class="k">
          <a href="#/league/${encodeURIComponent(y.league_id)}">${esc(y.name || y.league_id)}</a></span>
          <span class="barcell wide"><span class="bar" style="width:110px"><i style="width:${100 * (y.picks + y.bans) / ymax}%"></i></span>
            <span class="lbl">${y.picks} 出 / ${y.bans} ban · <b class="wr ${y.winrate == null ? "unknown" : y.winrate >= 50 ? "hi" : "lo"}">${y.winrate == null ? "—" : y.winrate + "%"}</b></span>
          </span></div>`).join("") || "<div class='empty2'>未收录相关记录</div>"}
      </div>
      <div class="card"><h2>位置分布</h2>
        ${d.positions.map(p => `<div class="kv"><span class="k">${esc(p.position_desc)}</span>
          <span class="barcell"><span class="bar b" style="width:70px"><i style="width:${100 * p.n / pmax}%"></i></span>
          <span class="lbl">${fmtNum(p.n)} 次</span></span></div>`).join("") || "<div class='empty2'>未收录相关记录</div>"}
      </div>
    </div>
    <div class="card"><h2>选手榜<span class="more">使用最多</span></h2>
      <table><thead><tr><th>选手</th><th class="num">场次</th><th class="num">胜率</th><th class="num">游戏内MVP</th></tr></thead>
      <tbody>${d.players.map(p => `<tr>
        <td><a href="#/player/${encodeURIComponent(p.player_key)}">${esc(p.player_name)}</a></td>
        <td class="num mono">${p.n}</td>
        <td class="num wr ${p.winrate == null ? "unknown" : p.winrate >= 50 ? "hi" : "lo"}">${pct1(p.winrate)}</td>
        <td class="num mono">${fmtNum(p.mvps)}</td></tr>`).join("")}</tbody></table></div>`;
}

/* ------------------------------------------------------------------ 单局详情 */

function pairGamePlayers(players, leftCamp, rightCamp) {
  const roles=["对抗路","打野","中路","发育路","游走"];
  let left=players.filter(p=>p.camp===leftCamp),right=players.filter(p=>p.camp===rightCamp);
  const complete=ps=>ps.length===5 && roles.every(role=>ps.filter(p=>p.position_desc===role).length===1);
  const aligned=complete(left)&&complete(right);
  const order=ps=>aligned?roles.map(role=>ps.find(p=>p.position_desc===role)):[...ps].sort((a,b)=>(+a.slot||0)-(+b.slot||0));
  left=order(left);right=order(right);
  return {aligned,rows:Array.from({length:Math.max(left.length,right.length)},(_,i)=>({left:left[i],right:right[i],label:aligned?roles[i]:String(i+1)}))};
}

async function renderSeries(mid) {
  const d=await api('/series',{id:mid});
  if(d.error)return $('#app').innerHTML='<div class="empty2">未找到这场比赛</div>';
  const m=d.match, league=d.league;
  const team=t=>`<a class="series-team" href="#/team/${encodeURIComponent(t.team_id)}">${t.icon?`<img src="${esc(t.icon)}" alt="">`:''}<b>${esc(t.name)}</b></a>`;
  const games=m.games||[];
  const rows=games.map((g,i)=>{
    const winner=g.winner_camp===1?g.team1_name:g.winner_camp===2?g.team2_name:'—';
    return `<tr><td>${i+1}</td><td>${esc(g.date||'—')}</td><td>${g.duration_sec?fmtDur(g.duration_sec):'—'}</td><td>${esc(winner)}</td><td><a href="#/game/${encodeURIComponent(g.game_id)}">查看逐局</a></td></tr>`;
  }).join('');
  $('#app').innerHTML=`<div class="crumb"><a href="#/league/${encodeURIComponent(league.league_id)}">${esc(league.name)}</a> / 比赛详情</div>
    <div class="pagehead event-pagehead">${eventMark(league.icon, league.name)}<h1>${esc(league.name)}</h1><span class="hint">${esc(m.stage)} · ${esc(m.date||'日期未收录')} · ${m.bo?`BO${m.bo}`:'赛制未收录'}</span></div>
    <section class="card series-result"><h2>大场赛果</h2><div class="series-score-row">${team(m.t1)}<strong>${nz(m.s1)} <i>:</i> ${nz(m.s2)}</strong>${team(m.t2)}</div></section>
    <section class="card"><h2>逐局记录<span class="more">${games.length} 局</span></h2>${games.length
      ? `<div class="tblwrap"><table><thead><tr><th>局</th><th>日期</th><th>时长</th><th>胜方</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
      : '<div class="empty2">该场没有已收录的逐局记录</div>'}</section>`;
}

async function renderGame(gid, priorView = null) {
  const d=await api("/game",{id:gid});
  if(d.error)return $("#app").innerHTML='<div class="empty2">未找到该局</div>';
  const g=d.game,sib=d.siblings||[],series=d.series;
  const current=sib.find(s=>s.game_id===g.game_id);
  const leftCamp=1,rightCamp=2;
  const [seriesLeft,seriesRight]=series.teams;
  const campTeam=(game,camp)=>{
    const team_id=game[`team${camp}_id`],name=game[`team${camp}_name`];
    const known=series.teams.find(t=>String(t.team_id)===String(team_id));
    return {team_id,name,icon:known?.icon||''};
  };
  const left=campTeam(g,1),right=campTeam(g,2);
  const pairing=pairGamePlayers(d.players,leftCamp,rightCamp);
  const screenshotStats=["W:85747","W:85748"].includes(g.game_id);
  const rounded=n=>n==null?'—':`≈${parseFloat((n/1000).toFixed(1))}k`;
  const kill=n=>n==null?'—':fmtNum(n);
  const logo=(team,cls='')=>team.icon?`<img loading="eager" decoding="async" class="${cls}" src="${esc(team.icon)}" alt="${esc(team.name)}队标">`:`<span class="team-emblem ${cls}" aria-label="队标未收录">${esc((team.name||'?').slice(0,2))}</span>`;
  const teamName=team=>team.team_id?`<a href="#/team/${encodeURIComponent(team.team_id)}">${esc(team.name)||'队伍未收录'}</a>`:esc(team.name)||'队伍未收录';
  const decided=series.complete_results && Math.max(seriesLeft.wins,seriesRight.wins)>=(Math.floor((+series.bo||1)/2)+1);
  const teamBlock=(team,other,side)=>`<div class="match-team match-${side}">${logo(team,'match-logo')}<div><h1>${teamName(team)}</h1></div></div>`;
  const identity=p=>!p?'<span class="unknown">选手未收录</span>':`<div class="duel-identity"><img loading="eager" decoding="async" src="${esc(p.hero_icon)}" alt="${esc(p.hero_name||'英雄未收录')}"><div><strong>${p.player_key?`<a href="#/player/${encodeURIComponent(p.player_key)}">${esc(p.player_name)||'选手未收录'}</a>`:esc(p.player_name)||'选手未收录'} ${p.is_mvp?'<span class="badge mvp" title="游戏结算标记，不代表赛事官方评选">游戏内MVP</span>':''}</strong><small>${esc(p.hero_name)||'英雄未收录'}${!pairing.aligned?` · ${esc(p.position_desc)||'位置未收录'}`:''}</small></div></div>`;
  const playerCells=(p,side)=>{
    const damage=p?(screenshotStats?rounded(p.hurt_total):fmtPct(p.hurt_to_hero_total_rate)):'—';
    const values=[identity(p),p?fmtKDA(p):'—',p?(screenshotStats?(g.game_id==='W:85747'?rounded(p.gold):fmtNum(p.gold)):fmtGold(p.gold)):'—',damage+(screenshotStats&&p?`<small>承伤 ${rounded(p.be_hurt_total)}</small>`:''),p?fmtPct(p.participation_rate):'—'];
    const classes=['identity','kda','gold','damage','part'];
    const cells=values.map((v,i)=>`<td class="duel-${classes[i]} ${side}">${v}</td>`);
    return (side==='right'?cells.reverse():cells).join('');
  };
  const bpSide=(team,camp)=>{
    const bp=d.bp[String(camp)]||[];
    const line=(ban,label)=>{const list=bp.filter(b=>!!b.is_ban===ban);return `<div class="match-bp-line"><span>${label}</span><div>${list.length?list.map((h,i)=>`<span class="bp-tile ${ban?'is-ban':''}"><img loading="lazy" decoding="async" src="${esc(h.icon)}" alt="${esc(h.name)}" title="${esc(h.name)}">${!ban?`<i>${i+1}</i>`:''}</span>`).join(''):`<span class="unknown">无已收录${label}</span>`}</div></div>`;};
    return `<div class="match-bp-side camp-${camp===1?'blue':'red'}"><h3><span class="camp-label">${camp===1?'蓝方':'红方'}</span>${logo(team)}${teamName(team)}</h3>${line(true,'禁用')}${line(false,'选用')}</div>`;
  };
  const notes=[];
  if(!series.complete_results)notes.push(`整场仅收录 ${series.known_results}/${series.games} 局胜负，完整比分暂不可用。`);
  if(!pairing.aligned&&pairing.rows.length)notes.push('位置资料不完整，左右按各自原始出场顺序展示，不推定对位。');
  if(d.players.some(p=>p.kill_num==null))notes.push('缺失统计以「—」显示；人头比只计算五名选手击杀均齐全的一方。');
  if(screenshotStats)notes.push('本局据赛后截图补录，「≈」为画面 k 单位约数；未提供对英雄伤害或游戏内MVP标记。');
  const headers=['选手 / 英雄','K / D / A','经济',screenshotStats?'总输出 / 承伤':'伤害占比','参团'];
  $("#app").innerHTML=`<div class="crumb"><a href="#/leagues">赛事</a> / <a href="#/league/${encodeURIComponent(g.league_id||'')}">${esc(g.league_name)}</a>${stageCN(g.stage)?' / '+esc(stageCN(g.stage)):''}</div>
    <section class="match-scoreboard" aria-label="整场比分">
      <div class="match-meta">${esc(g.date||'日期未收录')} · ${esc(g.league_name)}${stageCN(g.stage)?' · '+esc(stageCN(g.stage)):''}</div>
      <div class="match-score-line">${teamBlock(seriesLeft,seriesRight,'left')}<div class="match-series-score"><strong>${series.complete_results?`${seriesLeft.wins}<span>:</span>${seriesRight.wins}`:'— : —'}</strong><small>${decided?'整场比分':'当前比分'}${series.bo?' · BO'+esc(series.bo):''}</small></div>${teamBlock(seriesRight,seriesLeft,'right')}</div>
      <div class="match-meta-bottom"><span>第 ${d.seq} / ${sib.length} 局 · 时长 <b>${fmtDur(g.duration_sec)}</b></span><span>${SRC_LABEL[g.source]||'官方'}<span class="meta-dot">·</span>${g.vod?`<a href="${esc(g.vod)}" target="_blank" rel="noopener">观看本局录像 ↗</a>`:'本局录像未收录'}</span></div>
    </section>
    <nav class="match-games" aria-label="选择小局"><div class="match-games-caption">本场各局 <small>小局统一蓝左 · 红右</small></div><div class="match-game-tabs">${sib.map((s,i)=>`<a class="match-game-tab ${s.game_id===g.game_id?'is-current':''}" href="#/game/${encodeURIComponent(s.game_id)}" ${s.game_id===g.game_id?'aria-current="page"':''}><span>第 ${i+1} 局 <small>${fmtDur(s.duration_sec)}</small></span><div class="tab-camp-score"><div class="tab-team camp-blue">${logo(campTeam(s,1))}<small title="${esc(s.team1_name)}">${esc(s.team1_name)||'队伍未收录'}</small></div><strong class="tab-kills"><b class="${s.winner_camp===1?'won':''}">${kill(s.kills1)}</b><i>:</i><b class="${s.winner_camp===2?'won':''}">${kill(s.kills2)}</b></strong><div class="tab-team camp-red">${logo(campTeam(s,2))}<small title="${esc(s.team2_name)}">${esc(s.team2_name)||'队伍未收录'}</small></div></div></a>`).join('')}</div></nav>
    ${notes.length?`<div class="match-notes">${notes.map(esc).join(' ')}</div>`:''}
    <section class="card match-bp"><h2>BP · 选用与禁用<span class="more">按已收录顺序展示</span></h2><div class="match-bp-grid">${bpSide(left,leftCamp)}${bpSide(right,rightCamp)}</div></section>
    <section class="match-duel card" aria-label="双方选手对照">
      <div class="duel-team-head"><div class="camp-blue"><span class="camp-label">蓝方</span>${logo(left)}<strong>${teamName(left)}</strong>${g.winner_camp===leftCamp?'<span class="badge mvp">本局胜</span>':''}</div><div class="duel-kill-score"><small>本局人头比</small><strong>${kill(current?.kills1)}<span>:</span>${kill(current?.kills2)}</strong></div><div class="camp-red"><span class="camp-label">红方</span>${g.winner_camp===rightCamp?'<span class="badge mvp">本局胜</span>':''}<strong>${teamName(right)}</strong>${logo(right)}</div></div>
      ${pairing.rows.length?`<div class="table-scroll duel-scroll"><table class="duel-table"><colgroup><col class="player-col"><col><col><col><col><col class="role-col"><col><col><col><col><col class="player-col"></colgroup><thead><tr>${headers.map((h,i)=>`<th class="${i?'num':''}">${h}</th>`).join('')}<th class="duel-role">${pairing.aligned?'位置':'出场顺序'}</th>${[...headers].reverse().map((h,i)=>`<th class="${i===4?'right-player':'num'}">${h}</th>`).join('')}</tr></thead><tbody>${pairing.rows.map(r=>`<tr>${playerCells(r.left,'left')}<td class="duel-role"><span>${esc(r.label)}</span></td>${playerCells(r.right,'right')}</tr>`).join('')}</tbody></table></div>`:'<div class="empty2">本局逐人数据未收录</div>'}
    </section>`;
  if (priorView) {
    $(".match-game-tabs").scrollLeft = priorView.tabScrollLeft;
    window.scrollTo({top: priorView.pageScrollTop, behavior: "instant"});
  }
}

/* ------------------------------------------------------------------ 赛季 */

const LG = {
  tab: "players", standings: "overall", minGames: 10, lgid: "",
  sort: { players: "kda", heroes: "appear", teams: "winrate", mvp: "game_mvps" },
  order: { players: "desc", heroes: "desc", teams: "desc", mvp: "desc" },
};
let LGDATA = null;

const nz = v => (v == null ? "—" : v);
const pct1 = v => (v == null ? "—" : (+v).toFixed(1) + "%");
const wrCell = v => `<span class="wr ${v == null ? "unknown" : v >= 50 ? "hi" : "lo"}">${
  v == null ? "—" : v + "%"}</span>`;
const formDots = f => f
  ? `<span class="form">${[...f].map(c => `<i class="${c === "W" ? "w" : "l"}"></i>`).join("")}</span>`
  : "";

function teamLink(t) {
  const inner = `${t.icon ? `<img loading="lazy" decoding="async" src="${esc(t.icon)}">` : ""}<span>${esc(t.name)}</span>`;
  return !t.team_id
    ? `<span class="tm">${inner}</span>`
    : `<a class="tm" href="#/team/${encodeURIComponent(t.team_id)}">${inner}</a>`;
}

async function renderLeagues() {
  const d = await api("/leagues");
  d.leagues.forEach(l => { l.icon = leagueIconOf(l.league_id) || l.icon; });
  const by = new Map();
  for (const l of d.leagues) {
    if (!by.has(l.year)) by.set(l.year, []);
    by.get(l.year).push(l);
  }
  const years = [...by.keys()].sort((a, b) => b - a);
  $("#app").innerHTML = `
    <div class="pagehead"><h1>赛事档案</h1>
      <span class="hint">${d.leagues.length} 个赛事 · 2016–2026<br>按年份浏览赛事，查看赛果、对阵与选手榜单。</span></div>
    ${years.map(y => `<div class="yblock">
      <div class="yhead"><b>${y}</b> 年<span class="cnt">${by.get(y).length} 个赛事</span></div>
      <div class="lgrid">${by.get(y).map(lcard).join("")}</div>
    </div>`).join("")}`;
}

const SRC_LABEL = { official: "官方", liquipedia: "Liquipedia", wanplus: "玩加" };

function lcard(l) {
  const lp = l.source === "liquipedia";
  const ch = l.champion;
  return `<a class="lcard${lp ? " lp" : ""}" href="#/league/${encodeURIComponent(l.league_id)}">
    <div class="lc-h"><span class="lc-src">${SRC_LABEL[l.source] || "官方"}</span>
      <span class="lc-d">${esc(l.start || "日期未收录")}</span></div>
    <div class="lc-title">${eventMark(l.icon, l.league_name)}<div class="lc-n">${esc(l.league_name)}</div></div>
    <div class="lc-c">${ch
      ? `<span class="trophy">${ch.rr ? "积分第一" : "冠军"}</span>${ch.icon ? `<img loading="lazy" decoding="async" src="${esc(ch.icon)}">` : ""}<span>${esc(ch.name)}</span>`
      : `<span class="dim">冠军待定</span>`}</div>
    <div class="lc-m">${l.matches} 大场 · ${fmtNum(l.battles)} 局 · ${l.teams} 队</div>
  </a>`;
}

function eventMark(src, name, cls = "") {
  const fallback = esc((name || "赛事").replace(/[0-9年\s]/g, "").slice(0, 2) || "赛");
  return `<span class="event-mark ${cls}" aria-label="${esc(name || "赛事图标")}">${src
    ? `<img loading="lazy" decoding="async" src="${esc(src)}" alt="${esc(name || "赛事图标")}" onerror="this.remove();this.parentElement.classList.add('event-mark-fallback');this.parentElement.textContent='${fallback}'">`
    : fallback}</span>`;
}

function fbTeam(t, score, win) {
  return `<div class="fbteam${win ? " win" : ""}">
    ${t.icon ? `<img loading="lazy" decoding="async" src="${esc(t.icon)}">` : ""}
    <div class="fbn">${esc(t.name)}${win ? ` <span class="trophy">冠军</span>` : ""}</div>
    <div class="fbs ${win ? "hi" : "lo"}">${nz(score)}</div></div>`;
}

function mvpRow(badge, cls, name, key, team, extra, title, skin) {
  const who = key ? `<a href="#/player/${encodeURIComponent(key)}">${esc(name)}</a>` : esc(name);
  return `<div class="fb-mvp ${cls}"><span class="badge ${badge.c}">${badge.t}</span>
    ${who}${team ? ` <span class="tag">${esc(team)}</span>` : ""}
    ${extra ? `<span class="tag dim"${title ? ` title="${esc(title)}"` : ""}>${esc(extra)}</span>` : ""}
    ${skin ? `<span class="tag dim fmvp-skin" title="${skin.released ? `FMVP 专属皮肤：${esc(skin.skin)}` : "FMVP 皮肤尚未上线，显示已选英雄"}">${skin.released ? `${esc(skin.hero)} · ${esc(skin.skin)}` : `选定英雄：${esc(skin.hero)}`}</span>` : ""}
  </div>`;
}

function finalBox(s, mvp) {
  const f = s.final;
  // FMVP 只展示官方奖项：2016–2018 来自 Liquipedia 收录，2019 起来自
  // 人工核验表（逐届对照官方战报/玩加盘点）。查不到就明说没有，
  // 绝不用「胜方逐局最佳次数」推导一个出来冒充官方颁奖。
  const offic = mvp.final_official || null;
  const officSrc = "";

  if (!f) {
    return `<div class="finalbox plain"><div class="fb-h">淘汰赛</div>
      <div class="fbnone">暂无可展示的总决赛结果。可在下方查看已收录的赛程与积分榜。</div>
      ${offic ? mvpRow({ c: "mvp", t: "FMVP" }, "solo", offic.name, "",
                        offic.team_name, officSrc, offic.award, offic.fmvp_skin) : ""}
    </div>`;
  }

  const rows = [];
  if (offic) {
    rows.push(mvpRow({ c: "mvp", t: "FMVP" }, "solo", offic.name, offic.player_key || "",
                      offic.team_name, officSrc, offic.award, offic.fmvp_skin));
  }
  const note = !offic
    ? `<div class="fb-note">未收录本届官方 FMVP 记录。</div>` : "";

  return `<div class="finalbox">
    <div class="fb-h">总决赛 · ${esc(f.date)}${f.bo ? ` · BO${f.bo}` : ""}</div>
    <div class="fb-body">
      ${fbTeam(f.t1, f.s1, f.win_camp === 1)}
      <div class="fb-vs">:</div>
      ${fbTeam(f.t2, f.s2, f.win_camp === 2)}
    </div>
    ${rows.join("")}${note}
  </div>`;
}

function leagueHonours(h) {
  if (!h) return '';
  const cards = [];
  const team = h.champion;
  if (team?.name) cards.push(`<a class="honour-card honour-link" href="#/team/${encodeURIComponent(team.team_id)}" title="查看${esc(team.name)}战队档案"><span class="honour-label">冠军</span>${team.icon
    ? `<img class="honour-image team" src="${esc(team.icon)}" alt="${esc(team.name)}队标">`
    : `<span class="honour-image fallback">冠</span>`}<div class="honour-copy"><b>${esc(team.name)}</b></div></a>`);
  const fm = h.fmvp;
  if (fm?.name) cards.push(`<div class="honour-card"><span class="honour-label">FMVP</span>${playerAvatar(fm.avatar, fm.name, 'honour-image')}<div class="honour-copy"><b>${fm.player_key
      ? `<a href="#/player/${encodeURIComponent(fm.player_key)}">${esc(fm.name)}</a>` : esc(fm.name)}</b>${fm.team_name
      ? `<small>${esc(fm.team_name)}</small>` : ''}</div></div>`);
  if (fm?.fmvp_skin?.hero) {
    const skin = fm.fmvp_skin;
    const heroIcon = h.fmvp_skin_hero_icon || Object.values(S.heroMap).find(x => x.name === skin.hero)?.icon || '';
    const mainIcon = skin.released && h.fmvp_skin_icon ? h.fmvp_skin_icon : heroIcon;
    cards.push(`<div class="honour-card honour-skin"><span class="honour-label">FMVP 皮肤</span>${mainIcon
      ? `<img class="honour-image${skin.released && h.fmvp_skin_icon ? '' : ' team'}" src="${esc(mainIcon)}" alt="${esc(skin.hero)}${skin.skin ? `·${esc(skin.skin)}` : ''}">`
      : `<span class="honour-image fallback">皮</span>`}<div class="honour-copy"><b>${esc(skin.skin || `${skin.hero}（皮肤待公布）`)}</b><small class="honour-hero-label">${heroIcon ? `<img src="${esc(heroIcon)}" alt="">` : ''}${esc(skin.hero)}${skin.released ? '' : ' · 专属皮肤待上线'}</small></div></div>`);
  }
  const rm = h.regular_mvp;
  if (rm?.name) cards.push(`<div class="honour-card"><span class="honour-label">常规赛 MVP</span>${playerAvatar(rm.avatar, rm.name, 'honour-image')}<div class="honour-copy"><b>${rm.player_key
    ? `<a href="#/player/${encodeURIComponent(rm.player_key)}">${esc(rm.name)}</a>` : esc(rm.name)}</b></div></div>`);
  return cards.length ? `<div class="league-honours">${cards.join('')}</div>` : '';
}

function bmCell(m) {
  const row = (t, sc, win) => `<div class="bm-row ${win ? "w" : "l"}">
    ${t.icon ? `<img loading="lazy" decoding="async" class="bm-i" src="${esc(t.icon)}" alt="">` : `<span class="bm-i"></span>`}
    <span class="bm-n" title="${esc(t.name || t.abbr || '队伍未收录')}">${esc(t.abbr || t.name || '队伍未收录')}</span><span class="bm-s">${nz(sc)}</span></div>`;
  const body = row(m.t1, m.s1, m.win_camp === 1) + row(m.t2, m.s2, m.win_camp === 2);
  const meta = `<div class="bm-meta">${esc((m.date || "").slice(5) || "日期未收录")}${m.bo ? ` · BO${m.bo}` : ""}${
    m.games ? ` · ${m.games} 局` : ""}</div>`;
  const cls = `bm${m.is_final ? " fin" : ""}`;
  return m.game_id
    ? `<a class="${cls}" href="#/game/${encodeURIComponent(m.game_id)}" title="点进这一场的逐局">${meta}${body}</a>`
    : /^\d+$/.test(String(m.match_id || ""))
      ? `<a class="${cls}" href="#/series/${encodeURIComponent(m.match_id)}" title="查看这场系列赛">${meta}${body}</a>`
    : `<div class="${cls}">${meta}${body}</div>`;
}

/* ---- 淘汰赛对阵树 --------------------------------------------------
   以服务端的比赛结构标签和实际前后场关系建图；胜者组与接收其败者的
   败者组轮次共用视觉列，前置淘汰赛独立展示。赛果与来源记录不变。 */

const BR_W = 184, BR_GAPX = 32, BR_ROWH = 124, BR_CELLH = 100;
const bracketTeamKey = t => t.team_id ? String(t.team_id) : t.name ? `N:${t.name}` : null;

function bracketLayout(cols) {
  const nodes = [], lastByTeam = new Map();
  // Source stage labels are not guaranteed to be chronological (e.g. quarterfinals
  // may follow semifinals in the source array). Build the graph in match order.
  const matches = cols.flatMap((c, ci) => c.matches.map(m => ({m, ci})));
  matches.sort((a,b) => (a.m.date || "").localeCompare(b.m.date || "") ||
    String(a.m.match_id).localeCompare(String(b.m.match_id), undefined, {numeric:true}));
  matches.forEach(({m,ci}) => {
    const br = m.bracket || "", keys = [m.t1,m.t2].map(bracketTeamKey).filter(Boolean);
    const n = {m,ci,br,edges:[],feeders:[],children:[]};
    keys.forEach(k => {
      const from = lastByTeam.get(k);
      if (!from || n.feeders.includes(from)) return;
      const win = [1,2].includes(from.m.win_camp)
        ? bracketTeamKey(from.m.win_camp === 1 ? from.m.t1 : from.m.t2) === k : null;
      n.feeders.push(from); n.edges.push({from,win}); from.children.push(n);
    });
    const same = n.feeders.filter(f => f.br === br);
    n.round = same.length ? Math.max(...same.map(f => f.round)) + 1 : 0;
    nodes.push(n); keys.forEach(k => lastByTeam.set(k,n));
  });
  const hasLB = nodes.some(n => n.br === "lb");
  nodes.forEach(n=>{n.vi=0;});
  // Forward progression costs one column; a confirmed loser drop may share a
  // column. Back-propagate each drop's column to its upper match, then settle.
  for(let pass=0;pass<nodes.length*2+1;pass++) {
    let changed=false;
    nodes.forEach(n=>{
      const vi=Math.max(n.vi,...n.edges.map(e=>e.from.vi+
        (e.from.br==="wb" && n.br==="lb" && e.win===false ? 0 : 1)));
      if(vi!==n.vi){n.vi=vi;changed=true;}
    });
    nodes.forEach(n=>{
      if(n.br!=="wb")return;
      const drops=n.children.filter(c=>c.br==="lb" && c.edges.some(e=>e.from===n && e.win===false));
      const vi=Math.max(n.vi,...drops.map(c=>c.vi));
      if(vi!==n.vi){n.vi=vi;changed=true;}
    });
    if(!changed)break;
  }
  const bandOf = n => n.br === "lb" ? "lb" : n.br === "final" ? "final" : "wb";
  // Order and centre each band independently; loss drops do not pull nodes across bands.
  for (const band of ["lb","wb"]) {
    const group = nodes.filter(n=>bandOf(n)===band);
    const columns = [...new Set(group.map(n=>n.vi))].sort((a,b)=>a-b);
    for (const vi of [...columns].reverse()) {
      const col = group.filter(n=>n.vi===vi);
      const orderKey = n => {
        const child = n.children.filter(c=>bandOf(c)===band && c.vi>n.vi)
          .sort((a,b)=>a.vi-b.vi || (a.ord??0)-(b.ord??0))[0]
          || n.children.filter(c=>n.br==="wb" && c.br==="lb" && c.edges.some(e=>e.from===n && e.win===true))
             .sort((a,b)=>(a.ord??0)-(b.ord??0))[0];
        if (!child) return 1e6 + nodes.indexOf(n);
        const slot = child.edges.findIndex(e=>e.from===n);
        return (child.ord??0)*10 + Math.max(0,slot);
      };
      col.sort((a,b)=>orderKey(a)-orderKey(b));
      col.forEach((n,i)=>{n.ord=i;});
    }
    columns.forEach(vi => {
      let next = 0;
      group.filter(n=>n.vi===vi).sort((a,b)=>a.ord-b.ord).forEach(n => {
        const same = n.feeders.filter(f=>bandOf(f)===band && f.y!==undefined);
        const target = same.length ? same.reduce((sum,f)=>sum+f.y,0)/same.length : n.ord;
        n.y = Math.max(next,target); next = n.y+1;
      });
    });
  }
  const upper = nodes.filter(n=>bandOf(n)==="wb");
  const bandGap = hasLB ? Math.max(0,...upper.map(n=>n.y))+1.8 : 0;
  nodes.filter(n=>n.br==="lb").forEach(n=>{n.y+=bandGap;});
  // Centre the qualification matches between their WB winner and LB winner
  // feeders. Previously they inherited only the lower lane's y, leaving the
  // qualification pair and final visibly sagging beneath the whole bracket.
  nodes.filter(n=>n.br==="lb" && n.edges.some(e=>e.from.br==="wb" && e.win===true)).forEach(n=>{
    const feeders=n.feeders.filter(f=>f.y!==undefined);
    if(feeders.length) n.y=feeders.reduce((sum,f)=>sum+f.y,0)/feeders.length;
  });
  nodes.filter(n=>n.br==="final").forEach(n=>{
    n.y = n.feeders.length ? n.feeders.reduce((sum,f)=>sum+f.y,0)/n.feeders.length : 0;
  });
  const columnCount = Math.max(-1,...nodes.map(n=>n.vi))+1;
  return {nodes,bandGap,hasLB,columnCount};
}

/* ---- 卡位赛 · 升降级对战 --------------------------------------------
   卡位赛不是淘汰赛：它是常规赛各赛段之间的升降级对战（上段位末位 vs
   下段位首位，胜者拿下一阶段更高段位的席位），所以从晋级树里拿出来，
   放在积分区单独画。箭头表示「下一阶段落在更高/更低段位」，不是位移——
   上段位队赢 = 保级成功（箭头仍指上段），下段位队赢 = 升段成功。 */
function playinBox(groups) {
  const row = m => {
    const tc = (t, win) => `<div class="pi-t ${win ? "w" : "l"}">
      ${t.icon ? `<img loading="lazy" decoding="async" class="pi-ic" src="${esc(t.icon)}" alt="">` : ""}
      <span>${esc(t.name)}</span><i class="pi-arr">${win ? "↑" : "↓"}</i></div>`;
    const body = `<div class="pi-row">${tc(m.t1, m.win_camp === 1)}
      <span class="pi-s">${m.s1} : ${m.s2}</span>${tc(m.t2, m.win_camp === 2)}</div>`;
    const meta = `<span class="pi-meta">${esc(m.date)}${m.bo ? ` · BO${m.bo}` : ""}</span>`;
    return m.game_id
      ? `<a class="pi-m" href="#/game/${encodeURIComponent(m.game_id)}">${body}${meta}</a>`
      : `<div class="pi-m">${body}${meta}</div>`;
  };
  return `<div class="card"><h2>卡位赛<span class="more">赛段之间的升降级对战 · ↑ 胜者占更高段位席位</span></h2>
    ${groups.map(g => `<div class="pi-g"><div class="pi-g-h">${esc(g.label)}
      <span class="n">${g.matches.length} 场</span></div>${g.matches.map(row).join("")}</div>`).join("")}
    <div class="note">卡位赛机制：上一段位排名靠后的队 对 下一段位排名靠前的队，
      胜者拿下一阶段更高段位的席位、负者落更低段位（上段位队赢 = 保级成功，下段位队赢 = 升段成功）。
      官方数据没有段位名（S/A 组这类），所以只标升降方向、不标组别。</div></div>`;
}

function bracketChart(cols) {
  const {nodes,bandGap,hasLB,columnCount} = bracketLayout(cols);
  if (!nodes.length) return "";
  const W = columnCount*(BR_W+BR_GAPX)-BR_GAPX;
  const H = Math.max(...nodes.map(n=>n.y))*BR_ROWH+BR_CELLH;
  const px = n => ({x:n.vi*(BR_W+BR_GAPX),yc:n.y*BR_ROWH+BR_CELLH/2});
  const lines = [];
  nodes.forEach(n=>n.edges.forEach(e=>{
    // Losers use a compact drop marker; WB winners connect directly into the
    // matching qualification match through the ordinary right-angle rail.
    if (e.from.br === "wb" && n.br === "lb" && e.win === false) return;
    const a=px(e.from), b=px(n), x1=a.x+BR_W, x2=b.x;
    if (x2<=x1) return;
    const mid=x2-BR_GAPX/2;
    lines.push(`<polyline points="${x1},${a.yc} ${mid},${a.yc} ${mid},${b.yc} ${x2},${b.yc}" fill="none" stroke="var(--line2)" stroke-width="1.5"/>`);
  }));
  const groups = new Map();
  nodes.forEach(n=>{
    const key=`${n.br}|${n.vi}`;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(n);
  });
  const digits=["一","二","三","四","五","六","七","八"];
  const maxRound = br => Math.max(-1,...nodes.filter(n=>n.br===br).map(n=>n.round));
  const labelOf = n => {
    if (n.br === "final") return "总决赛";
    if (n.br === "wb") return n.round===maxRound("wb") && n.round>0 ? "胜者组决赛" : `胜者组第${digits[n.round]||n.round+1}轮`;
    if (n.br === "lb") {
      if(n.edges.some(e=>e.from.br==="wb" && e.win===true)) return "晋级决赛";
      const prefix=(cols[n.ci].label||"").includes("单败") ? "复活赛" : "败者组";
      const count=nodes.filter(x=>x.br===n.br && x.round===n.round).length;
      if (count===1 && n.round===maxRound("lb") && n.round>=2) return prefix+"决赛";
      if (count===1 && n.round===maxRound("lb")-1 && n.round>=2) return prefix+"半决赛";
      return `${prefix}第${digits[n.round]||n.round+1}轮`;
    }
    const base=cols[n.ci].label || "淘汰赛";
    if (base === "季后赛" && n.round === 0) return "四分之一决赛";
    if (base === "季后赛" && n.round === 1) return "半决赛";
    const count=new Set(nodes.filter(x=>x.ci===n.ci && !x.br).map(x=>x.vi)).size;
    return base+(count>1?` · 第${digits[n.round]||n.round+1}轮`:"");
  };
  const heads=[...groups.values()].map(group=>{
    const n=group[0];
    const y=Math.min(...group.map(x=>x.y))*BR_ROWH;
    return `<div class="br-stage" style="left:${px(n).x}px;top:${y-29}px;width:${BR_W}px">${esc(labelOf(n))}<span>${group.length} 场</span></div>`;
  });
  const drops=[...new Map(nodes.filter(n=>n.br==="wb" && n.children.some(c=>c.br==="lb" && c.edges.some(e=>e.from===n && e.win===false)))
    .map(n=>[n.vi,n])).entries()].map(([vi,n])=>{
      const sources=nodes.filter(x=>x.br==="wb" && x.vi===vi);
      const targets=sources.flatMap(x=>x.children.filter(c=>c.br==="lb" && c.edges.some(e=>e.from===x && e.win===false)));
      const top=Math.max(...sources.map(x=>x.y))*BR_ROWH+BR_CELLH+12;
      const nextLbY=Math.min(...targets.map(x=>x.y))*BR_ROWH;
      const markerY=Math.max(top,(top+nextLbY-40)/2);
      const title=targets.map(x=>`${x.m.date||""} ${labelOf(x)}`).join("；");
      return `<div class="br-drop" style="left:${vi*(BR_W+BR_GAPX)+BR_W/2-70}px;top:${markerY}px;width:140px" title="${esc(title)}"><span></span>败者落位</div>`;
    });
  const cells=nodes.map(n=>`<div class="bmpos" data-match="${esc(n.m.match_id)}" data-bracket="${n.br}" data-column="${n.vi}" style="left:${px(n).x}px;top:${n.y*BR_ROWH}px">${bmCell(n.m)}</div>`);
  return `<div class="bracket-scroll" tabindex="0" aria-label="淘汰赛对阵图，可横向滚动"><div class="bracket-tree" style="width:${W}px;height:${H}px">
    <svg class="brlines" aria-hidden="true" width="${W}" height="${H}">${lines.join("")}</svg>${heads.join("")}${cells.join("")}${drops.join("")}
    </div></div>`;
}
function bracketSections(cols) {
  const graph=bracketLayout(cols);
  const prelimIds=new Set(graph.nodes.filter(n=>!n.br).map(n=>n.m.match_id));
  // Some tournaments start with elimination matches whose winners enter the
  // double-elimination draw. Their source label is LB, but they are a prelude.
  const visit=n=>{if(prelimIds.has(n.m.match_id))return;prelimIds.add(n.m.match_id);n.feeders.forEach(visit);};
  graph.nodes.filter(n=>n.br==="lb" && n.children.some(c=>c.br==="wb" && c.edges.some(e=>e.from===n && e.win===true))).forEach(visit);
  const hasDouble=graph.nodes.some(n=>n.br==="wb");
  if(!hasDouble || !prelimIds.size)return {prelim:[],main:cols,hasDouble};
  const prelim=cols.map(c=>({...c,matches:c.matches.filter(m=>prelimIds.has(m.match_id)).map(m=>({...m,bracket:""}))})).filter(c=>c.matches.length);
  const main=cols.map(c=>({...c,matches:c.matches.filter(m=>!prelimIds.has(m.match_id))})).filter(c=>c.matches.length);
  return {prelim,main,hasDouble};
}
function bracketBox(cols) {
  if (!cols.length) return "";
  const {prelim,main,hasDouble}=bracketSections(cols);
  return `<div class="card bracket-card"><h2>淘汰赛进程<span class="more">${hasDouble ? "上方胜者组 · 下方败者组 · 向下标记败者落位" : "按晋级关系排列"}</span></h2>
    ${prelim.length ? `<details class="br-prelude"><summary>前置淘汰赛 · ${prelim.reduce((sum,c)=>sum+c.matches.length,0)} 场（展开查看）</summary>${bracketChart(prelim)}</details>` : ""}
    ${hasDouble ? '<div class="bracket-jumps" aria-label="赛程图定位"><span>定位</span><button data-bracket-focus="wb">胜者组</button><button data-bracket-focus="lb">败者组</button><button data-bracket-focus="final">总决赛</button></div>' : ""}
    ${bracketChart(main)}<div class="note">${hasDouble ? "连线表示晋级；胜者组下方标记败者落位轮次。" : "横线表示晋级。"}点击比赛查看逐局。宽屏不足时可左右滚动。</div></div>`;
}

function qualifierBox(matches, round2) {
  if (!matches?.length) return '';
  const rows = matches.map(m => `<div class="qualifier-match">${bmCell(m)}</div>`).join('');
  const standings = round2?.standings?.length ? `<div class="card qualifier-round2-card">
    <h2>第二轮选拔赛 · BO1 单循环<span class="more">${round2.matches.length} 场 · ${round2.standings.length} 队 · 前五晋级正赛</span></h2>
    <div class="tblwrap qualifier-table-wrap"><table class="qualifier-table"><thead><tr><th>#</th><th>战队</th><th>胜–负</th><th>小局</th><th>结果</th></tr></thead><tbody>
      ${round2.standings.map(r=>`<tr class="${r.qualified?'qualified':''}"><td class="mono">${r.rank}</td><td><a class="qualifier-team-link" href="#/team/${encodeURIComponent(r.team_id)}">${r.icon?`<img class="qualifier-team-icon" loading="lazy" src="${esc(r.icon)}" alt="">`:''}<b>${esc(r.name)}</b></a></td><td class="mono">${r.w}–${r.l}</td><td class="mono">${r.gw}–${r.gl}</td><td>${r.qualified?'<span class="qualifier-pass">晋级正赛</span>':''}</td></tr>`).join('')}
    </tbody></table></div>
    <details class="qualifier-round2-results"><summary>查看第二轮全部 ${round2.matches.length} 场 BO1 赛果</summary>
      ${[...new Set(round2.matches.map(m=>m.date))].map(day=>`<div class="qualifier-day"><h4>${esc(day)}</h4><div class="qualifier-grid">${round2.matches.filter(m=>m.date===day).map(m=>`<div class="qualifier-match">${bmCell(m)}</div>`).join('')}</div></div>`).join('')}
    </details></div>` : '';
  return `<div class="card qualifier-card"><h2>选拔赛第一轮<span class="more">${matches.length} 场 · BO7</span></h2>
    <div class="qualifier-grid">${rows}</div>
    </div>${standings}`;
}

/* ------------------------------------------------------------------ 路由 */

const LB_COLS = {
  players: [
    {k:"name",t:"选手",get:r=>r.name,r:r=>r.player_key?`<a href="#/player/${encodeURIComponent(r.player_key)}">${esc(r.name)}</a>`:esc(r.name)},
    {k:"team_name",t:"战队",get:r=>r.team_name,r:r=>r.team_name?`<span class="tag">${esc(r.team_name)}</span>`:'<span class="tag dim">—</span>'},
    {k:"position",t:"位置",get:r=>r.position,r:r=>r.position?`<span class="tag">${esc(r.position)}</span>`:'<span class="tag dim">—</span>'},
    {k:"games",t:"出场局",num:true,get:r=>r.games,r:r=>r.games},
    {k:"winrate",t:"胜率",num:true,get:r=>r.winrate,r:r=>wrCell(r.winrate)},
    {k:"kda",t:"KDA",num:true,get:r=>r.kda,r:r=>nz(r.kda)},
    {k:"k",t:"场均击杀",num:true,get:r=>r.k,r:r=>nz(r.k)},
    {k:"a",t:"场均助攻",num:true,get:r=>r.a,r:r=>nz(r.a)},
    {k:"part",t:"参团率",num:true,get:r=>r.part,r:r=>pct1(r.part)},
    {k:"gpm",t:"分均经济",num:true,get:r=>r.gpm,r:r=>nz(r.gpm)},
    {k:"hurt_rate",t:"输出占比",num:true,get:r=>r.hurt_rate,r:r=>pct1(r.hurt_rate)},
  ],
  heroes: [
    {k:"name",t:"英雄",get:r=>r.name,r:r=>`<span class="heroflex"><img loading="lazy" decoding="async" class="hico" src="${esc(r.icon)}"><a href="#/hero/${r.hero_id}">${esc(r.name)}</a></span>`},
    {k:"appear",t:"BP 总次数",num:true,get:r=>r.appear,r:r=>fmtNum(r.appear)},
    {k:"picks",t:"出场",num:true,get:r=>r.picks,r:r=>fmtNum(r.picks)},
    {k:"bans",t:"被禁",num:true,get:r=>r.bans,r:r=>fmtNum(r.bans)},
    {k:"winrate",t:"出场胜率",num:true,get:r=>r.winrate,r:r=>wrCell(r.winrate)},
    {k:"pick_rate",t:"出场率",num:true,get:r=>r.pick_rate,r:r=>pct1(r.pick_rate)},
    {k:"ban_rate",t:"Ban 率",num:true,get:r=>r.ban_rate,r:r=>pct1(r.ban_rate)},
  ],
  teams: [
    {k:"name",t:"战队",get:r=>r.name,r:r=>teamLink(r)},
    {k:"games",t:"局数",num:true,get:r=>r.games,r:r=>fmtNum(r.games)},
    {k:"wins",t:"胜",num:true,get:r=>r.wins,r:r=>fmtNum(r.wins)},
    {k:"winrate",t:"局胜率",num:true,get:r=>r.winrate,r:r=>wrCell(r.winrate)},
    {k:"kda",t:"KDA",num:true,get:r=>r.kda,r:r=>nz(r.kda)},
    {k:"k",t:"场均击杀",num:true,get:r=>r.k,r:r=>nz(r.k)},
    {k:"gpm",t:"分均经济",num:true,get:r=>r.gpm,r:r=>nz(r.gpm)},
    {k:"tyrant",t:"暴君控制率",num:true,get:r=>r.tyrant,r:r=>pct1(r.tyrant)},
    {k:"tower",t:"场均推塔",num:true,get:r=>r.tower,r:r=>nz(r.tower)},
  ],
  mvp: [
    {k:"name",t:"选手",get:r=>r.name,r:r=>r.player_key?`<a href="#/player/${encodeURIComponent(r.player_key)}">${esc(r.name)}</a>`:esc(r.name)},
    {k:"team_name",t:"战队",get:r=>r.team_name,r:r=>r.team_name?`<span class="tag">${esc(r.team_name)}</span>`:'<span class="tag dim">—</span>'},
    {k:"position",t:"位置",get:r=>r.position,r:r=>r.position?`<span class="tag">${esc(r.position)}</span>`:'<span class="tag dim">—</span>'},
    {k:"game_mvps",t:"游戏内MVP次数",num:true,get:r=>r.game_mvps,r:r=>fmtNum(r.game_mvps)},
  ],
};

function paintStandings() {
  const box=$("#stbox"); if(!box)return;
  const rows=LGDATA.standings[LG.standings]||[];
  if(!rows.length){box.innerHTML='<div class="empty2">该阶段没有可统计的大场</div>';return;}
  const groups=LGDATA.grouped_standings?.[LG.standings]||[];
  const draw=rs=>{const maxw=Math.max(1,...rs.map(r=>r.w));return `<div class="tblwrap"><table><thead><tr><th class="num">#</th><th>战队</th><th class="num">大场</th><th class="num">小局</th><th class="num">净胜</th><th class="num">胜率</th><th></th><th>近 5 场</th></tr></thead><tbody>${rs.map(r=>`<tr><td class="num mono">${r.rank}</td><td>${teamLink(r)}</td><td class="num mono"><b>${r.w}</b> - ${r.l}</td><td class="num mono">${r.gw} - ${r.gl}</td><td class="num mono ${r.diff>0?'wr hi':r.diff<0?'wr lo':''}">${r.diff>0?'+':''}${r.diff}</td><td class="num">${wrCell(r.winrate)}</td><td style="width:118px"><span class="bar" style="width:108px"><i style="width:${100*r.w/maxw}%"></i></span></td><td>${formDots(r.form)}</td></tr>`).join('')}</tbody></table></div>`;};
  setScrollableTableHTML(box, groups.length>1
    ? `<div class="standing-groups">${groups.map(g=>`<section class="standing-group"><h3>${esc(g.label)}</h3>${draw(g.rows)}</section>`).join('')}</div><div class="standing-all"><h3>阶段总榜</h3>${draw(rows)}</div>`
    : draw(rows));
}
function paintLB() {
  const box=$("#lbbox"); if(!box)return;
  const tab=LG.tab,cols=LB_COLS[tab];
  let rows=(tab==='mvp'?(LGDATA.mvp.top||[]):(LGDATA.leaders[tab]||[])).slice();
  let note='';
  if(tab==='players'){
    rows=rows.filter(r=>r.games>=LG.minGames);
    note=`显示已收录出场 ≥ ${LG.minGames} 局的选手。胜率仅计算已知胜负的局，技术统计仅计算已收录记录；「—」表示未收录。`;
  }
  const aw=LGDATA.mvp.awards||[];
  if(tab==='mvp'){
    const bits=[];
    if(rows.length)bits.push('此榜统计游戏结算标记的「游戏内MVP」，不代表赛事官方评选的本局最佳；官方赛后评选暂未完整收录。');
    if(aw.length)bits.push('Liquipedia 收录的官方奖项：'+aw.map(a=>`${esc(a.award)} — ${esc(a.player)}${a.team_name?`（${esc(a.team_name)}）`:''}`).join('；'));
    note=bits.join(' ');
  }
  if(!rows.length){
    const lp=LGDATA.league?.source==='liquipedia';
    box.innerHTML=`<div class="empty2">${lp?'该源未收录可用于此榜单的逐局统计；比分、对阵与奖项以已收录内容为准':'该赛季没有这一类数据'}${aw.length?`（奖项：${aw.map(a=>esc(a.player)).join('、')}）`:''}</div>`;return;
  }
  let col=cols.find(c=>c.k===LG.sort[tab])||cols.find(c=>c.num)||cols[0];
  if(tab==='players'&&col.k==='kda'&&rows.every(r=>r.kda==null)){col=cols.find(c=>c.k==='games');LG.sort[tab]='games';}
  const dir=LG.order[tab]==='asc'?1:-1;
  rows.sort((a,b)=>{
    const x=col.get(a),y=col.get(b);
    if(x==null&&y==null)return 0;if(x==null)return 1;if(y==null)return -1;
    return dir*(typeof x==='string'||typeof y==='string'?String(x).localeCompare(String(y),'zh'):x-y);
  });
  setScrollableTableHTML(box, `<div class="tblwrap"><table><thead><tr><th class="num">#</th>${cols.map(c=>`<th class="${c.num?'num':''}${c.k===col.k?' on':''}" data-lb="${c.k}">${esc(c.t)}${c.k===col.k?(LG.order[tab]==='asc'?' ↑':' ↓'):''}</th>`).join('')}</tr></thead>
  <tbody>${rows.map((r,i)=>`<tr><td class="num mono">${i+1}</td>${cols.map(c=>`<td class="${c.num?'num mono':''}">${c.r(r)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
  ${note?`<div class="note">${note}</div>`:''}${tab==='players'?`<div class="note">出场门槛： ${[5,10,20,40].map(n=>`<button class="mini${n===LG.minGames?' on':''}" data-min="${n}">≥${n} 局</button>`).join(' ')}　<span class="dim">共 ${rows.length} 人</span></div>`:''}`);
  $$("th[data-lb]",box).forEach(th=>th.onclick=()=>{
    const k=th.dataset.lb;
    if(LG.sort[tab]===k)LG.order[tab]=LG.order[tab]==='desc'?'asc':'desc';else{LG.sort[tab]=k;LG.order[tab]='desc';}
    paintLB();
  });
  $$("[data-min]",box).forEach(b=>b.onclick=()=>{LG.minGames=+b.dataset.min;if(LG.lgid)lgSyncURL(LG.lgid);paintLB();});
}

async function renderLeague(id) {
  const d=await api('/league',{id});
  if(d.error)return $("#app").innerHTML='<div class="empty2">未找到该赛季</div>';
  if(d.honours?.fmvp?.fmvp_skin?.hero&&!Object.keys(S.heroMap).length){try{await ensureHeroes()}catch{}}
  LGDATA=d;LG.lgid=id;
  // 兼容运行中的旧 API：2021 世冠的首轮选拔赛曾混在淘汰赛数组中。
  // 拆到独立区块，并从树中剔除，避免跨过 BO1 选拔赛和小组赛推断连线。
  const qualifier=d.qualifier?.length?d.qualifier:(id==='20210003'
    ?d.bracket.filter(c=>c.label==='选拔赛').flatMap(c=>c.matches):[]);
  let qualifierRound2=d.qualifier_round2||null;
  if(id==='20210003'&&!qualifierRound2){
    try{const response=await fetch('/data/2021_wc_qualifier_round2.json');if(response.ok)qualifierRound2=await response.json();}catch{}
  }
  const bracket=id==='20210003'?d.bracket.map(c=>({...c,matches:c.matches.filter(m=>!(c.label==='选拔赛'&&m.bo===7))})).filter(c=>c.matches.length):d.bracket;
  const lg=d.league,s=d.summary;
  lg.league_icon=leagueIconOf(id)||lg.league_icon;
  const has=t=>(t==='mvp'?(d.mvp.top||[]).length:(d.leaders[t]||[]).length);
  if(!has(LG.tab))LG.tab=['players','heroes','teams','mvp'].find(has)||'players';
  const names={overall:'全部常规赛',regular:'常规赛'};
  const order=['overall','常规赛第一轮','常规赛第二轮','常规赛第三轮','常规赛第四轮','regular','小组赛','擂台赛','选拔赛'];
  const tabs=Object.keys(d.standings).filter(k=>d.standings[k]?.length).map(k=>[k,names[k]||k]).sort((a,b)=>{
    const x=order.indexOf(a[0]),y=order.indexOf(b[0]);return(x<0?99:x)-(y<0?99:y);
  });
  if(tabs.length&&!tabs.some(([k])=>k===LG.standings))LG.standings=tabs[0][0];
  lgSyncURL(id);
  $("#app").innerHTML=`<div class="crumb"><a href="#/leagues">赛季</a> / ${esc(lg.league_name)}</div>
    <div class="pagehead event-pagehead">${eventMark(lg.league_icon, lg.league_name)}<h1>${esc(lg.league_name)}</h1><span class="hint">${lg.year} 年 · ${SRC_LABEL[lg.source]||'官方'} · ${s.start&&s.end?`${esc(s.start)} ~ ${esc(s.end)}`:s.start?`自 ${esc(s.start)}`:s.end?`截至 ${esc(s.end)}`:'日期未收录'}${lg.prizepool?` · 奖金 ¥${esc(lg.prizepool)}`:''}${lg.city?` · ${esc(lg.city)}`:''} · <a href="#/data?league=${encodeURIComponent(id)}">看这个赛季的所有局 →</a></span></div>
    ${leagueHonours(d.honours)}
    <div class="grid g4" style="margin-bottom:14px"><div class="kpi"><div class="v">${fmtNum(s.matches)}</div><div class="l">大场数</div></div><div class="kpi"><div class="v">${fmtNum(s.battles)}</div><div class="l">逐局数</div></div><div class="kpi"><div class="v">${s.teams}</div><div class="l">参赛战队</div></div><div class="kpi"><div class="v">${s.players||'—'}</div><div class="l">出场选手</div></div></div>
    <div class="section-nav" aria-label="赛事内容导航">${qualifier.length?'<button data-scroll="league-qualifier">选拔赛</button>':''}${bracket.length?'<button data-scroll="league-bracket">淘汰赛对阵</button>':''}${tabs.length?'<button data-scroll="league-standings">积分榜</button>':''}<button data-scroll="league-leaders">选手与英雄榜单 ↓</button></div>
    ${qualifier.length?`<section id="league-qualifier">${qualifierBox(qualifier,qualifierRound2)}</section>`:''}
    ${bracket.length?`<section id="league-bracket">${bracketBox(bracket)}</section>`:''}
    ${tabs.length?`<div class="card" id="league-standings"><h2>积分榜<span class="more">按大场胜负排</span></h2><div class="seg" id="stseg">${tabs.map(([k,t])=>`<button data-st="${k}" class="${k===LG.standings?'on':''}">${t}</button>`).join('')}</div><div id="stbox" style="margin-top:10px"></div></div>`:''}
    ${d.playins?.length?playinBox(d.playins):''}
    <div class="card" id="league-leaders"><h2>赛事榜单<span class="more">点表头切换排序</span></h2><div class="seg" id="lbtabs">${[['players','选手'],['heroes','英雄'],['teams','战队'],['mvp','游戏内MVP']].map(([k,t])=>`<button data-tab="${k}" class="${k===LG.tab?'on':''}">${t}</button>`).join('')}</div><div id="lbbox" style="margin-top:10px"></div></div>`;
  $$("#stseg button").forEach(b=>b.onclick=()=>{LG.standings=b.dataset.st;$$("#stseg button").forEach(x=>x.classList.toggle('on',x===b));lgSyncURL(id);paintStandings();});
  $$("#lbtabs button").forEach(b=>b.onclick=()=>{LG.tab=b.dataset.tab;$$("#lbtabs button").forEach(x=>x.classList.toggle('on',x===b));lgSyncURL(id);paintLB();});
  paintStandings();paintLB();
  if(window.matchMedia("(max-width:700px)").matches){
    const scroll=$(".bracket-card > .bracket-scroll"),first=scroll?.querySelector('[data-bracket="wb"]');
    if(first)scroll.scrollLeft=Math.max(0,first.offsetLeft-8);
  }
}
function lgQueryToState(q) {
  const p=new URLSearchParams(q);
  if(['players','heroes','teams','mvp'].includes(p.get('tab')))LG.tab=p.get('tab');
  if(p.get('st'))LG.standings=p.get('st');
  const min=parseInt(p.get('min'),10);if(Number.isFinite(min)&&min>=1)LG.minGames=min;
}
function lgSyncURL(id) {
  const p=new URLSearchParams({tab:LG.tab,st:LG.standings,min:LG.minGames});
  history.replaceState(null,'',`#/league/${encodeURIComponent(id)}?${p}`);
}

const NAV = { home: "#/home", leagues: "#/leagues", data: "#/data", teams: "#/teams",
              players: "#/players", heroes: "#/heroes" };

function parseHash() {
  const raw = (location.hash || "#/home").replace(/^#/, "");
  const [pathPart, queryPart = ""] = raw.split("?");
  const parts = pathPart.split("/").filter(Boolean);
  return { seg: parts[0] || "home", arg: parts[1] ? decodeURIComponent(parts[1]) : "", query: queryPart };
}

async function route() {
  hideHonourTooltip();
  const version = ++navigationId;
  const { seg, arg, query } = parseHash();
  const previousTabs = $(".match-game-tabs");
  const priorGameView = seg === "game" && previousTabs &&
    $$(".match-game-tab", previousTabs).some(a => a.getAttribute("href") === `#/game/${encodeURIComponent(arg)}`)
    ? {tabScrollLeft: previousTabs.scrollLeft, pageScrollTop: window.scrollY} : null;
  $("#app").dataset.page = seg;
  document.title = ({home:"首页", leagues:"赛事",league:"赛事详情",series:"比赛详情", data:"比赛数据",teams:"战队",team:"战队档案",players:"选手",player:"选手档案",heroes:"英雄",hero:"英雄数据",game:"单局详情"}[seg] || "首页") + " · KPL 数据站";
  if (!priorGameView) window.scrollTo({top:0,behavior:"instant"});
  let active = seg;
  if (seg === "team") active = "teams";
  if (seg === "player") active = "players";
  if (seg === "hero") active = "heroes";
  if (seg === "game") active = "data";
  if (seg === "league") active = "leagues";
  if (seg === "series") active = "leagues";
  $$("#nav a").forEach(a => {
    const on = a.getAttribute("href") === NAV[active];
    a.classList.toggle("on", on);
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  $("#app").innerHTML = `<div class="loading" role="status"><span class="load-mark"></span>正在加载数据<div class="skeleton-row"></div><div class="skeleton-row"></div><div class="skeleton-row"></div></div>`;
  try {
    if (seg === "data") {
      if (query) queryToState(query);
      else syncURL();          // 从别的页回到数据页：沿用内存里的筛选，并写回 URL
      return await renderDuelData(query);
    }
    if (seg === "leagues") return await renderLeagues();
    if (seg === "league") {
      if (query) lgQueryToState(query);
      return await renderLeague(arg);
    }
    if (seg === "teams") return await renderTeams();
    if (seg === "team") return await renderTeam(arg);
    if (seg === "players") return await renderPlayers();
    if (seg === "player") return await renderPlayer(arg);
    if (seg === "heroes") return await renderHeroes();
    if (seg === "hero") return await renderHero(arg);
    if (seg === "series") return await renderSeries(arg);
    if (seg === "game") return await renderGame(arg, priorGameView);
    return await renderHome();
  } catch (e) {
    if (version !== navigationId || e.name === "AbortError") return;
    $("#app").innerHTML = `<div class="errbox"><h2>暂时无法显示此页</h2><p>${esc(e.message)}</p><button class="retry-btn">重新加载</button></div>`;
    $(".retry-btn").onclick = route;
  }
}

function setScrollableTableHTML(box, html) {
  const previousLeft = box.querySelector(".table-scroll")?.scrollLeft || 0;
  box.innerHTML = html;
  if (previousLeft) {
    // Prepare the new table now so its new scroll container can inherit the position.
    prepareContent();
    const next = box.querySelector(".table-scroll");
    if (next) {
      next.scrollLeft = previousLeft;
      requestAnimationFrame(() => {
        if (box.isConnected && box.querySelector(".table-scroll") === next) next.scrollLeft = previousLeft;
      });
    }
  }
}

function prepareContent() {
  const root = $("#app");
  $$("table:not([data-prepared])", root).forEach(t => {
    t.dataset.prepared = "1";
    if (!t.tBodies[0]?.rows.length) {
      t.replaceWith(Object.assign(document.createElement("div"), {className:"empty2", textContent:"暂无已收录记录"}));
      return;
    }
    $$("th",t).forEach(th => {
      th.scope = "col";
      if (th.matches("[data-sort],[data-lb]")) {
        th.tabIndex = 0;
        th.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); th.click(); } };
      }
    });
    $$("tbody td",t).forEach(td => {
      if (!td.textContent.trim() && !td.children.length) {
        td.innerHTML = '<span class="unknown" title="未收录">—</span>';
      }
    });
    if (!t.parentElement.classList.contains("table-scroll")) {
      const wrap = document.createElement("div"); wrap.className = "table-scroll";
      wrap.tabIndex = 0; wrap.setAttribute("aria-label", "数据表格，可左右滚动");
      t.before(wrap); wrap.append(t);
    }
  });
  $$("img:not([data-prepared])", root).forEach(img => {
    img.dataset.prepared = "1"; if (!img.hasAttribute("loading")) img.loading = "lazy"; img.decoding = "async";
    if (!img.alt) img.alt = img.title || "";
    if (!img.getAttribute("src")) {
      img.removeAttribute("src"); img.classList.add("missing-image");
      img.setAttribute("aria-hidden", "true");
    }
  });
}
let prepareQueued = false;
new MutationObserver(records => {
  if (prepareQueued || !records.some(r => r.addedNodes.length)) return;
  prepareQueued = true;
  queueMicrotask(() => { prepareQueued = false; prepareContent(); });
}).observe($("#app"), {childList:true, subtree:true});

document.addEventListener("click", e => {
  const focus=e.target.closest("[data-bracket-focus]");
  if(focus){
    const card=focus.closest(".bracket-card"),target=card?.querySelector(`:scope > .bracket-scroll [data-bracket="${focus.dataset.bracketFocus}"]`);
    if(target)target.scrollIntoView({behavior:"smooth",block:"nearest",inline:"center"});
  }
  const jump = e.target.closest("[data-scroll]");
  if (jump) document.getElementById(jump.dataset.scroll)?.scrollIntoView({behavior:"smooth", block:"start"});
  if (e.target.closest(".skip-link")) { e.preventDefault(); $("#main-content").focus(); }
});

async function boot() {
  try {
    const playerVisuals = await fetch("/assets/player-portraits/presentation.json", {cache:"no-cache"});
    PLAYER_PRESENTATION = playerVisuals.ok ? await playerVisuals.json() : {};
    S.meta = await api("/meta");
    const localIcons = await fetch("/assets/leagues/local-icons.json", {cache:"no-cache"});
    EVENT_ICON_OVERRIDES = localIcons.ok ? await localIcons.json() : {};
    const eventCatalog = await api("/leagues");
    S.leagueCatalog = eventCatalog.leagues || [];
    const eventIcons = new Map((eventCatalog.leagues || []).map(l => [String(l.league_id), l.icon || ""]));
    S.meta.leagues.forEach(l => { l.icon = eventIcons.get(String(l.league_id)) || ""; });
  } catch (e) {
    $("#app").innerHTML = `<div class="errbox">加载失败：<b>${esc(e.message)}</b>
      <div class="note">请检查网络连接后刷新重试。</div></div>`;
    return;
  }
  paintTop();
  window.addEventListener("hashchange", route);
  route();
}

boot();

