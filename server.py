#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""KPL 数据站 —— 后端（只依赖 Python 标准库）

    python server.py            # 默认 http://127.0.0.1:8000

数据全部来自同目录的 kpl.db（统一局表 games_all / game_heroes / game_players）。
前端在 web/ 下，纯静态，无需构建。

设计要点：
  * 「数据页」是核心：/api/games 的返回**随筛选条件变形**——
      不选选手/英雄 → 一行一局；
      选了选手     → 一行 = 该选手在该局的表现；
      选了英雄     → 一行 = 该英雄在该局的出场。
  * 多选语义：同维度内 OR，跨维度 AND。
"""

from __future__ import annotations

import json
from data_query import api_query, api_options, clear_api_query_cache
import gzip
import hashlib
import mimetypes
import os
import re
import sqlite3
import sys
import threading
import time
import urllib.parse
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
DB = os.path.join(HERE, "kpl.db")
WEB = os.path.join(HERE, "web")

PORT = int(os.environ.get("KPL_PORT", "8000"))

POSITIONS = ["对抗路", "打野", "中路", "发育路", "游走"]


def _load_fmvp_manual() -> dict:
    """官方 FMVP 人工核验表（data/fmvp_manual.json），逐届与官方战报/
    玩加盘点交叉核对过。只收官方颁发的总决赛 MVP，不放推导值。"""
    p = os.path.join(HERE, "data", "fmvp_manual.json")
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
        return {k: v for k, v in d.items() if not k.startswith("_")}
    except (OSError, json.JSONDecodeError):
        return {}


FMVP_MANUAL = _load_fmvp_manual()


def _load_fmvp_skins() -> dict:
    """逐届核实的 FMVP 专属皮肤或已选英雄（data/fmvp_skins.json）。"""
    p = os.path.join(HERE, "data", "fmvp_skins.json")
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
        return {k: v for k, v in d.items() if not k.startswith("_")}
    except (OSError, json.JSONDecodeError):
        return {}


FMVP_SKINS = _load_fmvp_skins()


def _load_player_portraits() -> dict:
    p = os.path.join(HERE, "data", "player_portraits.json")
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
        return {k: v for k, v in d.items() if not k.startswith("_")}
    except (OSError, json.JSONDecodeError):
        return {}


PLAYER_PORTRAITS = _load_player_portraits()
with open(os.path.join(HERE, "data", "player_competition_names.json"), encoding="utf-8") as _names_file:
    PLAYER_COMPETITION_NAMES = json.load(_names_file)


def _selection_award_index():
    """Reviewed profile honours are independent of the game-database rebuild."""
    path = os.path.join(HERE, 'data', 'player_selection_awards.json')
    with open(path, encoding='utf-8') as f:
        records = json.load(f)['records']
    index = {}
    for record in records:
        index.setdefault(record['player_key'], []).append(record)
    return index


PLAYER_SELECTION_AWARDS = _selection_award_index()


def selection_honours(con, key):
    result = {kind: [] for kind in ('annual_best', 'annual_selection',
                                  'legacy_annual_selection', 'season_selection')}
    for row in PLAYER_SELECTION_AWARDS.get(key, []):
        award = dict(row)
        tid = award['team_id']
        teams = team_map(con, award['league_id'])
        icon = teams.get(tid, {}).get('icon', '')
        badge = _apply_historical_team_icons({tid: {
            'team_id': tid, 'name': award['team_name'], 'icon': icon}}).get(tid, {})
        award['team_icon'] = badge.get('icon', '')
        result[award['award_type']].append(award)
    for items in result.values():
        items.sort(key=lambda a: (a['year'], a['season_order']), reverse=True)
    return result


def _has_cjk(s: str) -> bool:
    return bool(s and re.search(r"[\u3400-\u9fff]", s))


def _apply_player_display(row: dict) -> dict:
    """Prefer a sourced Chinese LP local name for LP-only player profiles."""
    if row.get("segments") == "liquipedia" and _has_cjk(row.get("local_name", "")):
        row["current_name"] = row["local_name"]
    portrait = PLAYER_PORTRAITS.get(row.get("player_key", ""), {})
    if portrait.get("display_name"):
        row["current_name"] = portrait["display_name"]
    if portrait.get("url"):
        row["avatar_url"] = portrait["url"]
    competition_name = PLAYER_COMPETITION_NAMES.get(row.get("player_key", ""), {})
    if competition_name.get("name"):
        row["current_name"] = competition_name["name"]
    row.pop("local_name", None)
    return row

_local = threading.local()
_cache: dict = {}          # 轻量进程内缓存：key -> (时间戳, 值)
_clock = threading.Lock()


def cached(key: str, ttl: float, build):
    """进程内 TTL 缓存。meta / leagues 这类聚合每次重算要扫全表，缓存一下友好很多。

    注意：**构建过程不能持锁**。cached 之间会嵌套（api_leagues 的 build 里要
    team_map → cached("teammap")），而 _clock 是不可重入的 Lock ——
    早先在锁内调 build()，第一次请求 /api/leagues 就直接死锁挂住整个进程。
    宁可并发时重复算一次，也不能持锁嵌套。
    """
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]
    val = build()
    with _clock:
        _cache[key] = (time.time(), val)
    return val


def db() -> sqlite3.Connection:
    """每线程一个连接。"""
    con = getattr(_local, "con", None)
    if con is None:
        con = sqlite3.connect(DB)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA query_only=ON")
        _local.con = con
    return con


# ---------------------------------------------------------------- 工具


def as_list(v: str | None) -> list[str]:
    if not v:
        return []
    return [x for x in (s.strip() for s in v.split(",")) if x]


def ph(n: int) -> str:
    """生成 n 个占位符。"""
    return ",".join("?" * n)


def hero_maps(con) -> tuple[dict, dict, dict]:
    name, icon = {}, {}
    for r in con.execute("SELECT hero_id, hero_name, hero_icon FROM heroes"):
        name[r["hero_id"]] = r["hero_name"]
        icon[r["hero_id"]] = r["hero_icon"]
    return name, icon, {}


def has_table(con, name: str) -> bool:
    return con.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
    ).fetchone() is not None


def team_rename_edges() -> list[tuple[str, str, str]]:
    """Only verified brand/name changes belong to one profile; seat transfers stay separate."""
    path = os.path.join(HERE, "data", "team_names.json")
    try:
        with open(path, encoding="utf-8") as f:
            entries = json.load(f).get("succession", [])
        return [(str(src), str(dst), str(when)) for src, dst, when, kind, *_ in entries
                if kind == "rename"]
    except (OSError, ValueError, TypeError):
        return []


def canonical_team_id(tid: str) -> str:
    edges = team_rename_edges()
    seen = set()
    while tid not in seen:
        seen.add(tid)
        nxt = next((dst for src, dst, _ in edges if src == tid), "")
        if not nxt:
            break
        tid = nxt
    return tid


def team_lineage_ids(tid: str) -> list[str]:
    """Return a team's verified rename lineage, current ID first."""
    root = canonical_team_id(tid)
    edges = team_rename_edges()
    lineage = {root}
    changed = True
    while changed:
        changed = False
        for src, dst, _ in edges:
            if src in lineage or dst in lineage:
                before = len(lineage)
                lineage.update((src, dst))
                changed |= len(lineage) != before
    return [root, *sorted(lineage - {root})]


# ---------------------------------------------------------------- 查询构造


class Filters:
    """把 query string 解析成一组 WHERE 条件（作用于 games_all 别名 g）。"""

    def __init__(self, q: dict[str, list[str]]):
        def one(k, d=""):
            v = q.get(k)
            return v[0] if v else d

        self.leagues = as_list(one("league"))
        self.kpl_only = "__kpl__" in self.leagues
        self.leagues = [x for x in self.leagues if x != "__kpl__"]
        excluded_leagues = as_list(one("exclude_league_ids"))
        self.exclude_kpl = "__kpl__" in excluded_leagues
        self.exclude_leagues = [x for x in excluded_leagues if x != "__kpl__"]
        self.teams = list(dict.fromkeys(
            member for requested in as_list(one("team"))
            for member in team_lineage_ids(requested)))
        self.players = as_list(one("player"))
        self.heroes = as_list(one("hero"))
        self.positions = as_list(one("position"))
        self.sources = as_list(one("source"))
        self.year_from = one("year_from")
        self.year_to = one("year_to")
        self.bp = one("bp", "any")        # any | pick | ban
        self.excludes = {k: one(f"exclude_{k}") == "1" for k in
                         ("league", "team", "player", "hero", "position", "year", "bp")}
        self.page = max(1, int(one("page", "1") or 1))
        self.size = min(200, max(5, int(one("size", "50") or 50)))
        self.sort = one("sort", "date")
        self.order = one("order", "desc")
        self.mode = "game"
        self.view = one("view")
        try:
            raw = json.loads(one("relations", "[]"))
        except (ValueError, TypeError):
            raw = []
        self.relations = []
        selected = {"team": set(as_list(one("team"))), "player": set(self.players),
                    "hero": set(self.heroes)}
        allowed = {("team", "opponent_team"): "team", ("player", "own_team"): "team",
                   ("player", "opponent_team"): "team", ("player", "opponent_player"): "player",
                   ("hero", "owner_player"): "player", ("hero", "opponent_player"): "player"}
        for r in raw[:100] if isinstance(raw, list) else []:
            if not isinstance(r, dict):
                continue
            kind, ident, rel, target = (str(r.get(k, "")) for k in ("kind", "id", "rel", "target"))
            target_kind = allowed.get((kind, rel))
            if (target_kind and ident in selected[kind] and target in selected[target_kind]
                    and not (kind == target_kind and ident == target)):
                self.relations.append(dict(kind=kind, id=ident, rel=rel, target=target))

    def relation_predicate(self, r, alias):
        """Bind a relationship to an actual player/BP row, using recorded camps only."""
        rel, target = r["rel"], r["target"]
        if rel in ("own_team", "opponent_team"):
            ids = team_lineage_ids(target)
            camp1, camp2 = (1, 2) if rel == "own_team" else (2, 1)
            return (f"(({alias}.camp={camp1} AND g.team1_id IN ({ph(len(ids))})) OR "
                    f"({alias}.camp={camp2} AND g.team2_id IN ({ph(len(ids))})))", ids + ids)
        opposite = "<>" if rel == "opponent_player" else "="
        hero = f" AND {alias}.is_ban=0" if r["kind"] == "hero" else ""
        matching_hero = f" AND rq.hero_id={alias}.hero_id" if rel == "owner_player" else ""
        return (f"({alias}.camp IN (1,2){hero} AND EXISTS (SELECT 1 FROM game_players rq "
                f"WHERE rq.game_id=g.game_id AND rq.player_key=? AND rq.camp IN (1,2) "
                f"AND rq.camp{opposite}{alias}.camp{matching_hero}))", [target])

    def relationship_where(self):
        clauses, args = [], []
        for r in self.relations:
            if r["kind"] == "team":
                own, target = team_lineage_ids(r["id"]), team_lineage_ids(r["target"])
                clauses.append(f"((g.team1_id IN ({ph(len(own))}) AND g.team2_id IN ({ph(len(target))})) "
                               f"OR (g.team2_id IN ({ph(len(own))}) AND g.team1_id IN ({ph(len(target))})))")
                args += own + target + own + target
            else:
                table, alias, col = (("game_players", "rp", "player_key") if r["kind"] == "player"
                                     else ("game_heroes", "rh", "hero_id"))
                pred, values = self.relation_predicate(r, alias)
                clauses.append(f"EXISTS (SELECT 1 FROM {table} {alias} WHERE {alias}.game_id=g.game_id "
                               f"AND {alias}.{col}=? AND {pred})")
                args += [r["id"]] + values
        return clauses, args

    def player_row_relations(self):
        """Keep expanded player rows consistent with both outgoing and incoming relations."""
        clauses, args = [], []
        for r in self.relations:
            if r["kind"] == "player":
                pred, values = self.relation_predicate(r, "p")
                clauses.append(f"(p.player_key<>? OR {pred})")
                args += [r["id"]] + values
            elif r["kind"] == "hero":
                if r["rel"] == "owner_player":
                    clauses.append("(p.player_key<>? OR p.hero_id=?)")
                    args += [r["target"], r["id"]]
                else:
                    clauses.append("(p.player_key<>? OR EXISTS (SELECT 1 FROM game_heroes ri "
                                   "WHERE ri.game_id=g.game_id AND ri.hero_id=? AND ri.is_ban=0 "
                                   "AND ri.camp IN (1,2) AND p.camp IN (1,2) AND ri.camp<>p.camp))")
                    args += [r["target"], r["id"]]
        return clauses, args

    def resolve_mode(self) -> str:
        """结果表的形态：选了选手 → 一行是该选手在该局的表现；
        否则选了英雄 → 一行是该英雄在该局的出场；都没有 → 一行一局。"""
        if self.view in ("game", "player", "hero"):
            return self.view
        if self.players:
            return "player"
        if self.heroes:
            return "hero"
        return "game"

    def where(self, *, include_players: bool = True,
              include_positions: bool = True,
              include_heroes: bool = True) -> tuple[str, list]:
        """返回 (SQL 片段, 参数)，只管 games_all（别名 g）上的条件。

        player / hero 形态下，调用方会在展开出来的表（game_players p / game_heroes h）
        上直接过滤，此时必须把对应开关关掉——否则同一个筛选会被算两遍：
        英雄条件重复一次会让 game_heroes 的 count 从 14ms 涨到 860ms（实测 60 倍）。
        """
        c: list[str] = []
        a: list = []
        kpl_clause = "(g.league_id LIKE 'L:King Pro League/%' OR g.league_name LIKE '%年度总决赛%' "
        kpl_clause += "OR (g.league_name LIKE '%KPL%' AND g.league_name NOT LIKE '%杯%' "
        kpl_clause += "AND g.league_name NOT LIKE '%选拔%'))"
        if self.kpl_only:
            c.append(kpl_clause)
        if self.exclude_kpl:
            c.append(f"NOT {kpl_clause}")
        if self.leagues:
            c.append(f"g.league_id IN ({ph(len(self.leagues))})")
            a += self.leagues
        if self.exclude_leagues:
            c.append(f"g.league_id NOT IN ({ph(len(self.exclude_leagues))})")
            a += self.exclude_leagues
        if self.teams:
            team_expr = f"(g.team1_id IN ({ph(len(self.teams))}) OR g.team2_id IN ({ph(len(self.teams))}))"
            c.append(f"NOT {team_expr}" if self.excludes["team"] else team_expr)
            a += self.teams + self.teams
        if self.sources:
            c.append(f"g.source IN ({ph(len(self.sources))})")
            a += self.sources
        if self.year_from:
            c.append("g.year < ?" if self.excludes["year"] and not self.year_to else "g.year >= ?")
            a.append(int(self.year_from))
        if self.year_to:
            c.append("g.year > ?" if self.excludes["year"] and not self.year_from else "g.year <= ?")
            a.append(int(self.year_to))
        if self.year_from and self.year_to and self.excludes["year"]:
            c[-2:] = ["(g.year < ? OR g.year > ?)"]
        if self.players and include_players:
            c.append(f"{'NOT ' if self.excludes['player'] else ''}EXISTS (SELECT 1 FROM game_players p WHERE p.game_id=g.game_id "
                     f"AND p.player_key IN ({ph(len(self.players))}))")
            a += self.players
        if self.positions and include_positions:
            c.append(f"{'NOT ' if self.excludes['position'] else ''}EXISTS (SELECT 1 FROM game_players p2 WHERE p2.game_id=g.game_id "
                     f"AND p2.position_desc IN ({ph(len(self.positions))}))")
            a += self.positions
        if self.heroes and include_heroes:
            # 这里必须用 IN (子查询)，不能用 EXISTS：
            # EXISTS 形式下 SQLite 会选单列 idx_gh_hero(hero_id) 对每一行逐行探测
            # （1269 行 × 该英雄全部 1947 条），一次「选手+英雄」查询要 8 秒；
            # 换成 IN 后先把该英雄的 game_id 收成一个集合，同查询 15ms。
            ban = {"any": "IN (0,1)", "pick": "= 0", "ban": "= 1"}.get(self.bp, "IN (0,1)")
            if self.excludes["bp"] and self.bp != "any":
                ban = "= 1" if self.bp == "pick" else "= 0"
            operator = "NOT IN" if self.excludes["hero"] else "IN"
            c.append(f"g.game_id {operator} (SELECT h.game_id FROM game_heroes h "
                     f"WHERE h.hero_id IN ({ph(len(self.heroes))}) AND h.is_ban {ban})")
            a += self.heroes
        rel_clauses, rel_args = self.relationship_where()
        c += rel_clauses
        a += rel_args
        return (" AND ".join(c) if c else "1=1"), a


SORT_COLS = {
    "date": "g.date",
    "duration": "g.duration_sec",
    "league": "g.league_name",
}


def order_by(f: "Filters") -> str:
    """排序表达式。时长排序时把「未知时长(0)」永远排到末尾，
    否则 2016-2018 那批没时长的局会把升序结果全占满。"""
    col = SORT_COLS.get(f.sort, "g.date")
    direction = "ASC" if f.order == "asc" else "DESC"
    if f.sort == "duration":
        return f"(g.duration_sec=0) ASC, {col} {direction}"
    return f"{col} {direction}"


# ---------------------------------------------------------------- 各接口


def api_meta(con) -> dict:
    def build() -> dict:
        leagues = [dict(r) for r in con.execute("""
            SELECT g.league_id, g.league_name, g.year, g.source, count(*) n
            FROM games_all g GROUP BY g.league_id
            ORDER BY g.year DESC, g.league_name""")]
        years = [dict(r) for r in con.execute(
            "SELECT year, count(*) n FROM games_all GROUP BY year ORDER BY year")]
        pos = [dict(r) for r in con.execute("""
            SELECT position_desc name, count(DISTINCT game_id) n FROM game_players
            WHERE position_desc IN ({}) GROUP BY 1 ORDER BY n DESC""".format(
            ph(len(POSITIONS))), POSITIONS)]
        t = dict(con.execute("""
            SELECT (SELECT count(*) FROM games_all) AS games,
                   (SELECT max(date) FROM games_all) AS latest_date,
                   (SELECT count(*) FROM games_all WHERE source='official') AS official,
                   (SELECT count(*) FROM games_all WHERE source='liquipedia') AS liquipedia,
                   (SELECT count(*) FROM games_all WHERE source='wanplus') AS wanplus,
                   (SELECT count(*) FROM teams_all) AS teams_all,
                   (SELECT count(*) FROM teams_all t WHERE EXISTS (
                       SELECT 1 FROM games_all g WHERE g.team1_id=t.team_id OR g.team2_id=t.team_id)) AS teams_with_games,
                   (SELECT count(*) FROM players_unified) AS players,
                   (SELECT count(*) FROM players_unified u WHERE EXISTS (
                       SELECT 1 FROM game_players p WHERE p.player_key=u.player_key)) AS players_with_games,
                   (SELECT count(*) FROM heroes) AS heroes,
                   (SELECT count(DISTINCT game_id) FROM game_heroes) AS bp_games,
                   (SELECT count(*) FROM game_players) AS player_rows""").fetchone())
        old_ids = sorted({src for src, _, _ in team_rename_edges()})
        if old_ids:
            marks = ph(len(old_ids))
            hidden = con.execute(
                f"SELECT count(*) FROM teams_all WHERE team_id IN ({marks})", old_ids).fetchone()[0]
            with_games = con.execute(f"""
                SELECT count(*) FROM teams_all t WHERE t.team_id IN ({marks}) AND EXISTS
                (SELECT 1 FROM games_all g WHERE g.team1_id=t.team_id OR g.team2_id=t.team_id)
            """, old_ids).fetchone()[0]
            t["teams_all"] -= hidden
            t["teams_with_games"] -= with_games
        return {"leagues": leagues, "years": years, "positions": pos, "totals": t}
    return cached("meta", 300.0, build)


def api_lookup(con, kind: str, q: str, page: int, size: int, sort: str) -> dict:
    """实体下拉/列表：teams | players | heroes"""
    off = (page - 1) * size
    like = f"%{q}%" if q else "%"
    if kind == "teams":
        edges = team_rename_edges()
        predecessors = sorted({src for src, dst, _ in edges if canonical_team_id(src) != src})
        if q:
            qfold = q.casefold()
            for src, dst, _ in edges:
                former = con.execute("SELECT team_name,abbr FROM teams_all WHERE team_id=?", (src,)).fetchone()
                if former and any(qfold in (value or "").casefold() for value in former):
                    canonical = canonical_team_id(src)
                    current = con.execute("SELECT team_name FROM teams_all WHERE team_id=?", (canonical,)).fetchone()
                    if current:
                        q = current[0]
                        like = f"%{q}%"
                    break
        excluded = f" AND t.team_id NOT IN ({ph(len(predecessors))})" if predecessors else ""
        pred_args = predecessors
        total = con.execute(
            f"""SELECT count(*) FROM teams_all t
               WHERE (t.team_name LIKE ? OR t.abbr LIKE ?){excluded}
                 AND EXISTS (SELECT 1 FROM games_all g
                             WHERE g.team1_id=t.team_id OR g.team2_id=t.team_id)""",
            (like, like, *pred_args)).fetchone()[0]
        rows = [dict(r) for r in con.execute(f"""
            SELECT t.team_id, t.team_name, t.abbr, t.icon, t.source,
                   (SELECT count(*) FROM games_all g
                     WHERE g.team1_id=t.team_id OR g.team2_id=t.team_id) AS games,
                   (SELECT count(*) FROM games_all g
                     WHERE (g.team1_id=t.team_id OR g.team2_id=t.team_id)
                       AND ((g.winner_camp=1 AND g.team1_id=t.team_id)
                         OR (g.winner_camp=2 AND g.team2_id=t.team_id))) AS wins
            FROM teams_all t
            WHERE (t.team_name LIKE ? OR t.abbr LIKE ?){excluded}
              AND EXISTS (SELECT 1 FROM games_all g
                          WHERE g.team1_id=t.team_id OR g.team2_id=t.team_id)
            ORDER BY games DESC, t.team_name LIMIT ? OFFSET ?""",
            (like, like, *pred_args, size, off))]
        for row in rows:
            lineage = team_lineage_ids(row["team_id"])
            if len(lineage) > 1:
                marks = ph(len(lineage))
                row.update(dict(con.execute(f"""
                    SELECT count(*) AS games,
                           sum(CASE WHEN (winner_camp=1 AND team1_id IN ({marks}))
                                         OR (winner_camp=2 AND team2_id IN ({marks}))
                                    THEN 1 ELSE 0 END) AS wins
                    FROM games_all WHERE team1_id IN ({marks}) OR team2_id IN ({marks})
                """, lineage * 4).fetchone()))
    elif kind == "players":
        total = con.execute(
            """SELECT count(*) FROM players_unified u LEFT JOIN lp_players lp ON lp.lp_id=u.lp_id
               WHERE (u.current_name LIKE ? OR u.real_name LIKE ? OR u.lp_aliases LIKE ? OR lp.local_id LIKE ?)
                 AND EXISTS (SELECT 1 FROM game_players p WHERE p.player_key=u.player_key)""",
            (like, like, like, like)).fetchone()[0]
        if has_table(con, "player_agg"):
            # 聚合量已物化在 player_agg（build_games_all.py 建）。
            # 以前这里是 4 个相关子查询，818 人各跑一遍索引查找 + 临时排序，
            # 列表接口要 1.7s；改成 join 后约 2ms。注意 agg 侧已排除空 player_key。
            rows = [dict(r) for r in con.execute("""
                SELECT u.player_key, u.current_name, u.real_name, u.country, u.roles, u.segments,
                       coalesce(lp.local_id, '') AS local_name,
                       coalesce(p.player_icon, '') AS avatar_url,
                       u.openid, u.lp_id,
                       coalesce(a.games, 0) AS games,
                       coalesce(a.mvps, 0) AS mvps,
                       coalesce(a.seasons, 0) AS seasons,
                       coalesce(a.main_role, '') AS main_role
                FROM players_unified u
                LEFT JOIN players p ON p.openid = u.openid
                LEFT JOIN lp_players lp ON lp.lp_id=u.lp_id
                JOIN player_agg a ON a.player_key = u.player_key AND a.games > 0
                WHERE (u.current_name LIKE ? OR u.real_name LIKE ? OR u.lp_aliases LIKE ? OR lp.local_id LIKE ?)
                  AND EXISTS (SELECT 1 FROM game_players p WHERE p.player_key=u.player_key)
                ORDER BY games DESC, u.current_name LIMIT ? OFFSET ?""",
                (like, like, like, like, size, off))]
            lt = last_team_map(con)
            for r in rows:
                t = lt.get(r["player_key"])
                r["team_id"] = t["team_id"] if t else ""
                r["team_name"] = t["team_name"] if t else ""
        else:
            rows = [dict(r) for r in con.execute("""
                SELECT u.player_key, u.current_name, u.real_name, u.country, u.roles, u.segments,
                       coalesce(lp.local_id, '') AS local_name,
                       coalesce(p.player_icon, '') AS avatar_url,
                       u.openid, u.lp_id,
                       (SELECT count(DISTINCT p.game_id) FROM game_players p
                         WHERE p.player_key=u.player_key) AS games,
                       (SELECT count(*) FROM game_players p
                         WHERE p.player_key=u.player_key AND p.is_mvp=1) AS mvps,
                       (SELECT count(DISTINCT g.league_id) FROM game_players p
                         JOIN games_all g ON g.game_id=p.game_id
                         WHERE p.player_key=u.player_key) AS seasons,
                       (SELECT p.position_desc FROM game_players p
                         WHERE p.player_key=u.player_key
                           AND p.position_desc NOT IN ('', '未知')
                         GROUP BY p.position_desc ORDER BY count(*) DESC LIMIT 1) AS main_role
                FROM players_unified u
                LEFT JOIN players p ON p.openid = u.openid
                LEFT JOIN lp_players lp ON lp.lp_id=u.lp_id
                WHERE (u.current_name LIKE ? OR u.real_name LIKE ? OR u.lp_aliases LIKE ? OR lp.local_id LIKE ?)
                  AND EXISTS (SELECT 1 FROM game_players p WHERE p.player_key=u.player_key)
                ORDER BY games DESC, u.current_name LIMIT ? OFFSET ?""",
                (like, like, like, like, size, off))]
    else:  # heroes
        total = con.execute("SELECT count(*) FROM heroes").fetchone()[0]
        rows = [dict(r) for r in con.execute("""
            SELECT h.hero_id, h.hero_name, h.hero_icon,
                   (SELECT count(*) FROM game_heroes x WHERE x.hero_id=h.hero_id AND x.is_ban=0) picks,
                   (SELECT count(*) FROM game_heroes x WHERE x.hero_id=h.hero_id AND x.is_ban=1) bans
            FROM heroes h ORDER BY picks DESC LIMIT ? OFFSET ?""", (size, off))]
        for r in rows:
            p, b = r["picks"], r["bans"]
            r["appear"] = p + b
    if kind == "teams":
        for r in rows:
            ids = team_lineage_ids(r["team_id"])
            marks = ph(len(ids))
            r["known_games"] = con.execute(f"SELECT count(*) FROM games_all WHERE "
                f"(team1_id IN ({marks}) OR team2_id IN ({marks})) AND winner_camp IN (1,2)",
                ids * 2).fetchone()[0]
    elif kind == "players":
        # Coverage is shared across list pages; don't rescan every selected player's
        # career on every search. Keep missing keys NULL rather than zero.
        mvp_counts = cached("official_player_mvps", 300.0, lambda: {
            r["player_key"]: r["mvps"] for r in con.execute(
                "SELECT p.player_key, sum(p.is_mvp) mvps FROM game_players p "
                "JOIN games_all g ON g.game_id=p.game_id WHERE g.source='official' "
                "AND p.player_key<>'' GROUP BY p.player_key")})
        for r in rows:
            _apply_player_display(r)
            r["mvps"] = mvp_counts.get(r["player_key"])
    return {"total": total, "page": page, "size": size, "rows": rows}


def api_games(con, f: Filters) -> dict:
    hname, hicon, _ = hero_maps(con)
    # 结果表形态决定用哪套 WHERE：展开出来的表上已经能直接过滤的维度，
    # 就不再在 games_all 上重复做一次 EXISTS（否则同一条件算两遍，慢数倍）。
    f.mode = f.resolve_mode()
    if f.mode == "player":
        where, args = f.where(include_players=False, include_positions=False)
    elif f.mode == "hero":
        where, args = f.where(include_heroes=False)
    else:
        where, args = f.where()
    off = (f.page - 1) * f.size
    ob = order_by(f)

    if f.mode == "player":
        base_from = "FROM game_players p JOIN games_all g ON g.game_id=p.game_id"
        player_op = "NOT IN" if f.excludes["player"] else "IN"
        cond = where + (f" AND p.player_key {player_op} ({ph(len(f.players))})" if f.players else "")
        extra = list(f.players)
        if f.positions:
            pos_op = "NOT IN" if f.excludes["position"] else "IN"
            cond += f" AND p.position_desc {pos_op} ({ph(len(f.positions))})"
            extra += f.positions
        row_clauses, row_args = f.player_row_relations()
        if row_clauses:
            cond += " AND " + " AND ".join(row_clauses)
            extra += row_args
        # 英雄条件不在这里重复加：where() 已用 IN(子查询) 处理过一次。
        # 早先这里又加了一个 EXISTS，同一个筛选算两遍、别名 h 还撞车，
        # 「选手+英雄」查询要 17 秒。
        total = con.execute(f"SELECT count(*) {base_from} WHERE {cond}",
                            args + extra).fetchone()[0]
        rows = [dict(r) for r in con.execute(f"""
            SELECT g.game_id, g.date, g.league_id, g.league_name, g.year, g.stage, g.source,
                   g.team1_id, g.team2_id, g.team1_name, g.team2_name, g.winner_camp,
                   g.duration_sec, g.vod,
                   p.camp, p.player_name, p.player_key, p.hero_id, p.position_desc,
                   p.kill_num, p.death_num, p.assist_num, p.kda, p.gold, p.hurt_total,
                   p.hurt_to_hero_total,
                   CASE WHEN dmg.player_count = 5 AND dmg.damage_count = 5
                        THEN 100.0 * p.hurt_to_hero_total / NULLIF(dmg.team_damage, 0)
                        ELSE NULL END AS hurt_to_hero_total_rate,
                   p.participation_rate, p.mvp_score,
                   p.is_mvp, p.is_lose_mvp
            {base_from}
            LEFT JOIN (
                SELECT game_id, camp, count(*) AS player_count,
                       count(hurt_to_hero_total) AS damage_count,
                       sum(hurt_to_hero_total) AS team_damage
                FROM game_players GROUP BY game_id, camp
            ) dmg ON dmg.game_id = p.game_id AND dmg.camp = p.camp
            WHERE {cond}
            ORDER BY {ob}, g.game_id LIMIT ? OFFSET ?""",
            args + extra + [f.size, off])]

    elif f.mode == "hero":
        ban = {"any": "IN (0,1)", "pick": "= 0", "ban": "= 1"}.get(f.bp, "IN (0,1)")
        hero_op = "NOT IN" if f.excludes["hero"] else "IN"
        cond = where + f" AND h.is_ban {ban}" + (f" AND h.hero_id {hero_op} ({ph(len(f.heroes))})"
                        if f.heroes else "")
        extra = list(f.heroes)
        bf = "FROM game_heroes h JOIN games_all g ON g.game_id=h.game_id"
        total = con.execute(f"SELECT count(*) {bf} WHERE {cond}",
                            args + extra).fetchone()[0]
        rows = [dict(r) for r in con.execute(f"""
            SELECT g.game_id, g.date, g.league_id, g.league_name, g.year, g.source,
                   g.team1_id, g.team2_id, g.team1_name, g.team2_name, g.winner_camp,
                   g.duration_sec, g.vod,
                   h.hero_id, h.is_ban, h.camp,
                   p.player_name AS user_name, p.player_key AS user_key, p.kda
            {bf}
            LEFT JOIN game_players p
                   ON p.game_id=h.game_id AND p.hero_id=h.hero_id AND p.camp=h.camp
            WHERE {cond}
            ORDER BY {ob}, g.game_id LIMIT ? OFFSET ?""",
            args + extra + [f.size, off])]

    else:
        total = con.execute(
            f"SELECT count(*) FROM games_all g WHERE {where}", args).fetchone()[0]
        rows = [dict(r) for r in con.execute(f"""
            SELECT g.game_id, g.date, g.league_id, g.league_name, g.year, g.stage, g.source,
                   g.team1_id, g.team2_id, g.team1_name, g.team2_name,
                   g.winner_camp, g.duration_sec, g.bo, g.vod, g.match_key
            FROM games_all g WHERE {where}
            ORDER BY {ob}, g.game_id LIMIT ? OFFSET ?""",
            args + [f.size, off])]

    # 给本页的局补 BP 摘要 + 英雄名
    ids = [r["game_id"] for r in rows]
    bp: dict[str, dict] = {}
    if ids:
        for r in con.execute(f"""
                SELECT game_id, camp, is_ban, hero_id FROM game_heroes
                WHERE game_id IN ({ph(len(ids))}) ORDER BY is_ban, camp, slot""", ids):
            d = bp.setdefault(r["game_id"], {"1": {"pick": [], "ban": []},
                                             "2": {"pick": [], "ban": []}})
            k = "ban" if r["is_ban"] else "pick"
            d[str(r["camp"])][k].append(r["hero_id"])
    for r in rows:
        d = bp.get(r["game_id"], {})
        r["bp"] = d
        if r.get("hero_id"):
            r["hero_name"] = hname.get(r["hero_id"], str(r["hero_id"]))

    # 默认模式下补官方接口提供的游戏结算 MVP 标记；它不代表赛事官方评选。
    if f.mode == "game" and ids:
        mvp: dict[str, dict] = {}
        for r in con.execute(f"""
                SELECT game_id, player_name, hero_id, camp, kda FROM game_players
                WHERE is_mvp=1 AND game_id IN ({ph(len(ids))})""", ids):
            mvp[r["game_id"]] = {"name": r["player_name"],
                                 "hero": hname.get(r["hero_id"], ""),
                                 "camp": r["camp"], "kda": r["kda"]}
        for r in rows:
            r["mvp"] = mvp.get(r["game_id"])

    # 只回传本页行里出现的英雄图标，避免每次把全量 133 个英雄字典塞进响应
    used: set[int] = set()
    for r in rows:
        if r.get("hero_id"):
            used.add(r["hero_id"])
        for camp in ("1", "2"):
            cell = (r.get("bp") or {}).get(camp) or {}
            used.update(cell.get("pick") or [])
            used.update(cell.get("ban") or [])
    return {"total": total, "page": f.page, "size": f.size, "mode": f.mode,
            "rows": rows,
            "heroes": {str(h): {"name": hname.get(h, str(h)),
                                "icon": hicon.get(h, "")} for h in used}}


def api_game(con, gid: str) -> dict:
    g = con.execute("SELECT * FROM games_all WHERE game_id=?", (gid,)).fetchone()
    if not g and con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='game_id_aliases'").fetchone():
        alias = con.execute("SELECT game_id FROM game_id_aliases WHERE alias_id=?", (gid,)).fetchone()
        if alias:
            gid = alias[0]
            g = con.execute("SELECT * FROM games_all WHERE game_id=?", (gid,)).fetchone()
    if not g:
        return {"error": "not found"}
    hname, hicon, _ = hero_maps(con)
    bp = {"1": [], "2": []}
    for r in con.execute("""SELECT camp, is_ban, hero_id FROM game_heroes
                            WHERE game_id=? ORDER BY is_ban, camp, slot""", (gid,)):
        bp[str(r["camp"])].append({"hero_id": r["hero_id"], "is_ban": r["is_ban"],
                                   "name": hname.get(r["hero_id"], ""),
                                   "icon": hicon.get(r["hero_id"], "")})
    # 选手按 上(对抗路)->打野->中(中路)->射(发育路)->辅(游走) 排，
    # slot 是入场顺序、可读性差；LP 段没位置字段，slot 兜底。
    players = [dict(r) for r in con.execute("""
        SELECT * FROM game_players WHERE game_id=? ORDER BY camp,
          CASE position_desc WHEN '对抗路' THEN 1 WHEN '打野' THEN 2
            WHEN '中路' THEN 3 WHEN '发育路' THEN 4 WHEN '游走' THEN 5
            ELSE 6 END, slot""", (gid,))]
    # 只在五名选手伤害数据齐全时计算队内占比，避免不完整分母带来误导。
    for camp in (1, 2):
        camp_players = [p for p in players if p.get("camp") == camp]
        damages = [p.get("hurt_to_hero_total") for p in camp_players]
        if len(camp_players) == 5 and all(v is not None for v in damages):
            team_damage = sum(damages)
            for p in camp_players:
                p["hurt_to_hero_total_rate"] = (
                    100.0 * p["hurt_to_hero_total"] / team_damage
                    if team_damage else None
                )
        else:
            for p in camp_players:
                p["hurt_to_hero_total_rate"] = None
    for p in players:
        p["hero_name"] = hname.get(p["hero_id"], "")
        p["hero_icon"] = hicon.get(p["hero_id"], "")
    # 同一大场的其余局 —— BO3/5/7 应该能一屏看全，而不是一局一局点
    sib = [dict(r) for r in con.execute("""
        SELECT g.game_id,g.date,g.duration_sec,g.winner_camp,g.team1_name,g.team2_name,
               g.team1_id,g.team2_id
        FROM games_all g LEFT JOIN battles b ON g.source='official'
             AND g.game_id='O:'||b.battle_id
        WHERE g.match_key=?
        ORDER BY g.date,COALESCE(b.battle_seq,0),g.game_id""", (g["match_key"],))]
    # Sum only complete five-player kill records. Missing records are not zeros.
    kills = {(r["game_id"], r["camp"]): r["kills"] for r in con.execute("""
        SELECT p.game_id, p.camp,
          CASE WHEN count(*)=5 AND count(p.kill_num)=5 THEN sum(p.kill_num) END kills
        FROM game_players p JOIN games_all g ON g.game_id=p.game_id
        WHERE g.match_key=? GROUP BY p.game_id,p.camp""", (g["match_key"],))}
    for s in sib:
        s["kills1"] = kills.get((s["game_id"], 1))
        s["kills2"] = kills.get((s["game_id"], 2))
    series = game_series_summary(sib)
    tmap = team_map(con, g["league_id"])
    for side in series["teams"]:
        side["icon"] = tmap.get(side["team_id"], {}).get("icon", "")
    series["bo"] = g["bo"]
    seq = next((i + 1 for i, s in enumerate(sib) if s["game_id"] == gid), 1)
    return {"game": dict(g), "bp": bp, "players": players,
            "siblings": sib, "seq": seq, "series": series}


def api_series(con, mid: str) -> dict:
    """大场详情；保留官方赛果，并链接已收录的逐局记录。"""
    row = con.execute("SELECT league_id FROM matches WHERE match_id=?", (mid,)).fetchone()
    if not row:
        return {"error": "not found"}
    lid = row["league_id"]
    tmap = team_map(con, lid)
    matches = league_matches(con, lid)
    for m in matches:
        for s in ("1", "2"):
            if not m[f"t{s}_name"]:
                m[f"t{s}_name"] = tmap.get(m[f"t{s}"], {}).get("name", m[f"t{s}"])
    attach_match_games(con, lid, matches)
    match = next((m for m in matches if str(m["match_id"]) == str(mid)), None)
    if not match:
        return {"error": "not found"}
    games = []
    if match.get("game_id"):
        game = con.execute("SELECT match_key FROM games_all WHERE game_id=?",
                            (match["game_id"],)).fetchone()
        if game:
            games = [dict(g) for g in con.execute("""
                SELECT g.game_id,g.date,g.duration_sec,g.winner_camp,g.team1_name,g.team2_name
                FROM games_all g LEFT JOIN battles b ON g.source='official'
                     AND g.game_id='O:'||b.battle_id
                WHERE g.match_key=?
                ORDER BY g.date,COALESCE(b.battle_seq,0),g.game_id""", (game["match_key"],))]
    league = _league_meta(con, lid) or {}
    return {
        "league": {"league_id": lid, "name": league.get("league_name", lid),
                   "icon": league.get("league_icon", "")},
        "match": {"match_id": match["match_id"], "date": match["date"],
                  "stage": match["label"], "bo": match["bo"],
                  "s1": match["s1"], "s2": match["s2"], "win_camp": match["win_camp"],
                  "t1": _team_ref(tmap, match["t1"], match["t1_name"]),
                  "t2": _team_ref(tmap, match["t2"], match["t2_name"]),
                  "games": games},
    }


def game_series_summary(siblings: list[dict]) -> dict:
    """Keep the first game's team order when camps swap in subsequent games."""
    first = siblings[0] if siblings else {}
    teams = [{"team_id": first.get(f"team{i}_id", ""),
              "name": first.get(f"team{i}_name", ""), "wins": 0} for i in (1, 2)]
    def key(tid, name):
        return str(tid) if tid else ("name:" + name if name else None)
    keys = [key(t["team_id"], t["name"]) for t in teams]
    known = 0
    for game in siblings:
        camps = [key(game.get(f"team{i}_id"), game.get(f"team{i}_name", "")) for i in (1, 2)]
        valid = None not in keys and len(set(keys)) == 2 and set(camps) == set(keys)
        game["series_left_camp"] = camps.index(keys[0]) + 1 if valid else None
        game["series_right_camp"] = camps.index(keys[1]) + 1 if valid else None
        game["kills_left"] = game.get(f"kills{game['series_left_camp']}") if valid else None
        game["kills_right"] = game.get(f"kills{game['series_right_camp']}") if valid else None
        winner = game.get("winner_camp")
        if valid and winner in (1, 2):
            teams[keys.index(camps[winner - 1])]["wins"] += 1
            known += 1
    return {"teams": teams, "known_results": known, "games": len(siblings),
            "complete_results": bool(siblings) and known == len(siblings)}


def api_team(con, tid: str) -> dict:
    # Team IDs change across verified brand renames. Keep source game IDs intact,
    # but present all rename-era records under the current team profile.
    tid = canonical_team_id(tid)
    team_ids = team_lineage_ids(tid)
    placeholders = ph(len(team_ids))
    id_args = team_ids
    t = con.execute("SELECT * FROM teams_all WHERE team_id=?", (tid,)).fetchone()
    if not t:
        return {"error": "not found"}
    names = [dict(r) for r in con.execute(
        f"SELECT team_id, name AS alias, segment, from_date, to_date, league_id, source, confidence "
        f"FROM team_name_history WHERE team_id IN ({placeholders}) ORDER BY from_date, name", id_args)]
    if not names:
        names = [dict(r) for r in con.execute(
            f"SELECT team_id, alias, 'official' AS segment, min(league_id) AS league_id, "
            f"count(*) AS n FROM team_aliases WHERE team_id IN ({placeholders}) "
            f"GROUP BY team_id, alias ORDER BY min(league_id)", id_args)]
    if not names:
        names = [dict(r) for r in con.execute(f"""
            SELECT team_id, team_name AS alias, 'liquipedia' AS segment,
                   min(date) AS from_date, max(date) AS to_date,
                   min(league_id) AS league_id, count(DISTINCT league_id) AS n
            FROM (
                SELECT team1_id AS team_id, team1_name AS team_name,date,league_id FROM games_all
                WHERE team1_id IN ({placeholders}) AND team1_name<>''
                UNION ALL
                SELECT team2_id AS team_id, team2_name AS team_name,date,league_id FROM games_all
                WHERE team2_id IN ({placeholders}) AND team2_name<>''
            ) GROUP BY team_id, team_name ORDER BY min(date)
        """, id_args + id_args)]
    rename_end = {src: when for src, dst, when in team_rename_edges() if dst == tid and src in team_ids}
    for row in names:
        if row.get("team_id") in rename_end and not row.get("to_date"):
            row["to_date"] = rename_end[row["team_id"]]
    # Preserve period-specific badges for former names.
    icon_by_name = {}
    for r in con.execute(f"SELECT alias, league_id FROM team_aliases WHERE team_id IN ({placeholders})", id_args):
        if r["league_id"]:
            icon_by_name.setdefault(r["alias"], "")
    for r in con.execute("SELECT team_id, team_name, icon FROM teams_all WHERE icon<>''"):
        if r["team_id"] in team_ids:
            icon_by_name[r["team_name"]] = r["icon"]
    history_logo_path = os.path.join(HERE, "data", "team_history_logos.json")
    if os.path.exists(history_logo_path):
        with open(history_logo_path, encoding="utf-8") as f:
            for item in json.load(f).get("logos", []):
                if item.get("team_id") in team_ids:
                    icon_by_name[item["name"]] = item["icon"]
    for row in names:
        row["icon"] = icon_by_name.get(row["alias"], "")

    win_case = (f"(winner_camp=1 AND team1_id IN ({placeholders})) OR "
                f"(winner_camp=2 AND team2_id IN ({placeholders}))")
    side_filter = f"team1_id IN ({placeholders}) OR team2_id IN ({placeholders})"
    agg = dict(con.execute(f"""
        SELECT count(*) AS games, count(CASE WHEN winner_camp IN (1,2) THEN 1 END) known_games,
               sum(CASE WHEN {win_case} THEN 1 ELSE 0 END) AS wins
        FROM games_all WHERE {side_filter}
    """, id_args * 4).fetchone())
    by_season = [dict(r) for r in con.execute(f"""
        SELECT league_id, max(league_name) AS name, min(date) AS d0, count(*) n,
               count(CASE WHEN winner_camp IN (1,2) THEN 1 END) known_games,
               sum(CASE WHEN {win_case} THEN 1 ELSE 0 END) w
        FROM games_all WHERE {side_filter} GROUP BY league_id ORDER BY d0
    """, id_args * 4)]
    season_team_ids = {}
    for row in con.execute(f"SELECT league_id,team1_id,team2_id FROM games_all WHERE {side_filter}", id_args * 2):
        ids = season_team_ids.setdefault(row["league_id"], set())
        if row["team1_id"] in team_ids: ids.add(row["team1_id"])
        if row["team2_id"] in team_ids: ids.add(row["team2_id"])
    for season in by_season:
        placements = profile_event(con, season["league_id"])["placements"]
        season["placement"] = next((placements[match_id] for match_id in season_team_ids.get(season["league_id"], ())
                                     if match_id in placements), "")
    heroes = [dict(r) for r in con.execute(f"""
        SELECT h.hero_id, count(*) n, count(DISTINCT h.game_id) g
        FROM game_heroes h JOIN games_all ga ON ga.game_id=h.game_id
        WHERE h.is_ban=0 AND (ga.team1_id IN ({placeholders}) OR ga.team2_id IN ({placeholders}))
          AND ((h.camp=1 AND ga.team1_id IN ({placeholders}))
            OR (h.camp=2 AND ga.team2_id IN ({placeholders})))
        GROUP BY h.hero_id ORDER BY n DESC LIMIT 12
    """, id_args * 4)]
    hname, hicon, _ = hero_maps(con)
    for h in heroes:
        h["hero_name"] = hname.get(h["hero_id"], "")
        h["hero_icon"] = hicon.get(h["hero_id"], "")
    recent = [dict(r) for r in con.execute(f"""
        SELECT game_id, date, league_name, team1_name, team2_name, team1_id, team2_id,
               winner_camp, duration_sec, source FROM games_all
        WHERE {side_filter} ORDER BY date DESC, game_id DESC LIMIT 30
    """, id_args * 2)]
    if has_table(con, "player_agg"):
        role_join = "LEFT JOIN player_agg agg ON agg.player_key=p.player_key"
        role_col = "coalesce(agg.main_role, '') AS main_role"
    else:
        role_join = ""
        role_col = """(SELECT x.position_desc FROM game_players x
                     WHERE x.player_key=p.player_key AND x.position_desc NOT IN ('', '未知')
                     GROUP BY x.position_desc ORDER BY count(*) DESC LIMIT 1) AS main_role"""
    roster = [dict(r) for r in con.execute(f"""
        SELECT p.player_key, max(p.player_name) player_name,
               coalesce(max(pi.player_icon), '') AS avatar_url,
               count(DISTINCT p.game_id) n,
               count(DISTINCT CASE WHEN ga.winner_camp IN (1,2) THEN p.game_id END) known_games,
               count(DISTINCT CASE WHEN (p.camp=1 AND ga.winner_camp=1)
                                    OR (p.camp=2 AND ga.winner_camp=2)
                              THEN p.game_id END) w,
               {role_col}
        FROM game_players p JOIN games_all ga ON ga.game_id=p.game_id
        LEFT JOIN players pi ON pi.openid=p.player_key
        {role_join}
        WHERE ((p.camp=1 AND ga.team1_id IN ({placeholders}))
            OR (p.camp=2 AND ga.team2_id IN ({placeholders})))
          AND (p.team_id IN ({placeholders}) OR (
                coalesce(p.team_id,'')=''
                AND NOT EXISTS (
                    SELECT 1 FROM game_players px
                    WHERE px.game_id=p.game_id AND px.camp=p.camp
                      AND coalesce(px.team_id,'')<>''
                      AND px.team_id NOT IN ({placeholders})
                )
          ))
          AND p.player_key<>''
        GROUP BY p.player_key ORDER BY n DESC LIMIT 20
    """, id_args * 4)]
    team_data = dict(t)
    current_badge = _apply_historical_team_icons({tid: {
        "team_id": tid, "name": team_data.get("team_name", ""),
        "icon": team_data.get("icon", "")
    }}).get(tid, {})
    if current_badge.get("icon"):
        team_data["icon"] = current_badge["icon"]
    return {"team": team_data, "team_ids": team_ids, "agg": agg, "by_season": by_season,
            "heroes": heroes, "names": names, "recent": recent, "roster": roster}


def api_player(con, key: str) -> dict:
    u = con.execute("""SELECT u.*, coalesce(p.player_icon, '') AS avatar_url,
                              coalesce(lp.local_id, '') AS local_name
                       FROM players_unified u LEFT JOIN players p ON p.openid=u.openid
                       LEFT JOIN lp_players lp ON lp.lp_id=u.lp_id
                       WHERE u.player_key=?""", (key,)).fetchone()
    if not u:
        return {"error": "not found"}
    hname, hicon, _ = hero_maps(con)
    agg = dict(con.execute("""
        SELECT count(*) games, sum(CASE WHEN g.source='official' THEN p.is_mvp END) mvps,
               count(CASE WHEN g.source='official' THEN 1 END) mvp_games,
               count(p.kill_num) stat_games,
               sum(kill_num) k, sum(death_num) d, sum(assist_num) a,
               sum(gold) gold, sum(hurt_total) hurt
        FROM game_players p JOIN games_all g ON g.game_id=p.game_id WHERE player_key=?""", (key,)).fetchone())
    # 玩加段只有 BP、没有逐选手 KDA —— 这些局的 k/d/a 全 NULL，
    # sum() 结果为 None，直接相加会炸；缺数据就置 None 让前端显示「—」。
    if agg["k"] is None and agg["d"] is None and agg["a"] is None:
        agg["kda"] = None
    elif agg["games"]:
        agg["kda"] = round(((agg["k"] or 0) + (agg["a"] or 0)) / max(1, agg["d"] or 0), 2)
    # Follow the KPL league career-milestone scope. Annual Finals are included
    # in the league's own milestone posts; standalone Challenger/Champion Cups,
    # international events, and qualifiers are excluded.
    agg["kpl_kills"] = con.execute("""SELECT coalesce(sum(p.kill_num), 0)
        FROM game_players p JOIN games_all g USING(game_id)
        LEFT JOIN leagues l USING(league_id)
        WHERE p.player_key=? AND (
            g.league_id LIKE 'L:King Pro League/%'
            OR (l.league_type_name='kpl' AND l.league_name LIKE '%KPL%'
                AND l.league_name NOT LIKE '%年度总决赛%'
                AND l.league_name NOT LIKE '%挑战者杯%'
                AND l.league_name NOT LIKE '%冠军杯%'
                AND l.league_name NOT LIKE '%世界冠军杯%')
            OR g.league_name LIKE '%年度总决赛%'
        )""", (key,)).fetchone()[0]
    by_season = [dict(r) for r in con.execute("""
        SELECT g.league_id, max(g.league_name) AS name, min(g.date) AS d0,
               count(*) n, sum(CASE WHEN g.source='official' THEN p.is_mvp END) mvps,
               sum(p.kill_num) k, sum(p.death_num) d, sum(p.assist_num) a
        FROM game_players p JOIN games_all g ON g.game_id=p.game_id
        WHERE p.player_key=? GROUP BY g.league_id ORDER BY d0""", (key,))]
    best: dict[str, tuple[str, int]] = {}
    teams_played: dict[str, set[str]] = {}
    for r in con.execute("""
            SELECT g.league_id AS lid, p.team_id AS tid, count(*) AS n
            FROM game_players p JOIN games_all g ON g.game_id=p.game_id
            WHERE p.player_key=? AND p.team_id<>''
            GROUP BY g.league_id, p.team_id""", (key,)):
        old = best.get(r["lid"])
        teams_played.setdefault(r["lid"], set()).add(r["tid"])
        if old is None or r["n"] > old[1]:
            best[r["lid"]] = (r["tid"], r["n"])
    tm_cache: dict[str, dict] = {}
    for r in by_season:
        r["kda"] = (None if r["k"] is None and r["a"] is None and r["d"] is None
                    else round(((r["k"] or 0) + (r["a"] or 0)) / max(1, r["d"] or 0), 2))
        tid = best.get(r["league_id"], ("", 0))[0]
        r["team_id"] = tid
        if r["league_id"] not in tm_cache:
            tm_cache[r["league_id"]] = team_map(con, r["league_id"])
        r["team_name"] = tm_cache[r["league_id"]].get(tid, {}).get("name", "")
    heroes = [dict(r) for r in con.execute("""
        SELECT hero_id, count(*) n, count(CASE WHEN g.winner_camp IN (1,2) THEN 1 END) known_games,
               sum(CASE WHEN (p.camp=1 AND g.winner_camp=1) OR (p.camp=2 AND g.winner_camp=2)
                        THEN 1 ELSE 0 END) w
        FROM game_players p JOIN games_all g ON g.game_id=p.game_id
        WHERE p.player_key=? GROUP BY hero_id ORDER BY n DESC LIMIT 12""", (key,))]
    for h in heroes:
        h["hero_name"] = hname.get(h["hero_id"], "")
        h["hero_icon"] = hicon.get(h["hero_id"], "")
    recents = [dict(r) for r in con.execute("""
        SELECT g.game_id, g.date, g.league_name, g.team1_name, g.team2_name,
               g.winner_camp, g.duration_sec, g.source, p.camp, p.hero_id, p.kill_num, p.death_num,
               p.assist_num, p.kda, p.is_mvp, p.position_desc
        FROM game_players p JOIN games_all g ON g.game_id=p.game_id
        WHERE p.player_key=? ORDER BY g.date DESC, g.game_id DESC LIMIT 30""", (key,))]
    for r in recents:
        r["hero_name"] = hname.get(r["hero_id"], "")
    history = [dict(r) for r in con.execute(
        "SELECT league_id, tournament, season_cn, team_id, team_key, team_name, position, segment "
        "FROM player_team_history WHERE player_key=? ORDER BY year, league_id, hist_id", (key,))]
    lp_ids = {r["lp_team"]: r["team_id"] for r in con.execute("SELECT lp_team, team_id FROM lp_team_links")}
    for r in history:
        if r["segment"] == "liquipedia":
            r["league_id"] = r["league_id"] or ("L:" + r["tournament"] if r["tournament"] else "")
            tid = lp_ids.get(r["team_key"]) or ("L:" + r["team_key"] if r["team_key"] else "")
            r["team_id"] = tid if con.execute("SELECT 1 FROM teams_all WHERE team_id=?", (tid,)).fetchone() else ""
    player = _apply_player_display(dict(u))
    positions = [dict(r) for r in con.execute("""SELECT position_desc AS name, count(*) AS games
        FROM game_players WHERE player_key=? AND position_desc IN (?,?,?,?,?)
        GROUP BY position_desc ORDER BY games DESC, position_desc""", (key, *POSITIONS))]
    player["display_roles"] = "/".join(r["name"] for r in positions)
    player["role_source"] = "game_players.position_desc"
    honours = {"champions": [], "fmvp": [], "regular_mvp": []}
    for season in by_season:
        event = profile_event(con, season["league_id"])
        season["placement"] = event["placements"].get(season["team_id"], "")
        season["team_icon"] = tm_cache[season["league_id"]].get(season["team_id"], {}).get("icon", "")
        base = {"league_id": season["league_id"], "name": season["name"], "date": event["date"],
                "trophy": event["trophy"], "trophy_name": event["trophy_name"]}
        if event["champion"] and event["champion"] in teams_played.get(season["league_id"], set()):
            event_player_name = con.execute("""SELECT p.player_name
                FROM game_players p JOIN games_all g USING(game_id)
                WHERE p.player_key=? AND g.league_id=? AND trim(coalesce(p.player_name,''))<>''
                GROUP BY p.player_name ORDER BY count(*) DESC, p.player_name LIMIT 1""",
                (key, season["league_id"])).fetchone()
            honours["champions"].append({**base,
                "team_name": tm_cache[season["league_id"]].get(event["champion"], {}).get("name", ""),
                "player_name": event_player_name["player_name"] if event_player_name else ""})
        if event["fmvp_key"] == key:
            skin = FMVP_SKINS.get(season["league_id"])
            hero_icon = next((hicon[hid] for hid, name in hname.items() if skin and name == skin["hero"]), "")
            honours["fmvp"].append({**base, "skin": skin, "hero_icon": hero_icon})
        if event["regular_key"] == key:
            honours["regular_mvp"].append({**base, "source": event["regular_source"],
                "team_name": season["team_name"], "player_name": player["current_name"]})
    honours.update(selection_honours(con, key))
    timeline = []
    for row in con.execute("""SELECT g.league_id, g.date, p.team_id, count(*) AS games
        FROM game_players p JOIN games_all g USING(game_id)
        WHERE p.player_key=? AND coalesce(p.team_id,'')<>''
        GROUP BY g.date, p.team_id, g.league_id ORDER BY g.date, g.league_id, p.team_id""", (key,)):
        t = tm_cache.get(row["league_id"], {}).get(row["team_id"], {})
        if not timeline or timeline[-1]["team_id"] != row["team_id"]:
            timeline.append({"team_id": row["team_id"], "name": t.get("name", row["team_id"]),
                             "icon": t.get("icon", ""), "start": row["date"], "end": row["date"],
                             "games": 0, "names": []})
        spell = timeline[-1]
        spell["end"] = row["date"]
        spell["games"] += row["games"]
        spell["name"] = t.get("name") or spell["name"]
        normalized_name = re.sub(r"\s", "", spell["name"]).lower()
        if not spell["names"] or re.sub(r"\s", "", spell["names"][-1]["name"]).lower() != normalized_name:
            spell["names"].append({"name": spell["name"], "icon": t.get("icon", "")})
    return {"player": player, "agg": agg, "by_season": by_season, "heroes": heroes,
            "recent": recents, "history": history, "positions": positions,
            "team_timeline": timeline, "honours": honours}


def profile_event(con, lid: str) -> dict:
    """Lightweight, shared event honours. Never infer MVP from per-game counts."""
    def build():
        meta = _league_meta(con, lid) or {}
        name = meta.get("league_name", lid)
        if "年度" in name:
            trophy, trophy_name = "holy-dragon", "圣龙杯"
        elif "冬季" in name or "挑战者" in name:
            trophy, trophy_name = "ice-phoenix", "冰凤凰杯"
        elif "KPL" in name or "King Pro League" in name:
            trophy, trophy_name = "silver-dragon", "银龙杯"
        elif int(meta.get("year") or 0) >= 2022:
            trophy, trophy_name = "world-phoenix", "世界冠军杯"
        elif int(meta.get("year") or 0) >= 2018:
            trophy, trophy_name = "gold-phoenix", "金凤凰杯"
        else:
            trophy, trophy_name = "champion-cup", "王者冠军杯"
        matches = league_matches(con, lid)
        if lid.startswith("W:"):
            # Wanplus schedule has partial scores; use the complete recorded series
            # for this read-only presentation, keyed by the same match and team IDs.
            grouped = {}
            for row in con.execute("SELECT * FROM games_all WHERE league_id=?", (lid,)):
                grouped.setdefault(row["match_key"], []).append(dict(row))
            for m in matches:
                summary = game_series_summary(grouped.get(m["match_id"], []))
                wins = {t["team_id"]: t["wins"] for t in summary["teams"]}
                if summary["complete_results"] and m["t1"] in wins and m["t2"] in wins:
                    m["s1"], m["s2"] = wins[m["t1"]], wins[m["t2"]]
                    m["win_camp"] = 1 if m["s1"] > m["s2"] else 2 if m["s2"] > m["s1"] else 0
        final = pick_final(matches)
        fmvp = FMVP_MANUAL.get(lid)
        if not fmvp and lid.startswith("L:"):
            fmvp = _official_fmvp(lp_awards(con, lid))
        complete = bool(fmvp and final and final["win_camp"] in (1, 2) and final["s1"] != final["s2"]
                        and (not final["date"] or final["date"] <= date.today().isoformat()))
        placements = {}
        champion = ""
        if complete:
            w, l = (1, 2) if final["win_camp"] == 1 else (2, 1)
            champion, runner = final[f"t{w}"], final[f"t{l}"]
            placements = {champion: "冠军", runner: "亚军"}
            playoffs = [m for m in matches if m["grp"] in ("playoff", "final") and m["win_camp"] in (1, 2)]
            last = {}
            for m in playoffs:
                for team in (m["t1"], m["t2"]):
                    last[team] = m["match_id"]
            eliminated = []
            for m in reversed(playoffs):
                winner = m[f"t{m['win_camp']}"]
                loser = m[f"t{3-m['win_camp']}"]
                if loser not in placements and last.get(loser) == m["match_id"]:
                    eliminated.append((loser, winner))
            # Two parallel semifinals: both losers are top four, not invented bronze.
            if len(eliminated) >= 2:
                top = eliminated[:2]
                if top[0][1] in placements and top[1][1] in placements and top[0][1] != top[1][1]:
                    placements.update({team: "四强" for team, _ in top})
                elif top[0][1] == top[1][1] or top[1][1] == top[0][0]:
                    placements[top[0][0]], placements[top[1][0]] = "季军", "四强"
        def player_key(nickname):
            if not nickname:
                return ""
            def build_names():
                names = {}
                for r in con.execute("""SELECT DISTINCT g.league_id, p.player_key,
                    p.player_name, u.current_name, u.lp_id FROM game_players p
                    JOIN games_all g USING(game_id) JOIN players_unified u USING(player_key)"""):
                    for name in (r["player_name"], r["current_name"], r["lp_id"]):
                        if name:
                            names.setdefault((r["league_id"], name), set()).add(r["player_key"])
                return names
            keys = cached("profile_award_names", 3600, build_names).get((lid, nickname), set())
            return next(iter(keys)) if len(keys) == 1 else ""
        awards_path = os.path.join(HERE, "data", "regular_season_mvp.json")
        with open(awards_path, encoding="utf-8") as f:
            regular = json.load(f).get(lid, {})
        return {"placements": placements, "champion": champion,
                "date": final["date"] if complete else "", "trophy": trophy, "trophy_name": trophy_name,
                "fmvp_key": (fmvp.get("player_key") or player_key(fmvp.get("name", ""))) if complete else "",
                "regular_key": player_key(regular.get("name", "")), "regular_source": regular.get("source", "")}
    return cached("profile_event:" + lid, 3600, build)


def api_hero(con, hid: int) -> dict:
    h = con.execute("SELECT * FROM heroes WHERE hero_id=?", (hid,)).fetchone()
    if not h:
        return {"error": "not found"}
    agg = dict(con.execute("""
        SELECT sum(CASE WHEN is_ban=0 THEN 1 ELSE 0 END) picks,
               sum(CASE WHEN is_ban=1 THEN 1 ELSE 0 END) bans,
               count(DISTINCT game_id) games FROM game_heroes WHERE hero_id=?""", (hid,)).fetchone())
    wins = con.execute("""
        SELECT count(*) FROM game_heroes hh JOIN games_all g ON g.game_id=hh.game_id
        WHERE hh.hero_id=? AND hh.is_ban=0
          AND ((hh.camp=1 AND g.winner_camp=1) OR (hh.camp=2 AND g.winner_camp=2))""",
        (hid,)).fetchone()[0]
    agg["wins"] = wins
    agg["known_picks"] = con.execute("""SELECT count(*) FROM game_heroes h
        JOIN games_all g ON g.game_id=h.game_id WHERE h.hero_id=? AND h.is_ban=0
        AND g.winner_camp IN (1,2)""", (hid,)).fetchone()[0]
    agg["winrate"] = round(100.0 * wins / agg["known_picks"], 1) if agg["known_picks"] else None
    by_season = [dict(r) for r in con.execute("""
        SELECT g.league_id, max(g.league_name) AS name, min(g.date) AS d0,
               sum(CASE WHEN hh.is_ban=0 THEN 1 ELSE 0 END) picks,
               sum(CASE WHEN hh.is_ban=1 THEN 1 ELSE 0 END) bans,
               count(CASE WHEN hh.is_ban=0 AND g.winner_camp IN (1,2) THEN 1 END) known_picks,
               sum(CASE WHEN hh.is_ban=0 AND ((hh.camp=1 AND g.winner_camp=1)
                        OR (hh.camp=2 AND g.winner_camp=2)) THEN 1 ELSE 0 END) w
        FROM game_heroes hh JOIN games_all g ON g.game_id=hh.game_id
        WHERE hh.hero_id=? GROUP BY g.league_id ORDER BY d0""", (hid,))]
    for r in by_season:
        r["winrate"] = round(100.0 * r["w"] / r["known_picks"], 1) if r["known_picks"] else None
    # 使用该英雄最多的选手（同样要排除 player_key 为空的"假选手"组）
    players = [dict(r) for r in con.execute("""
        SELECT max(p.player_name) player_name, p.player_key,
               count(DISTINCT p.game_id) n, sum(CASE WHEN g.source='official' THEN p.is_mvp END) mvps,
               count(DISTINCT CASE WHEN g.winner_camp IN (1,2) THEN p.game_id END) known_games,
               count(DISTINCT CASE WHEN (p.camp=1 AND g.winner_camp=1)
                                    OR (p.camp=2 AND g.winner_camp=2)
                              THEN p.game_id END) w
        FROM game_players p JOIN games_all g ON g.game_id=p.game_id
        WHERE p.hero_id=? AND p.player_key <> ''
        GROUP BY p.player_key ORDER BY n DESC LIMIT 15""", (hid,))]
    for r in players:
        r["winrate"] = round(100.0 * r["w"] / r["known_games"], 1) if r["known_games"] else None
    pos = [dict(r) for r in con.execute("""
        SELECT p.position_desc, count(*) n FROM game_players p
        WHERE p.hero_id=? AND p.position_desc<>'' GROUP BY 1 ORDER BY n DESC""", (hid,))]
    return {"hero": dict(h), "agg": agg, "by_season": by_season, "players": players,
            "positions": pos}


# ---------------------------------------------------------------- 赛季主页

PLAYOFF_DESCS = {"季后赛", "淘汰赛", "单败淘汰赛", "双败淘汰赛"}
# 淘汰赛分列的列序（不在表里的按首次出现时间兜底）
STAGE_ORDER = ["预选赛", "选拔赛", "小组赛", "常规赛", "外卡赛", "保级赛",
               "卡位赛", "擂台赛", "单败淘汰赛", "双败淘汰赛", "淘汰赛",
               "季后赛", "晋级赛", "席位赛", "决赛", "总决赛"]
GRP_LABEL = {"regular": "常规赛", "playin": "卡位赛",
             "playoff": "季后赛", "final": "决赛"}
LP_STAGE_MAP = [("Qualifier", "预选赛"), ("Wild Card", "外卡赛"),
                ("Group Stage", "小组赛"), ("Playoffs", "季后赛"),
                ("Relegation", "保级赛"), ("Week", "常规赛")]
LP_GRP = {"常规赛": "regular", "季后赛": "playoff", "决赛": "final"}

_MONTHS = {m: i + 1 for i, m in enumerate(
    ["January", "February", "March", "April", "May", "June", "July",
     "August", "September", "October", "November", "December"])}


def stage_group(desc: str, bo: int) -> str:
    """官方 match_stage_desc → 分组。

    坑：2022—2025 的官方赛程把整季都标成 regular_season（desc='常规赛'），
    季后赛根本没单独标出来。但常规赛恒为 BO5、季后赛是 BO7 —— 所以必须用
    BO 兜底判定，否则这几年的淘汰赛会混进常规赛积分榜、而且没有晋级图。
    """
    d = (desc or "").strip()
    dirty = d in ("match_stage_desc", "stage_desc")   # 官方脏值，当没填
    if dirty:
        d = ""
    if d in ("决赛", "总决赛"):
        return "final"
    if d in PLAYOFF_DESCS:
        return "playoff"
    if d == "卡位赛":
        return "playin"
    if "常规赛" in d:
        return "playoff" if bo >= 7 else "regular"
    if d:
        return "other"
    if bo >= 7:
        return "playoff"
    return "regular" if dirty else "other"


def _int(v) -> int:
    try:
        return int(str(v).strip())
    except (TypeError, ValueError):
        return 0


def _load(js: str) -> dict:
    try:
        d = json.loads(js or "{}")
        return d if isinstance(d, dict) else {}
    except Exception:                       # noqa: BLE001
        return {}


def _r(v, nd: int = 0):
    try:
        return round(float(v), nd)
    except (TypeError, ValueError):
        return None


def _lp_date(t: str) -> str:
    """'September 17, 2016 - 16:00' / '2016-11-26 16:00' → '2016-09-17'"""
    head = (t or "").split(" - ")[0].strip()
    try:
        d = head.replace(",", "").split()
        return f"{d[2]}-{_MONTHS[d[0]]:02d}-{int(d[1]):02d}"
    except Exception:                       # noqa: BLE001
        pass
    m = re.match(r"(\d{4})-(\d{2})-(\d{2})", head)
    return "-".join(m.groups()) if m else ""


def lp_stage_label(page: str, tournament: str) -> str:
    seg = page[len(tournament) + 1:] if page.startswith(tournament) else page
    low = seg.lower()
    for key, cn in LP_STAGE_MAP:
        if key.lower() in low:
            return cn
    return seg.split("/")[-1] or "其他"


def team_aliases_map(con, lid: str) -> dict:
    """该赛季的历史队名：team_id -> 当时队名。"""
    def build():
        return {r["team_id"]: r["alias"] for r in con.execute(
            "SELECT team_id, min(alias) AS alias FROM team_aliases "
            "WHERE league_id=? AND alias<>'' GROUP BY team_id", (lid,))}
    return cached("alias:" + lid, 3600.0, build)


def team_map(con, lid: str = "") -> dict:
    """队名映射。

    官方 teams/team_name 是**现名快照** —— 2019 赛季的 QGhappy 现在就写成重庆狼队，
    赛季页直接展示现名会穿帮（2019 春的 VG 会被显示成 2024 年才成立的北京JDG）。
    所以传 lid 时用 team_aliases 里该赛季的历史队名覆盖 name/abbr；
    图标沿用在役队徽，历史已解散的队本来就是空的。
    """
    base = _team_map_base(con)
    if not lid:
        return base
    if lid.startswith(("L:", "W:")):
        # LP / 玩加段没有 team_aliases，而官方 id 在 base 里是现名快照 ——
        # 2017 预选赛页面会把 10020 显示成 2024 年才有的北京JDG。
        # 历史名直接取 games_all 里该赛季记录的展示名（用得最多的那个）。
        al = _hist_names_map(con, lid)
        if not al:
            return base
        m = dict(base)
        for tid, name in al.items():
            m[tid] = {"team_id": tid, "name": name, "abbr": name,
                      "icon": (base.get(tid) or {}).get("icon", "")}
        return _apply_historical_team_icons(m)
    al = team_aliases_map(con, lid)
    if not al:
        return base
    m = dict(base)
    for tid, name in al.items():
        m[tid] = {"team_id": tid, "name": name, "abbr": name,
                  "icon": (base.get(tid) or {}).get("icon", "")}
    return _apply_historical_team_icons(m)


def _apply_historical_team_icons(team_map_data: dict) -> dict:
    """Use the badge recorded for the displayed historical name in season data.

    Team IDs identify a franchise across renames, while the match display name
    identifies the era. Keep current badges for names without an explicitly
    sourced historical mapping.
    """
    path = os.path.join(HERE, "data", "team_history_logos.json")
    if not os.path.exists(path):
        return team_map_data
    try:
        with open(path, encoding="utf-8") as f:
            logos = json.load(f).get("logos", [])
    except (OSError, ValueError):
        return team_map_data
    by_team_name = {(item.get("team_id"), item.get("name")): item.get("icon", "")
                    for item in logos}
    for tid, team in team_map_data.items():
        historical_icon = by_team_name.get((tid, team.get("name")))
        if historical_icon:
            team["icon"] = historical_icon
    return team_map_data


def _hist_names_map(con, lid: str) -> dict:
    """该赛季 games_all 里每个 team_id 用得最多的展示名。"""
    def build():
        best: dict[str, tuple[str, int]] = {}
        for r in con.execute("""
                SELECT tid, name, count(*) c FROM (
                    SELECT team1_id AS tid, team1_name AS name FROM games_all
                    WHERE league_id=? AND team1_name<>''
                    UNION ALL
                    SELECT team2_id, team2_name FROM games_all
                    WHERE league_id=? AND team2_name<>''
                ) WHERE tid<>'' GROUP BY tid, name""", (lid, lid)):
            old = best.get(r["tid"])
            if old is None or r["c"] > old[1]:
                best[r["tid"]] = (r["name"], r["c"])
        return {tid: name for tid, (name, _) in best.items()}
    return cached("histnames:" + lid, 3600.0, build)


def _team_map_base(con) -> dict:
    def build():
        m = {}
        for r in con.execute("SELECT team_id, team_name, abbr, icon FROM teams_all"):
            m[r["team_id"]] = {"team_id": r["team_id"], "name": r["team_name"],
                               "abbr": r["abbr"] or "", "icon": r["icon"] or ""}
        for r in con.execute("SELECT team_id, team_name FROM teams"):
            m.setdefault(r["team_id"], {"team_id": r["team_id"], "name": r["team_name"],
                                        "abbr": "", "icon": ""})
        return m
    return cached("teammap", 900.0, build)


def openid_map(con) -> dict:
    def build():
        mapping = {r["openid"]: r["player_key"] for r in con.execute(
            "SELECT openid, player_key FROM players_unified WHERE openid<>''")}
        merges_path = os.path.join(os.path.dirname(__file__), "data", "official_openid_identity_merges.json")
        if os.path.exists(merges_path):
            with open(merges_path, encoding="utf-8") as f:
                for item in json.load(f)["merges"]:
                    canonical = item["canonical_key"]
                    if canonical not in mapping.values():
                        raise ValueError(f"merged official player profile missing: {canonical}")
                    mapping[item["source_openid"]] = canonical
        nickname_path = os.path.join(os.path.dirname(__file__), "data", "player_exact_nickname_profiles.json")
        if os.path.exists(nickname_path):
            with open(nickname_path, encoding="utf-8") as f:
                for item in json.load(f)["merges"]:
                    source = item.get("source_openid")
                    if source:
                        mapping[source] = item["canonical_key"]
        recorded_path = os.path.join(os.path.dirname(__file__), "data", "player_recorded_nickname_merges.json")
        if os.path.exists(recorded_path):
            with open(recorded_path, encoding="utf-8") as f:
                for item in json.load(f)["merges"]:
                    source = item.get("source_openid")
                    if source:
                        mapping[source] = item["canonical_key"]
        return mapping
    return cached("openidmap", 900.0, build)


def last_team_map(con) -> dict:
    """player_key -> 最近一个有统计记录的赛季的队伍（用于选手列表的「队伍」列）。
    season_player_stats 按 (league_id, openid) 建档，取 league_id 最大的那条。"""
    def build():
        tmap = team_map(con)
        best: dict[str, tuple[str, str]] = {}          # player_key -> (league_id, team_id)
        for r in con.execute("""
                SELECT u.player_key AS pk, s.league_id AS lid, s.team_id AS tid
                FROM players_unified u
                JOIN season_player_stats s ON s.openid = u.openid AND s.team_id <> ''"""):
            old = best.get(r["pk"])
            if old is None or r["lid"] > old[0]:
                best[r["pk"]] = (r["lid"], r["tid"])
        return {pk: {"team_id": tid, "team_name": tmap.get(tid, {}).get("name", "")}
                for pk, (_, tid) in best.items()}
    return cached("lastteam", 900.0, build)


def league_matches(con, lid: str) -> list[dict]:
    """该赛事的大场列表。官方 matches 与 Liquipedia lp_matches 统一成同一结构，
    这样积分榜 / 晋级图 / 卡片墙只有一套逻辑。"""
    out: list[dict] = []
    if lid.startswith("W:"):
        # 玩加独有赛事（KPL 预选赛 / 席位赛）：大场取自 wp_matches（比分权威），
        # 队伍 id 从 games_all 按 match_key 对齐（wp_matches 只有展示名）。
        tid_of: dict[str, tuple[str, str]] = {}
        for r in con.execute("""SELECT match_key, max(team1_id) t1, max(team2_id) t2
                                FROM games_all WHERE league_id=?
                                GROUP BY match_key""", (lid,)):
            tid_of[r["match_key"]] = (r["t1"] or "", r["t2"] or "")
        for r in con.execute("""SELECT sid, stage_name, team1, team2, score1, score2,
                                       date FROM wp_matches WHERE eid=?""", (lid[2:],)):
            key = f"W:{r['sid']}"
            t1, t2 = tid_of.get(key, ("", ""))
            s1, s2 = _int(r["score1"]), _int(r["score2"])
            lab = (r["stage_name"] or "").strip() or "循环赛"
            out.append({
                "match_id": key, "date": (r["date"] or "")[:10].replace("/", "-"),
                "bo": 0, "t1": t1, "t2": t2,
                "t1_name": r["team1"] or "", "t2_name": r["team2"] or "",
                "s1": s1, "s2": s2,
                "win_camp": 1 if s1 > s2 else (2 if s2 > s1 else 0),
                "label": lab,
                "grp": ("playoff" if any(k in lab for k in
                                         ("淘汰", "晋级", "复赛", "席位"))
                        else "regular"),
            })
    elif lid.startswith("L:"):
        tour = lid[2:]
        lp_ids = {r["lp_team"]: r["team_id"] for r in con.execute(
            "SELECT lp_team, team_id FROM lp_team_links WHERE team_id<>''")}
        merged_dates = {r["match_key"]: r["date"] for r in con.execute(
            "SELECT match_key,MIN(date) AS date FROM games_all WHERE league_id=? GROUP BY match_key", (lid,))}
        for r in con.execute("""SELECT lp_match_id, page, team1, team2, team1_key,
                                       team2_key, score1, score2, bestof, date_text
                                FROM lp_matches WHERE tournament=?""", (tour,)):
            lab = lp_stage_label(r["page"], tour)
            bo = _int(r["bestof"])
            s1, s2 = _int(r["score1"]), _int(r["score2"])
            out.append({
                "match_id": f"L:{r['lp_match_id']}", "date": merged_dates.get(f"L:{r['lp_match_id']}") or _lp_date(r["date_text"]),
                "bo": bo, "t1": lp_ids.get(r['team1_key'], f"L:{r['team1_key']}"),
                "t2": lp_ids.get(r['team2_key'], f"L:{r['team2_key']}"),
                "t1_name": r["team1"], "t2_name": r["team2"],
                "s1": s1, "s2": s2,
                "win_camp": 1 if s1 > s2 else (2 if s2 > s1 else 0),
                "label": lab, "grp": LP_GRP.get(lab, "other"),
            })
    else:
        for r in con.execute("""
                SELECT match_id, start_time, bo, camp1_team_id, camp2_team_id,
                       camp1_score, camp2_score, win_camp, match_stage_desc
                FROM matches WHERE league_id=? ORDER BY start_time, match_id""", (lid,)):
            bo = r["bo"] or 0
            grp = stage_group(r["match_stage_desc"], bo)
            # 阶段名能用原文就用原文——2026 起官方分「常规赛第一/二/三轮」，
            # 挑战者杯分「单败/双败淘汰赛」，这些粒度折叠成「常规赛/季后赛」就丢了
            d0 = (r["match_stage_desc"] or "").strip()
            if d0 in ("match_stage_desc", "stage_desc"):    # 官方脏值
                d0 = ""
            out.append({
                "match_id": r["match_id"], "date": (r["start_time"] or "")[:10],
                "bo": bo, "t1": r["camp1_team_id"] or "", "t2": r["camp2_team_id"] or "",
                "t1_name": "", "t2_name": "",
                "s1": r["camp1_score"] or 0, "s2": r["camp2_score"] or 0,
                "win_camp": r["win_camp"] or 0,
                "label": d0 or GRP_LABEL.get(grp) or "其他",
                "grp": grp,
            })
    out.sort(key=_mkey)
    if lid.startswith("L:") and out and all(m["grp"] == "other" for m in out):
        _label_lp_cup(out)
    # 官方个别场次（如 2019 春决）win_camp 是 0，比分却是全的 —— 用比分兜底，
    # 否则冠军/胜方高亮会整块空掉。
    for m in out:
        if m["win_camp"] not in (1, 2) and m["s1"] != m["s2"]:
            m["win_camp"] = 1 if m["s1"] > m["s2"] else 2
    _repair_stages(out, lid)
    _apply_kpl_stages(out, lid)
    return out


def _label_lp_cup(ms: list[dict]) -> None:
    """LP 杯赛没拆阶段子页时，所有大场都落进「其他」——冠军/对阵树全出不来。
    按场数推断结构（实测 2017/2018 冠军杯 15 场、各区预选 1/3/6 场）：
      1 场 → 决赛；
      能从末端按 1+2+4+8… 剥满 ≥3 轮（n≥7）→ 单败对阵，逐轮命名；
      否则按单循环处理（3 场 = 3 队单循环、6 场 = 4 队单循环）。
    """
    n = len(ms)
    if n == 1:
        ms[0]["label"], ms[0]["grp"] = "决赛", "final"
        return
    rounds, rem, k = [], n, 1
    while rem > 0 and rem >= k:
        rounds.append(k)
        rem -= k
        k *= 2
    if rem == 0 and len(rounds) >= 3:
        names = {1: "决赛", 2: "半决赛", 4: "四分之一决赛",
                 8: "八分之一决赛", 16: "十六分之一决赛"}
        idx = 0
        for cnt in reversed(rounds):            # 大轮次在前（时间序）
            lab = names.get(cnt, "淘汰赛")
            for m in ms[idx:idx + cnt]:
                m["label"] = lab
                m["grp"] = "final" if cnt == 1 else "playoff"
            idx += cnt
    else:
        for m in ms:
            m["label"], m["grp"] = "循环赛", "regular"


# ---- 赛事适配：官方把淘汰赛错标成「常规赛」的赛事 ----------------------
# 2022–2025 的 KPL 春夏（2021 秋也把季后赛标成常规赛）：卡位赛 / 季后赛 /
# 决赛全是「常规赛(BO7)」，只能按日期聚类切回——间隔 ≥7 天开新簇，
# 首簇 ≤5 场即卡位赛（2022–2025 春夏赛制固定是 4 场），末场即总决赛。
REPAIR_PLAYIN = {"20220001", "20220002", "20230001", "20230002",
                 "20240001", "20240002", "20250001", "20250002", "20210004"}
# 年度总决赛（2024/2025）与 2022/2024 挑战者杯：双败淘汰直接开打，无卡位赛
REPAIR_PLAIN = {"20240003", "20250003", "20240004", "20220003"}
# 杯赛类：循环赛阶段叫「小组赛」而不是「常规赛」
CUP_RENAME = {"20220003", "20240004", "20210005", "20210003",
              "20200005", "20190006", "20200002", "20190002"}


def _repair_stages(ms: list[dict], lid: str) -> None:
    if lid in (REPAIR_PLAYIN | REPAIR_PLAIN):
        ko = [m for m in ms if m["grp"] == "playoff" and m["label"] == "常规赛"]
        if not ko:
            return
        clusters: list[list[dict]] = []
        for m in ko:
            gap = 99
            if clusters:
                try:
                    gap = (date.fromisoformat(m["date"])
                           - date.fromisoformat(clusters[-1][-1]["date"])).days
                except ValueError:
                    gap = 0
            if gap >= 7 or not clusters:
                clusters.append([m])
            else:
                clusters[-1].append(m)
        rest = ko
        if lid in REPAIR_PLAYIN and len(clusters) >= 2 and len(clusters[0]) <= 5:
            for m in clusters[0]:
                m["label"], m["grp"] = "卡位赛", "playin"
            rest = ko[len(clusters[0]):]
        for m in rest[:-1]:
            m["label"], m["grp"] = "季后赛", "playoff"
        if rest:
            rest[-1]["label"], rest[-1]["grp"] = "决赛", "final"
        if lid in CUP_RENAME:                       # 2024 挑战者杯的 BO3 循环
            for m in ms:
                if m["label"] == "常规赛":
                    m["label"] = "小组赛" if m["grp"] != "playoff" else "季后赛"
    elif lid in CUP_RENAME:
        for m in ms:
            if m["label"] == "常规赛":
                m["label"] = "小组赛" if m["grp"] != "playoff" else "季后赛"
    if lid == "20210003":
        # 2021 世冠：7/5–7/11 是选拔赛（BO7 淘汰赛 4 场 + BO1 循环 45 场），
        # 官方没标阶段 —— BO7 那 4 场被日期聚类误并进季后赛，单独摘出来
        for m in ms:
            if m["date"] <= "2021-07-11":
                m["label"] = "选拔赛"


# 官方 KPL 常规赛采用三轮分组赛、但官方比赛源不少赛季只写“常规赛”。
# 窗口来自当季公开赛程（不是按数据量均分），只重标 BO5 常规赛；卡位赛/季后赛仍按原标记处理。
KPL_ROUND_WINDOWS = {
    "202100201": [("2021-03-27", "2021-04-18"), ("2021-04-21", "2021-05-09"), ("2021-05-15", "2021-05-30")],
    "20210004":  [("2021-09-22", "2021-10-10"), ("2021-10-13", "2021-11-07"), ("2021-11-13", "2021-11-28")],
    "20220001":  [("2022-02-09", "2022-02-27"), ("2022-03-03", "2022-03-27"), ("2022-04-02", "2022-04-17")],
    "20220002":  [("2022-06-08", "2022-06-26"), ("2022-06-29", "2022-07-24"), ("2022-07-30", "2022-08-14")],
    "20230001":  [("2023-02-10", "2023-03-05"), ("2023-03-09", "2023-04-02"), ("2023-04-08", "2023-04-24")],
    "20230002":  [("2023-06-14", "2023-07-02"), ("2023-07-07", "2023-07-30"), ("2023-08-05", "2023-08-20")],
    "20240001":  [("2024-01-31", "2024-03-03"), ("2024-03-08", "2024-03-31"), ("2024-04-11", "2024-04-28")],
    "20240002":  [("2024-06-12", "2024-06-30"), ("2024-07-03", "2024-07-21"), ("2024-08-10", "2024-08-25")],
    "20250001":  [("2025-02-12", "2025-03-02"), ("2025-03-06", "2025-03-30"), ("2025-04-05", "2025-04-20")],
    "20250002":  [("2025-06-05", "2025-06-23"), ("2025-06-27", "2025-07-18"), ("2025-08-02", "2025-08-17")],
}

# 需要按历史赛区展示的 KPL 赛季。队名采用当季来源的显示名；子串匹配可兼容冠名变化。
KPL_DIVISION_TEAMS = {
    "L:King Pro League/2018/Spring": {
        "东区": ("Black Ananas", "EDward Gaming", "eStar Gaming", "QG Happy", "Royal Never Give Up", "WeFun"),
        "西区": ("AG Super Play", "Gank Gaming", "Team Hero", "JC Gaming", "X-Quest", "YTG Gaming"),
    },
    "L:King Pro League/2018/Fall": {
        "东区": ("Black Ananas", "EDward Gaming", "eStar Pro", "QG Happy", "Royal Never Give Up", "Rogue Warriors", "Topsports Gaming"),
        "西区": ("Gank Gaming", "Team Hero", "JC Gaming", "TS Gaming", "Team WE", "X-Quest", "YTG Gaming"),
    },
    "20190001": {
        "东区": ("BA黑凤梨", "EDG.M", "eStarPro", "QGhappy", "RNG.M", "TOPM", "VG"),
        "西区": ("GK", "Hero久竞", "JC", "RW侠", "TS", "WE", "XQ", "YTG"),
    },
    "20190004": {
        "东区": ("eStarPro", "QGhappy", "XQ", "EDG.M", "RNG.M", "TES", "VG"),
        "西区": ("AG超玩会", "DYG.JC", "Hero久竞", "RW侠", "TS", "YTG", "GK", "WE"),
    },
    "20200001": {
        "东区": ("LGD大鹅", "RNG.M", "广州TTG.XQ", "VG", "TES", "eStarPro", "Hero久竞", "上海EDG.M"),
        "西区": ("AG超玩会", "DYG", "TS", "WE", "GK", "YTG", "QGhappy", "RW侠"),
    },
}

KPL_2017_FALL_GROUPS = {
    "A组": ("AG Super Play", "eStar Gaming", "JC Gaming", "X-Quest", "AsGard Xiange", "Gank Gaming"),
    "B组": ("QG Happy", "WeFun", "EDward Gaming", "Royal Never Give Up", "YTG Gaming", "SuperViper"),
}

# 阶段内的组名无法从胜负排名推断（第一轮各组强弱不同，后续轮次还会升降换位）。
# 以下赛季有可核对的分组表，按当季队伍成员显式对齐，避免把连通分量按成绩误叫成 S/A/B。
KPL_STAGE_GROUPS = {
    "202100201": {
        "常规赛第一轮": {
            "S组": ("成都AG超玩会", "武汉eStarPro", "TES", "深圳DYG", "南京Hero久竞", "杭州LGD大鹅"),
            "A组": ("佛山GK", "广州TTG", "KSG", "北京WB", "西安WE", "重庆QGhappy"),
            "B组": ("MTG", "RW侠", "VG", "上海EDG.M", "RNG.M"),
        },
        "常规赛第二轮": {
            "S组": ("成都AG超玩会", "广州TTG", "佛山GK", "武汉eStarPro", "深圳DYG", "TES"),
            "A组": ("南京Hero久竞", "MTG", "RW侠", "KSG", "杭州LGD大鹅", "北京WB"),
            "B组": ("重庆QGhappy", "RNG.M", "VG", "西安WE", "上海EDG.M"),
        },
        "常规赛第三轮": {
            "S组": ("武汉eStarPro", "成都AG超玩会", "广州TTG", "南京Hero久竞", "佛山GK", "深圳DYG"),
            "A组": ("重庆QGhappy", "RW侠", "TES", "杭州LGD大鹅", "KSG", "MTG"),
        },
    },
    "20210004": {
        "常规赛第一轮": {
            "S组": ("武汉eStarPro", "重庆狼队", "广州TTG", "成都AG超玩会", "长沙TES.A", "南京Hero久竞"),
            "A组": ("佛山GK", "深圳DYG", "济南RW侠", "杭州LGD大鹅", "苏州KSG", "MTG"),
            "B组": ("北京WB", "上海RNG.M", "厦门VG", "西安WE", "上海EDG.M", "XYG"),
        },
        "常规赛第二轮": {
            "S组": ("武汉eStarPro", "广州TTG", "重庆狼队", "佛山GK", "成都AG超玩会", "MTG"),
            "A组": ("长沙TES.A", "XYG", "济南RW侠", "西安WE", "深圳DYG", "南京Hero久竞"),
            "B组": ("杭州LGD大鹅", "厦门VG", "上海EDG.M", "上海RNG.M", "北京WB", "苏州KSG"),
        },
        "常规赛第三轮": {
            "S组": ("武汉eStarPro", "重庆狼队", "长沙TES.A", "佛山GK", "广州TTG", "XYG"),
            "A组": ("成都AG超玩会", "深圳DYG", "MTG", "济南RW侠", "杭州LGD大鹅", "西安WE"),
        },
    },
    "20220001": {
        "常规赛第一轮": {
            "S组": ("重庆狼队", "武汉eStarPro", "XYG", "广州TTG", "佛山GK", "长沙TES.A"),
            "A组": ("西安WE", "杭州LGD大鹅", "成都AG超玩会", "深圳DYG", "MTG", "济南RW侠"),
            "B组": ("北京WB", "南京Hero久竞", "苏州KSG", "上海EDG.M", "上海RNG.M", "厦门VG"),
        },
        "常规赛第二轮": {
            "S组": ("重庆狼队", "武汉eStarPro", "XYG", "西安WE", "广州TTG", "杭州LGD大鹅"),
            "A组": ("佛山GK", "北京WB", "成都AG超玩会", "长沙TES.A", "南京Hero久竞", "深圳DYG"),
            "B组": ("MTG", "济南RW侠", "上海EDG.M", "上海RNG.M", "苏州KSG", "厦门VG"),
        },
        "常规赛第三轮": {
            "S组": ("佛山GK", "XYG", "重庆狼队", "武汉eStarPro", "广州TTG", "西安WE"),
            "A组": ("北京WB", "深圳DYG", "济南RW侠", "杭州LGD大鹅", "成都AG超玩会", "长沙TES.A"),
        },
    },
    "20220002": {
        "常规赛第一轮": {
            "S组": ("佛山GK", "北京WB", "武汉eStarPro", "重庆狼队", "XYG", "西安WE"),
            "A组": ("广州TTG", "成都AG超玩会", "深圳DYG", "长沙TES.A", "济南RW侠", "杭州LGD大鹅"),
            "B组": ("南京Hero久竞", "苏州KSG", "上海EDG.M", "上海RNG.M", "厦门VG", "火豹"),
        },
        "常规赛第二轮": {
            "S组": ("北京WB", "武汉eStarPro", "佛山GK", "重庆狼队", "成都AG超玩会", "广州TTG"),
            "A组": ("南京Hero久竞", "苏州KSG", "XYG", "西安WE", "长沙TES.A", "深圳DYG"),
            "B组": ("上海EDG.M", "厦门VG", "杭州LGD大鹅", "济南RW侠", "常山UUG", "上海RNG.M"),
        },
        "常规赛第三轮": {
            "S组": ("武汉eStarPro", "重庆狼队", "北京WB", "佛山GK", "广州TTG", "苏州KSG"),
            "A组": ("XYG", "南京Hero久竞", "成都AG超玩会", "上海EDG.M", "西安WE", "厦门VG"),
        },
    },
    "20230001": {
        "常规赛第二轮": {
            "S组": ("重庆狼队", "北京WB", "佛山DRG", "武汉eStarPro", "南京Hero久竞", "济南RW侠"),
            "A组": ("广州TTG", "杭州LGD大鹅", "苏州KSG", "郑州MTG", "长沙TES.A", "成都AG超玩会"),
            "B组": ("上海EDG.M", "西安WE", "厦门VG", "XYG", "深圳DYG", "上海RNG.M"),
        },
        "常规赛第三轮": {
            "S组": ("佛山DRG", "重庆狼队", "杭州LGD大鹅", "北京WB", "武汉eStarPro", "济南RW侠"),
            "A组": ("苏州KSG", "广州TTG", "长沙TES.A", "MTG", "南京Hero久竞", "成都AG超玩会"),
        },
    },
    "20230002": {
        "常规赛第二轮": {
            "S组": ("广州TTG", "武汉eStarPro", "成都AG超玩会", "重庆狼队", "北京WB", "深圳DYG"),
            "A组": ("佛山DRG", "XYG", "南京Hero久竞", "苏州KSG", "长沙TES.A", "杭州LGD.NBW"),
            "B组": ("济南RW侠", "上海EDG.M", "西安WE", "郑州MTG", "上海RNG.M", "厦门VG"),
        },
        "常规赛第三轮": {
            "S组": ("重庆狼队", "广州TTG", "佛山DRG", "武汉eStarPro", "北京WB", "成都AG超玩会"),
            "A组": ("长沙TES.A", "苏州KSG", "深圳DYG", "南京Hero久竞", "济南RW侠", "XYG"),
        },
    },
    "20240001": {
        "常规赛第二轮": {
            "S组": ("成都AG超玩会", "北京WB", "重庆狼队", "长沙TES.A", "杭州LGD.NBW", "厦门VG"),
            "A组": ("苏州KSG", "佛山DRG", "济南RW侠", "广州TTG", "BOA", "上海EDG.M"),
            "B组": ("武汉eStarPro", "深圳DYG", "西安WE", "上海RNG.M", "南京Hero久竞", "XYG"),
        },
        "常规赛第三轮": {
            "S组": ("成都AG超玩会", "北京WB", "重庆狼队", "上海EDG.M", "佛山DRG", "杭州LGD.NBW"),
            "A组": ("长沙TES.A", "济南RW侠", "武汉eStarPro", "苏州KSG", "南京Hero久竞", "广州TTG"),
        },
    },
    "20240002": {
        "常规赛第二轮": {
            "S组": ("苏州KSG", "成都AG超玩会", "佛山DRG", "广州TTG", "武汉eStarPro", "TCG"),
            "A组": ("济南RW侠", "重庆狼队", "北京WB", "杭州LGD.NBW", "西安WE", "上海RNG.M"),
            "B组": ("上海EDG.M", "长沙TES.A", "南京Hero久竞", "深圳DYG", "北京JDG", "九江TKL"),
        },
        "常规赛第三轮": {
            "S组": ("济南RW侠", "成都AG超玩会", "重庆狼队", "苏州KSG", "佛山DRG", "广州TTG"),
            "A组": ("杭州LGD.NBW", "武汉eStarPro", "上海EDG.M", "北京WB", "西安WE", "TCG"),
        },
    },
    "20250001": {
        "常规赛第二轮": {
            "S组": ("成都AG超玩会", "重庆狼队", "杭州LGD.NBW", "上海EDG.M", "南京Hero久竞", "广州TTG"),
            "A组": ("佛山DRG", "北京WB", "苏州KSG", "济南RW侠", "武汉eStarPro", "西安WE"),
            "B组": ("长沙TES.A", "情久", "上海RNG.M", "深圳KLG", "北京JDG", "深圳DYG"),
        },
        "常规赛第三轮": {
            "S组": ("成都AG超玩会", "北京WB", "重庆狼队", "上海EDG.M", "佛山DRG", "杭州LGD.NBW"),
            "A组": ("长沙TES.A", "济南RW侠", "武汉eStarPro", "苏州KSG", "南京Hero久竞", "广州TTG"),
        },
    },
    "20250002": {
        "常规赛第二轮": {
            "S组": ("重庆狼队", "苏州KSG", "成都AG超玩会", "广州TTG", "佛山DRG", "常山UUG"),
            "A组": ("北京WB", "杭州LGD.NBW", "情久", "北京JDG", "上海EDG.M", "武汉eStarPro"),
            "B组": ("上海RNG.M", "济南RW侠", "长沙TES.A", "南通Hero久竞", "深圳DYG", "西安WE"),
        },
        "常规赛第三轮": {
            "S组": ("成都AG超玩会", "北京WB", "广州TTG", "重庆狼队", "苏州KSG", "杭州LGD.NBW"),
            "A组": ("北京JDG", "情久", "上海EDG.M", "佛山DRG", "常山UUG", "上海RNG.M"),
        },
    },
    "20260001": {
        "常规赛第二轮": {
            "S组": ("深圳DYG", "苏州KSG", "重庆狼队", "桐乡情久", "广州TTG", "北京WB"),
            "A组": ("北京JDG", "成都AG超玩会", "南通Hero久竞", "长沙TES.A", "西安WE", "济南RW侠"),
            "B组": ("杭州LGD.NBW", "武汉eStarPro", "佛山DRG", "上海RNG.M", "上海EDG.M", "无锡TCG"),
        },
        "常规赛第三轮": {
            "S组": ("北京JDG", "重庆狼队", "苏州KSG", "成都AG超玩会", "北京WB", "深圳DYG"),
            "A组": ("杭州LGD.NBW", "南通Hero久竞", "广州TTG", "桐乡情久", "西安WE", "长沙TES.A"),
        },
    },
    "20260003": {
        "常规赛第二轮": {
            "S组": ("北京WB", "杭州LGD.NBW", "北京JDG", "广州TTG", "苏州KSG", "成都AG超玩会"),
            "A组": ("长沙TES.A", "重庆狼队", "济南RW侠", "SYG", "上海EDG.M", "南通Hero久竞"),
            "B组": ("佛山DRG", "西安WE", "上海RNG.M", "深圳DYG", "WST", "武汉eStarPro"),
        },
        "常规赛第三轮": {
            "S组": ("广州TTG", "北京WB", "北京JDG", "成都AG超玩会", "重庆狼队", "长沙TES.A"),
            "A组": ("上海EDG.M", "南通Hero久竞", "济南RW侠", "杭州LGD.NBW", "SYG", "苏州KSG"),
        },
    },
}


def _apply_kpl_stages(ms: list[dict], lid: str) -> None:
    """Restore official KPL regular-season round labels when the feed flattens them."""
    windows = KPL_ROUND_WINDOWS.get(lid)
    if not windows:
        return
    labels = ("常规赛第一轮", "常规赛第二轮", "常规赛第三轮")
    for m in ms:
        if m["grp"] != "regular" or (m.get("bo") or 0) != 5 or not m.get("date"):
            continue
        for label, (start, end) in zip(labels, windows):
            if start <= m["date"] <= end:
                m["label"] = label
                break


def _team_name_in(name: str, aliases: tuple[str, ...]) -> bool:
    # English names must match as complete names (e.g. “TS Gaming” must not
    # accidentally match “Topsports Gaming”); Chinese aliases can be contained in
    # a longer season-branded display name.
    return any(alias.casefold() == (name or "").casefold()
               or (any("\u4e00" <= ch <= "\u9fff" for ch in alias) and alias in (name or ""))
               for alias in aliases)


def _mid_num(match_id: str) -> int:
    """match_id 的数字部分。LP 源的 id 是 'L:61' 这种 —— 字典序排序
    'L:130' < 'L:61' 会把时间序排乱（LP 的 id 数字序就是时间序）。"""
    digits = "".join(ch for ch in (match_id or "") if ch.isdigit())
    return int(digits) if digits else 0


def _mkey(m: dict):
    return (m["date"], _mid_num(m["match_id"]), m["match_id"])


def pick_final(ms: list[dict]) -> dict | None:
    """总决赛 = 淘汰赛段里最晚的一场（同天取 BO 最高的）。
    官方只在少数赛季标了「决赛」阶段，其余靠这个规则兜底。
    LP 源没有时间戳（date 全空）—— 改用拓扑深度：晋级链最长、
    末端不再喂给任何场次的比赛才是总决赛（2016 秋的 BO5 首轮
    曾被 max(bo) 误判成决赛）。"""
    po = [m for m in ms if m["grp"] in ("playoff", "final")]
    if not po:
        return None
    if all(m["date"] for m in po):
        return max(po, key=lambda m: (m["date"], m["bo"], _mid_num(m["match_id"])))
    po_sorted = sorted(po, key=_mkey)
    last_by_team: dict[str, dict] = {}
    feeders: dict[int, list[dict]] = {}
    for m in po_sorted:
        fs = []
        for t in (m["t1"], m["t2"]):
            f = last_by_team.get(t)
            if f is not None and f not in fs:
                fs.append(f)
        feeders[id(m)] = fs
        last_by_team[m["t1"]] = m
        last_by_team[m["t2"]] = m
    depth: dict[int, int] = {}

    def dep(m: dict) -> int:
        if id(m) not in depth:
            depth[id(m)] = 1 + max([dep(f) for f in feeders[id(m)]] or [0])
        return depth[id(m)]

    return max(po_sorted, key=lambda m: (dep(m), _mid_num(m["match_id"])))


def agg_standings(ms: list[dict], tmap: dict) -> list[dict]:
    d: dict[str, dict] = {}
    for m in ms:
        if m["s1"] == 0 and m["s2"] == 0:
            continue                        # 未开赛 / 比分缺失
        for tid, gf, ga in ((m["t1"], m["s1"], m["s2"]), (m["t2"], m["s2"], m["s1"])):
            if not tid:
                continue
            rec = d.setdefault(tid, {"w": 0, "l": 0, "gw": 0, "gl": 0, "form": []})
            win = 1 if gf > ga else 0
            rec["w"] += win
            rec["l"] += 1 - win
            rec["gw"] += gf
            rec["gl"] += ga
            rec["form"].append(win)
    out = []
    for tid, r in d.items():
        n = r["w"] + r["l"]
        t = tmap.get(tid, {"name": tid, "abbr": "", "icon": ""})
        out.append({"team_id": tid, "name": t["name"], "abbr": t["abbr"],
                    "icon": t["icon"], "w": r["w"], "l": r["l"],
                    "gw": r["gw"], "gl": r["gl"], "diff": r["gw"] - r["gl"],
                    "winrate": round(100.0 * r["w"] / n, 1) if n else None,
                    "form": "".join("W" if x else "L" for x in r["form"][-5:])})
    out.sort(key=lambda x: (-x["w"], -x["diff"], -(x["winrate"] or 0), x["name"]))
    for i, x in enumerate(out):
        x["rank"] = i + 1
    return out


def _tag_bracket(ms: list[dict], final_id: str) -> None:
    """给淘汰赛段每场打 bracket 标签（wb / lb / final / ''）。

    判定用结构而不是元数据、也不是败场计数 —— 败场计数会栽在
    「种子直接进败者组」的赛制上（2019 春：每组第 3 名轮空进 LB R2，
    QGhappy/Hero久竞 零败打的第一场就是败者组）。结构判定一句话：
    **这场的负者后面还有比赛吗？** 有 → 胜者组（负者下沉）；
    没有 → 败者组（负者出局）。整届没有任何负者继续打 → 纯单败，
    不打标签，前端按阶段名+轮次命名、不分上下带。
    """
    po = [m for m in ms if m["grp"] in ("playoff", "final")]
    po.sort(key=_mkey)
    if not po:
        return
    pos = {id(m): i for i, m in enumerate(po)}
    later: dict[str, list[int]] = {}
    for m in po:
        later.setdefault(m["t1"], []).append(pos[id(m)])
        later.setdefault(m["t2"], []).append(pos[id(m)])

    def loser_continues(m: dict, mates: set[int]) -> bool:
        """负者在同一阶段段内、在本场之后还有比赛吗（跨段晋级不算 ——
        挑战者杯单败段的胜者进双败段，但负者直接出局，该段就是纯单败）"""
        if m["win_camp"] not in (1, 2):
            return False
        loser = m["t2"] if m["win_camp"] == 1 else m["t1"]
        return any(i in mates and i > pos[id(m)]
                   for i in later.get(loser, []))

    # 按阶段段分组判定：一段内没有任何负者继续打 → 该段纯单败不打标签。
    # 同一段内再按 ≥7 天间隔拆子段 —— 防止相隔一个多月的两段（如 2021 世冠
    # 选拔赛 BO7 与 8 月单败淘汰赛被官方标成同一阶段）互相喂「负者继续」。
    by_label: dict[str, list[dict]] = {}
    for m in po:
        by_label.setdefault(m["label"], []).append(m)
    groups: list[list[dict]] = []
    for lab, g in by_label.items():
        g.sort(key=lambda m: (m["date"], m["match_id"]))
        cur: list[dict] = []
        for m in g:
            gap = 99
            if cur:
                try:
                    gap = (date.fromisoformat(m["date"])
                           - date.fromisoformat(cur[-1]["date"])).days
                except ValueError:
                    gap = 0
            if gap >= 7 and cur:
                groups.append(cur)
                cur = [m]
            else:
                cur.append(m)
        if cur:
            groups.append(cur)
    for group in groups:
        mates = {pos[id(m)] for m in group}
        nonfinal = [m for m in group if m["match_id"] != final_id]
        any_cont = any(loser_continues(m, mates - {pos[id(m)]})
                       for m in nonfinal)
        for m in group:
            if m["match_id"] == final_id:
                m["bracket"] = "final"
            elif not any_cont:
                m["bracket"] = ""
            else:
                mates_wo = mates - {pos[id(m)]}
                m["bracket"] = "wb" if loser_continues(m, mates_wo) else "lb"


def build_bracket(ms: list[dict], final_id: str, tmap: dict) -> list[dict]:
    """淘汰赛进程：按阶段分列。阶段标签只有官方早期/2026 才齐全，
    2022—2025 由 _repair_stages 按日期聚类修复。每场带 bracket 标签
    （wb/lb/final），前端按它分组列、命名「胜者组/败者组/总决赛」。

    这里输出的是给前端的成品结构（队的 id/名/图标都拼好），
    不再复用 ms 里的原始行 —— 那些行的 t1/t2 还是 id 字符串。
    """
    _tag_bracket(ms, final_id)
    by: dict[str, list] = {}
    for m in ms:
        # 2021 世冠首轮选拔赛与淘汰赛之间还有 BO1 选拔赛及小组赛，
        # 不是同一棵晋级树。单独交给资格赛区块，避免按队名跨阶段误连。
        if m["label"] == "选拔赛" and m["bo"] == 7:
            continue
        # 卡位赛不是淘汰赛 —— 它是常规赛阶段之间的升降级对战，
        # 胜者只是拿段位席位、不产生晋级树，放树里会误导赛制理解。
        if m["grp"] not in ("playoff", "final"):
            continue
        lab = "决赛" if m["match_id"] == final_id else m["label"]
        by.setdefault(lab, []).append(m)
    cols = []
    for lab in sorted(by, key=lambda x: (100 if x == "决赛" else
                      (STAGE_ORDER.index(x) if x in STAGE_ORDER else 99), x)):
        mm = sorted(by[lab], key=lambda m: (m["date"], m["match_id"]))
        cols.append({"label": lab, "matches": [{
            "match_id": m["match_id"], "date": m["date"], "bo": m["bo"],
            "s1": m["s1"], "s2": m["s2"], "win_camp": m["win_camp"],
            "games": m.get("games", 0), "game_id": m.get("game_id", ""),
            "is_final": m["match_id"] == final_id,
            "bracket": m.get("bracket", ""),
            "t1": _team_ref(tmap, m["t1"], m["t1_name"]),
            "t2": _team_ref(tmap, m["t2"], m["t2_name"]),
        } for m in mm]})
    return cols


def build_qualifier(ms: list[dict], tmap: dict, lid: str) -> list[dict]:
    """独立列出有明确晋级规则、但不属于正赛淘汰树的首轮资格赛。"""
    if lid != "20210003":
        return []
    rows = []
    for m in sorted((x for x in ms if x["label"] == "选拔赛" and x["bo"] == 7), key=_mkey):
        rows.append({
            "match_id": m["match_id"], "date": m["date"], "bo": m["bo"],
            "s1": m["s1"], "s2": m["s2"], "win_camp": m["win_camp"],
            "games": m.get("games", 0), "game_id": m.get("game_id", ""),
            "t1": _team_ref(tmap, m["t1"], m["t1_name"]),
            "t2": _team_ref(tmap, m["t2"], m["t2_name"]),
        })
    return rows


def build_qualifier_round2(ms: list[dict], tmap: dict, lid: str) -> dict | None:
    """2021 世冠第二轮 BO1 单循环赛果及按官方胜负关系排序的积分榜。"""
    if lid != "20210003":
        return None
    rows = [m for m in ms if m["label"] == "选拔赛" and m["bo"] == 1]
    standings = agg_standings(rows, tmap)
    grouped: dict[int, list[dict]] = {}
    for row in standings:
        grouped.setdefault(row["w"], []).append(row)
    # 同胜场时按同组队伍间的直接胜负关系排序；本届两组并列均由直接交手决出。
    ranked: list[dict] = []
    for wins in sorted(grouped, reverse=True):
        tied = grouped[wins]
        if len(tied) > 1:
            ids = {r["team_id"] for r in tied}
            h2h = {tid: 0 for tid in ids}
            for m in rows:
                if m["t1"] in ids and m["t2"] in ids and m["s1"] != m["s2"]:
                    h2h[m["t1"] if m["s1"] > m["s2"] else m["t2"]] += 1
            tied.sort(key=lambda r: (-h2h[r["team_id"]], r["name"]))
        ranked.extend(tied)
    for i, row in enumerate(ranked, 1):
        row["rank"] = i
        row["qualified"] = i <= 5
    matches = [{
        "match_id": m["match_id"], "date": m["date"], "bo": m["bo"],
        "s1": m["s1"], "s2": m["s2"], "win_camp": m["win_camp"],
        "t1": _team_ref(tmap, m["t1"], m["t1_name"]),
        "t2": _team_ref(tmap, m["t2"], m["t2_name"]),
    } for m in sorted(rows, key=_mkey)]
    return {"matches": matches, "standings": ranked}


def build_playins(ms: list[dict], tmap: dict) -> list[dict]:
    """卡位赛 = 赛段之间的升降级对战（上段位末位 vs 下段位首位，
    胜者拿下一阶段更高段位的席位）。归到积分区单独展示，不进晋级树。

    分组标签：若常规赛分轮（2026 起 desc 带「常规赛第N轮」），用日期夹逼
    推断这场卡位赛属于哪个轮次过渡（第N轮结束之后 = N→N+1）；
    分轮信息缺失的（2022–2025 修复出来的卡位赛）老实标「阶段间」。
    """
    pin = [m for m in ms if m["grp"] == "playin"]
    if not pin:
        return []
    rounds = ["常规赛第一轮", "常规赛第二轮", "常规赛第三轮", "常规赛第四轮"]
    ends: list[tuple[str, str]] = []
    for lab in rounds:
        ds = [m["date"] for m in ms if m["label"] == lab]
        if ds:
            ends.append((lab, max(ds)))
    groups: dict[str, list] = {}
    for m in sorted(pin, key=lambda m: (m["date"], m["match_id"])):
        prev = None
        for lab, d in ends:
            if m["date"] >= d:
                prev = lab
        if prev:
            i = rounds.index(prev)
            key = f"{prev} → {rounds[i + 1] if i + 1 < len(rounds) else '季后赛'}"
        else:
            key = "常规赛 · 阶段间"
        groups.setdefault(key, []).append({
            "match_id": m["match_id"], "date": m["date"], "bo": m["bo"],
            "s1": m["s1"], "s2": m["s2"], "win_camp": m["win_camp"],
            "game_id": m.get("game_id", ""),
            "t1": _team_ref(tmap, m["t1"], m["t1_name"]),
            "t2": _team_ref(tmap, m["t2"], m["t2_name"]),
        })
    return [{"label": k, "matches": v} for k, v in groups.items()]


def league_leaders(con, lid: str, n_games: int, tmap: dict, omap: dict) -> dict:
    hname, hicon, _ = hero_maps(con)

    # Prefer exact totals from recorded games for KDA. If a historical season is
    # only partially present in game_players, fall back to the official season
    # averages below (their shared per-game denominator cancels in the ratio).
    player_totals = {}
    for total in con.execute("""
            SELECT p.openid, count(*) games,
                   count(p.kill_num) nk, count(p.death_num) nd, count(p.assist_num) na,
                   sum(p.kill_num) kills, sum(p.death_num) deaths, sum(p.assist_num) assists
            FROM game_players p JOIN games_all g ON g.game_id=p.game_id
            WHERE g.league_id=? AND p.openid<>''
            GROUP BY p.openid""", (lid,)):
        player_totals[total["openid"]] = total

    players = []
    for r in con.execute("""SELECT openid, team_id, player_name, position_desc, stats_json
                            FROM season_player_stats WHERE league_id=?""", (lid,)):
        st = _load(r["stats_json"])
        t = tmap.get(r["team_id"] or "", {})
        games = st.get("battle_count") or 0
        totals = player_totals.get(r["openid"])
        if (totals and totals["games"] == games and totals["nk"] == games
                and totals["nd"] == games and totals["na"] == games):
            kda = ((totals["kills"] or 0) + (totals["assists"] or 0)) / max(1, totals["deaths"] or 0)
        else:
            avg_k = st.get("avg_kill_num")
            avg_d = st.get("avg_death_num")
            avg_a = st.get("avg_assist_num")
            kda = ((avg_k + avg_a) / avg_d if avg_d else
                   ((avg_k + avg_a) * games if avg_k is not None and avg_a is not None else None))
        players.append({
            "player_key": omap.get(r["openid"], ""), "name": r["player_name"],
            "team_id": r["team_id"] or "", "team_name": t.get("name", ""),
            "team_icon": t.get("icon", ""), "position": r["position_desc"] or "",
            "games": games,
            "wins": st.get("victory_battle_count") or 0,
            "winrate": _r(100 * (st.get("win_rate") or 0), 1),
            "kda": _r(kda, 2), "k": _r(st.get("avg_kill_num"), 2),
            "d": _r(st.get("avg_death_num"), 2), "a": _r(st.get("avg_assist_num"), 2),
            "gold": _r(st.get("avg_gold")), "gpm": _r(st.get("avg_gpm"), 1),
            "hurt": _r(st.get("avg_hurt_to_hero_total")),
            "part": _r(st.get("avg_participation_rate"), 1),
            "gold_rate": _r(100 * (st.get("avg_gold_rate") or 0), 1),
            "hurt_rate": _r(100 * (st.get("avg_hurt_to_hero_total_rate") or 0), 1),
            "convert": _r(st.get("avg_damage_convert_rate"), 2),
        })
    players.sort(key=lambda x: (-x["games"], -(x["kda"] or 0), x["name"]))
    for i, x in enumerate(players):
        x["rank"] = i + 1

    # season_player_stats 对 2019 各赛季不全（有的队只收录 1-8 人，晴一/芥蒂这类直接没有）。
    # 名单缺的人从 game_players 聚合补上，口径对齐名单列；gold_rate/hurt_rate/convert
    # 逐局侧算不出官方口径，置 None 由前端显示 —。
    nkey_l: dict[str, str] = {}
    for r in con.execute("""
            SELECT gp.player_name nm, gp.player_key pk
            FROM game_players gp JOIN games_all g ON g.game_id=gp.game_id
            WHERE g.league_id=? AND gp.player_key<>'' AND gp.player_name<>''
            GROUP BY gp.player_name, gp.player_key""", (lid,)):
        nkey_l.setdefault(r["nm"], r["pk"])
    have = {p["name"] for p in players}
    for r in con.execute("""
            SELECT coalesce(nullif(p.player_key,''), 'N:'||p.player_name) k,
                   max(p.player_name) name, count(*) games,
                   max(p.team_id) tid,
                   sum(CASE WHEN (p.camp=1 AND g.winner_camp=1)
                         OR (p.camp=2 AND g.winner_camp=2) THEN 1 ELSE 0 END) wins,
                   count(CASE WHEN g.winner_camp IN (1,2) THEN 1 END) known_games,
                   count(p.kill_num) nk, count(p.death_num) nd, count(p.assist_num) na,
                   count(p.gold) ngold, count(p.hurt_to_hero_total) nhurt,
                   sum(p.kill_num) sk, sum(p.death_num) sd, sum(p.assist_num) sa,
                   sum(p.gold) sgold, sum(p.hurt_to_hero_total) shurt,
                   avg(p.participation_rate) apart,
                   sum(coalesce(g.duration_sec,0)) sdur
            FROM game_players p JOIN games_all g ON g.game_id=p.game_id
            WHERE g.league_id=? AND p.player_name<>''
            GROUP BY k""", (lid,)):
        if r["name"] in have:
            continue
        k, g_, d_, a_ = r["k"], r["sk"], r["sd"], r["sa"]
        games = r["games"] or 0
        wins = r["wins"] or 0
        pk = "" if k.startswith("N:") else k
        if not pk:
            pk = nkey_l.get(r["name"], "")
        players.append({
            "player_key": pk, "name": r["name"],
            "team_id": r["tid"] or "", "team_name": tmap.get(r["tid"] or "", {}).get("name", ""),
            "team_icon": tmap.get(r["tid"] or "", {}).get("icon", ""), "position": "",
            "games": games, "wins": wins,
            "winrate": _r(100.0 * wins / r["known_games"], 1) if r["known_games"] else None,
            "kda": _r((g_ + a_) / max(1, d_), 2) if all(v is not None for v in (g_, d_, a_)) else None,
            "k": _r(g_ / r["nk"], 2) if r["nk"] else None,
            "d": _r(d_ / r["nd"], 2) if r["nd"] else None,
            "a": _r(a_ / r["na"], 2) if r["na"] else None,
            "gold": (_r(r["sgold"] / r["ngold"])
                     if games and r["sgold"] is not None else None),
            "gpm": (_r(r["sgold"] / max(1, r["sdur"]) * 60, 1)
                    if r["sdur"] and r["sgold"] is not None else None),
            "hurt": (_r(r["shurt"] / r["nhurt"])
                     if games and r["shurt"] is not None else None),
            "part": _r(r["apart"], 1) if r["apart"] is not None else None,
            "gold_rate": None, "hurt_rate": None, "convert": None,
        })
    players.sort(key=lambda x: (-x["games"], -(x["kda"] or 0), x["name"]))
    for i, x in enumerate(players):
        x["rank"] = i + 1

    heroes = []
    if n_games:
        for r in con.execute("""
                SELECT h.hero_id,
                       sum(CASE WHEN h.is_ban=0 THEN 1 ELSE 0 END) picks,
                       sum(CASE WHEN h.is_ban=1 THEN 1 ELSE 0 END) bans,
                       count(CASE WHEN h.is_ban=0 AND g.winner_camp IN (1,2) THEN 1 END) known_picks,
                       sum(CASE WHEN h.is_ban=0 AND ((h.camp=1 AND g.winner_camp=1)
                                OR (h.camp=2 AND g.winner_camp=2)) THEN 1 ELSE 0 END) wins
                FROM game_heroes h JOIN games_all g ON g.game_id=h.game_id
                WHERE g.league_id=? GROUP BY h.hero_id""", (lid,)):
            p, b, w = r["picks"] or 0, r["bans"] or 0, r["wins"] or 0
            heroes.append({
                "hero_id": r["hero_id"], "name": hname.get(r["hero_id"], str(r["hero_id"])),
                "icon": hicon.get(r["hero_id"], ""), "picks": p, "bans": b, "wins": w,
                "appear": p + b, "winrate": round(100.0 * w / r["known_picks"], 1) if r["known_picks"] else None,
                "pick_rate": round(100.0 * p / n_games, 1),
                "ban_rate": round(100.0 * b / n_games, 1)})
        heroes.sort(key=lambda x: (-x["appear"], -x["picks"], x["name"]))
        for i, x in enumerate(heroes):
            x["rank"] = i + 1

    teams = []
    for r in con.execute("""SELECT team_id, stats_json FROM season_team_stats
                            WHERE league_id=?""", (lid,)):
        st = _load(r["stats_json"])
        t = tmap.get(r["team_id"] or "", {})
        teams.append({
            "team_id": r["team_id"], "name": t.get("name", r["team_id"]),
            "icon": t.get("icon", ""), "abbr": t.get("abbr", ""),
            "games": st.get("battle_count") or 0,
            "wins": st.get("victory_battle_count") or 0,
            "winrate": _r(100 * (st.get("win_rate") or 0), 1),
            "kda": _r(st.get("avg_kda"), 2), "k": _r(st.get("avg_kill_num"), 2),
            "d": _r(st.get("avg_death_num"), 2), "a": _r(st.get("avg_assist_num"), 2),
            "gold": _r(st.get("avg_gold")), "gpm": _r(st.get("avg_gpm"), 1),
            "tyrant": _r(100 * (st.get("avg_kill_all_tyrant_control_rate") or 0), 1),
            "tower": _r(st.get("avg_push_tower_num"), 2),
            "first_blood": _r(st.get("avg_first_blood_cnt"), 2),
        })
    teams.sort(key=lambda x: (-(x["winrate"] or 0), -x["games"]))
    for i, x in enumerate(teams):
        x["rank"] = i + 1
    return {"players": players, "heroes": heroes, "teams": teams}


def league_mvp(con, lid: str, final_m: dict | None, tmap: dict, omap: dict) -> dict:
    """「游戏内 MVP」榜：统计官方对局数据里的游戏结算标记（game_players.is_mvp）。

    该字段不是赛事官方赛后评选的本局最佳；两者必须分开记录与展示。

    2026-10 起不再展示「大场 MVP」—— 那是按胜方局 MVP 次数**推导**的，
    官方根本没有这个奖项，列在榜上就是编数据。FMVP 同理：只认
    Liquipedia 收录的官方奖项 + data/fmvp_manual.json 人工核验表。

    历史坑（保留备注，别再踩）：
    1. 聚合类查询里 GROUP BY openid 会把所有 NULL 合并成一桶，
       好几个人的数据加总成假人（2019 春「道尔 37 次」事件）。
    2. 官方对局接口对 2019 一批选手从不回 openid —— 无 key 的行
       按名字兜底聚合，能挂到已知 key 就挂，挂不上建 N: 条目。
    """
    pos = {omap.get(r["openid"], ""): (r["position_desc"] or "")
           for r in con.execute("SELECT openid, position_desc FROM season_player_stats "
                                "WHERE league_id=? AND position_desc<>''", (lid,))}
    pos.pop("", None)
    # 联赛内 昵称→player_key：回填后大多数行有 key，这里给漏网的 match_mvp 行兜底
    nkey: dict[str, str] = {}
    for r in con.execute("""
            SELECT gp.player_name nm, gp.player_key pk
            FROM game_players gp JOIN games_all g ON g.game_id=gp.game_id
            WHERE g.league_id=? AND gp.player_key<>'' AND gp.player_name<>''
            GROUP BY gp.player_name, gp.player_key""", (lid,)):
        nkey.setdefault(r["nm"], r["pk"])

    rows: dict[str, dict] = {}

    def _entry(key: str, name: str) -> dict:
        return rows.setdefault(key, {"player_key": "" if key.startswith("N:") else key,
                                     "name": name, "team_id": "",
                                     "team_name": "", "team_icon": "",
                                     "position": pos.get("" if key.startswith("N:") else key, ""),
                                     "game_mvps": 0, "match_mvps": 0})

    for r in con.execute("""
            SELECT p.player_key, max(p.player_name) name, count(*) n, max(p.team_id) tid
            FROM game_players p JOIN games_all g ON g.game_id=p.game_id
            WHERE g.league_id=? AND p.is_mvp=1 AND p.player_key<>''
            GROUP BY p.player_key""", (lid,)):
        e = _entry(r["player_key"], r["name"])
        e["game_mvps"] = r["n"]
        if not e["team_id"]:
            e["team_id"] = r["tid"] or ""

    for e in rows.values():
        t = tmap.get(e["team_id"] or "", {})
        e["team_name"], e["team_icon"] = t.get("name", ""), t.get("icon", "")
    out = sorted(rows.values(), key=lambda x: (-x["game_mvps"], x["name"]))
    for i, x in enumerate(out):
        x["rank"] = i + 1

    # FMVP：只认官方奖项 —— Liquipedia 收录（2016–2018）+
    # data/fmvp_manual.json 人工核验表（2019 起，逐届与官方战报/盘点核对）。
    # 查不到就空着，绝不用「胜方局 MVP 次数」推导一个出来冒充。
    fm = None
    man = FMVP_MANUAL.get(lid)
    if man:
        # Manual awards may be known for a player with no match rows in this
        # event (for example, international events without KPL game logs).
        # Prefer the explicitly verified profile key, then fall back to the
        # event-local nickname lookup.
        pkey = man.get("player_key") or nkey.get(man["name"], "")
        fm = {"name": man["name"], "player_key": pkey,
              "team_name": man.get("team", ""), "team_icon": "",
              "award": "总决赛 MVP", "source": "manual:" + man.get("src", "")}
    return {"top": out[:30], "final_manual": fm}


def lp_team_names(con) -> dict:
    """Liquipedia 奖项里 team 存的是短代号（as / qgh / hero / qg …），
    这里建一张「代号 -> 可读队名」的解析表。中文正式名优先，其次 LP 英文名。"""
    def build():
        m: dict[str, str] = {}
        for r in con.execute("SELECT lp_team, official_name FROM lp_team_links"):
            if r["lp_team"] and r["official_name"]:
                m[(r["lp_team"] or "").lower()] = r["official_name"]
        for r in con.execute("SELECT team_name, abbr FROM teams_all "
                             "WHERE source='liquipedia' AND abbr<>''"):
            m.setdefault((r["abbr"] or "").lower(), r["team_name"])
        for r in con.execute("SELECT team, canonical FROM lp_teams"):
            m.setdefault((r["team"] or "").lower(), r["canonical"] or r["team"])
        return m
    return cached("lpteamnames", 3600.0, build)


def _lp_team_name(nmap: dict, key: str) -> str:
    k = (key or "").strip().lower()
    if not k:
        return ""
    if k in nmap:
        return nmap[k]
    for name, cn in nmap.items():          # 'qgh' -> 'qghappy'、'as' -> 'asgard xiange'
        if name.startswith(k) or k.startswith(name):
            return cn
    return ""                              # 认不出来就只显示选手名，不硬编


def lp_awards(con, lid: str) -> list[dict]:
    row = con.execute("SELECT awards_json FROM lp_tournaments WHERE page=?",
                      (lid[2:],)).fetchone()
    if not row:
        return []
    try:
        aw = json.loads(row["awards_json"] or "[]")
    except Exception:                       # noqa: BLE001
        return []
    nmap = lp_team_names(con)
    return [{"award": x.get("award", ""), "player": x.get("player", ""),
             "team": x.get("team", ""),
             "team_name": _lp_team_name(nmap, x.get("team"))}
            for x in aw if isinstance(x, dict)]


def _official_fmvp(awards: list[dict]) -> dict | None:
    """从 Liquipedia 奖项里挑出总决赛 MVP（2016-2018 的官方奖项，只有 LP 收录）。"""
    for a in awards or []:
        if "mvp" in (a.get("award") or "").lower():
            return {"name": a.get("player") or "", "team_name": a.get("team_name") or "",
                    "award": a.get("award") or "", "source": "liquipedia"}
    return None


LEAGUE_LOCAL_VISUALS = {
    # 本地保存的赛事主视觉/赛事标识，来源与裁切说明见 data/league_visual_sources.json。
    "W:1121": "/assets/leagues/2022-kic.png",
    "L:King Pro League/2016/Fall": "/assets/leagues/2016-kpl-fall.jpg",
    "L:King Pro League/2017/Spring": "/assets/leagues/2017-kpl-spring.jpg",
    "L:King Pro League/2017/Fall": "/assets/leagues/2017-kpl-fall.jpg",
    "L:Honor of Kings Champion Cup/2017": "/assets/leagues/2017-champion-cup.jpg",
    "L:King Pro League/2018/Spring": "/assets/leagues/2018-kpl-spring.png",
    "L:King Pro League/2018/Fall": "/assets/leagues/2018-kpl-fall.png",
    "L:Honor of Kings Champion Cup/2018": "/assets/leagues/2018-champion-cup.jpg",
    "L:Honor of Kings Champion Cup/2018/Winter": "/assets/leagues/2018-winter-champion-cup.jpg",
}


def _league_meta(con, lid: str) -> dict | None:
    if lid.startswith("W:"):
        r = con.execute("SELECT * FROM wp_tournaments WHERE eid=?", (lid[2:],)).fetchone()
        if not r:
            return None
        dtext = (r["date_text"] or "").replace("/", "-")
        sd, _, ed = dtext.partition(" — ")
        return {"league_id": lid, "league_name": r["name"] or lid,
                "year": _int(r["year"]), "league_type_name": "",
                "start_time": sd.strip(), "end_time": ed.strip(),
                "league_icon": LEAGUE_LOCAL_VISUALS.get(lid, ""), "source": "wanplus",
                "city": "", "venue": "", "prizepool": "", "team_number": 0}
    if lid.startswith("L:"):
        r = con.execute("SELECT * FROM lp_tournaments WHERE page=?", (lid[2:],)).fetchone()
        if not r:
            return None
        return {"league_id": lid, "league_name": r["cn_name"] or r["name"] or lid[2:],
                "year": _int(r["year"]), "league_type_name": r["series"] or "",
                "start_time": r["sdate"] or "", "end_time": r["edate"] or "",
                "league_icon": LEAGUE_LOCAL_VISUALS.get(lid, ""), "source": "liquipedia",
                "city": r["city"] or "", "venue": r["venue"] or "",
                "prizepool": r["prizepool"] or "", "team_number": _int(r["team_number"])}
    r = con.execute("SELECT * FROM leagues WHERE league_id=?", (lid,)).fetchone()
    if not r:
        return None
    d = dict(r)
    d["source"] = "official"
    return d


def _team_ref(tmap: dict, tid: str, fallback_name: str = "") -> dict:
    t = tmap.get(tid, {})
    return {"team_id": tid, "name": t.get("name") or fallback_name or tid,
            "icon": t.get("icon", ""), "abbr": t.get("abbr", "")}


def _rr_leader(ms: list[dict], overall: list[dict], tmap: dict,
               lg: dict) -> dict | None:
    """纯循环赛赛事（无任何淘汰赛大场）且已结束 → 积分第一作为头名。
    预选赛类（2019 夏预选这种纯 RR）没有决赛可打，头名就是出线状元。
    进行中的赛事不套这个兜底（end_time 在未来 → 榜首只是暂时的）。"""
    if not overall or any(m["grp"] in ("playoff", "final") for m in ms):
        return None
    end = (lg.get("end_time") or "")[:10]
    if end and end >= date.today().isoformat():
        return None
    top = overall[0]
    ref = _team_ref(tmap, top["team_id"], top["name"])
    ref["rr"] = True
    ref["score"] = f"{top['w']}胜{top['l']}负"
    return ref


def attach_match_games(con, lid: str, matches: list[dict]) -> None:
    """Link schedule rows to games, including strictly verified cross-source series.

    Display linking only: never changes match keys, scores, camps or stored data.
    """
    groups: dict[str, list[dict]] = {}
    for row in con.execute("""SELECT g.match_key,g.game_id,g.date,g.team1_id,g.team2_id,
                                    g.team1_name,g.team2_name,g.winner_camp
                             FROM games_all g
                             LEFT JOIN battles b ON g.source='official'
                                  AND g.game_id='O:'||b.battle_id
                             WHERE g.league_id=?
                             ORDER BY g.date,COALESCE(b.battle_seq,0),g.game_id""", (lid,)):
        groups.setdefault(row["match_key"], []).append(dict(row))
    # Date + canonical team IDs + complete per-team result must all agree.
    def signature(date, teams, scores):
        if not date or len(set(teams)) != 2 or not all(teams):
            return None
        return date, tuple(sorted(zip(teams, scores)))
    candidates: dict[tuple, list[str]] = {}
    for key, games in groups.items():
        summary = game_series_summary(games)
        if not summary["complete_results"] or len({g["date"] for g in games}) != 1:
            continue
        teams = summary["teams"]
        sig = signature(games[0]["date"], [t["team_id"] for t in teams], [t["wins"] for t in teams])
        if sig:
            candidates.setdefault(sig, []).append(key)
    targets: dict[tuple, int] = {}
    for match in matches:
        sig = signature(match["date"], [match["t1"], match["t2"]], [match["s1"], match["s2"]])
        targets[sig] = targets.get(sig, 0) + 1
    for match in matches:
        key = match["match_id"]
        if key not in groups:
            sig = signature(match["date"], [match["t1"], match["t2"]], [match["s1"], match["s2"]])
            found = candidates.get(sig, [])
            key = found[0] if len(found) == 1 and targets[sig] == 1 else ""
        games = groups.get(key, [])
        match["games"] = len(games)
        match["game_id"] = games[0]["game_id"] if games else ""


def api_league(con, lid: str) -> dict:
    lg = _league_meta(con, lid)
    if not lg:
        return {"error": "not found"}
    tmap = team_map(con, lid)          # 该赛季的历史队名，不是现名
    omap = openid_map(con)

    ms = league_matches(con, lid)
    for m in ms:                            # 补队名（官方 matches 只存 id）
        for s in ("1", "2"):
            if not m[f"t{s}_name"]:
                m[f"t{s}_name"] = tmap.get(m[f"t{s}"], {}).get("name", m[f"t{s}"])

    fin = pick_final(ms)
    final_id = fin["match_id"] if fin else ""

    attach_match_games(con, lid, ms)
    champ = runner = None
    if fin and fin["win_camp"] in (1, 2) and fin["s1"] != fin["s2"]:
        w, l = (1, 2) if fin["win_camp"] == 1 else (2, 1)
        champ = _team_ref(tmap, fin[f"t{w}"], fin[f"t{w}_name"])
        champ["score"] = fin[f"s{w}"]
        runner = _team_ref(tmap, fin[f"t{l}"], fin[f"t{l}_name"])
        runner["score"] = fin[f"s{l}"]

    n_games = con.execute("SELECT count(*) FROM games_all WHERE league_id=?",
                          (lid,)).fetchone()[0]

    # 积分榜只统计联赛/小组等常规阶段；淘汰赛及卡位赛只通过赛程图展示。
    regular_ms = [m for m in ms if m["label"] != "选拔赛" and
                  (m["grp"] == "regular" or m["label"] == "小组赛"
                   or m["label"].startswith("常规赛") or m["label"] in ("擂台赛", "循环赛"))]
    st = {}
    if regular_ms:
        st["overall"] = agg_standings(regular_ms, tmap)
    if champ is None and regular_ms:
        champ = _rr_leader(regular_ms, st.get("overall", []), tmap, lg)
    # 分轮 / 分组积分榜：2026 起常规赛分三轮，杯赛有小组赛、擂台赛——
    # 这些粒度单独出 tab，只出有数据的。卡位赛不进 tab：每队只打一场，
    # 胜负表没意义，它走下面单独的升降级对战卡。
    stage_labels = list(dict.fromkeys(m["label"] for m in regular_ms
                                      if m["label"] not in ("", "常规赛")))
    for lab in stage_labels:
        mm = [m for m in regular_ms if m["label"] == lab]
        if mm:
            st[lab] = agg_standings(mm, tmap)

    def grouped_rows(matches, rows):
        """Split a stage only when its round-robin schedule has disconnected groups."""
        if not matches or not rows:
            return []
        phase_name = matches[0].get("label") or ""
        phase_groups = KPL_STAGE_GROUPS.get(lid, {}).get(phase_name)
        if phase_groups:
            result = []
            for label, aliases in phase_groups.items():
                part = [r for r in rows if _team_name_in(r["name"], aliases)]
                part.sort(key=lambda x: (-x["w"], -x["diff"], -(x["winrate"] or 0), x["name"]))
                for rank, row in enumerate(part, 1):
                    row = dict(row); row["rank"] = rank
                    part[rank - 1] = row
                if part:
                    result.append({"label": label, "rows": part})
            if sum(len(g["rows"]) for g in result) == len(rows):
                return result
        # Some historic divisions played cross-division matches; their full schedule is
        # therefore connected. Use the season's published membership instead of graph shape.
        manual = KPL_DIVISION_TEAMS.get(lid)
        if manual and matches is regular_ms:
            by_id = {r["team_id"]: r for r in rows}
            result = []
            for label, needles in manual.items():
                part = [r for r in rows if _team_name_in(r["name"], needles)]
                part.sort(key=lambda x: (-x["w"], -x["diff"], -(x["winrate"] or 0), x["name"]))
                for rank, row in enumerate(part, 1):
                    row = dict(row); row["rank"] = rank
                    part[rank - 1] = row
                if part:
                    result.append({"label": label, "rows": part})
            if sum(len(g["rows"]) for g in result) == len(rows):
                return result
        # 2017 Fall was explicitly drawn into A/B groups.
        if lid == "L:King Pro League/2017/Fall" and matches is regular_ms:
            result = []
            for label, needles in KPL_2017_FALL_GROUPS.items():
                part = [r for r in rows if _team_name_in(r["name"], needles)]
                part.sort(key=lambda x: (-x["w"], -x["diff"], -(x["winrate"] or 0), x["name"]))
                for rank, row in enumerate(part, 1):
                    row = dict(row); row["rank"] = rank
                    part[rank - 1] = row
                if part:
                    result.append({"label": label, "rows": part})
            if sum(len(g["rows"]) for g in result) == len(rows):
                return result
        adj = {}
        for m in matches:
            if m["s1"] == 0 and m["s2"] == 0:
                continue
            a, b = m["t1"], m["t2"]
            if a and b:
                adj.setdefault(a, set()).add(b)
                adj.setdefault(b, set()).add(a)
        unseen = set(adj)
        comps = []
        while unseen:
            todo = [unseen.pop()]
            comp = set(todo)
            while todo:
                for nxt in adj.get(todo.pop(), ()):
                    if nxt in unseen:
                        unseen.remove(nxt); comp.add(nxt); todo.append(nxt)
            comps.append(comp)
        if len(comps) < 2:
            return []
        comps.sort(key=lambda c: min((r["rank"] for r in rows if r["team_id"] in c), default=999))
        # Stable, neutral labels unless the season/source explicitly names phase groups.
        prefix = "分区" if len(comps) == 2 else "分组"
        season_name = lg.get("league_name", "")
        year = int(lg.get("year") or 0)
        if "第一轮" in phase_name and year >= 2023:
            # These are draw pools, not the later S/A/B tiers. The official pages
            # call them 第一组/第二组/第三组; never infer A/B/C from rank.
            names = ["第一组", "第二组", "第三组"]
        else:
            names = (["东区", "西区"] if len(comps) == 2 and lid in KPL_DIVISION_TEAMS
                 else ["A组", "B组"] if len(comps) == 2 and year in (2016, 2017)
                      and "秋季赛" in season_name and "KPL" in season_name
                 else ["S组", "A组", "B组"] if len(comps) == 3 and "第二轮" in phase_name
                 else ["S组", "A组"] if len(comps) == 2 and "第三轮" in phase_name
                 else ["S组", "A组", "B组"] if len(comps) == 3 and "第一轮" in phase_name and year < 2023
                 else [f"{prefix}{i+1}" for i in range(len(comps))])
        result = []
        by_id = {r["team_id"]: r for r in rows}
        for i, comp in enumerate(comps):
            part = [by_id[t] for t in comp if t in by_id]
            part.sort(key=lambda x: (-x["w"], -x["diff"], -(x["winrate"] or 0), x["name"]))
            for rank, row in enumerate(part, 1):
                row = dict(row); row["rank"] = rank
                part[rank-1] = row
            if part:
                result.append({"label": names[i] if i < len(names) else f"{prefix}{i+1}", "rows": part})
        return result

    grouped_standings = {}
    if regular_ms:
        # From 2021 onward teams move between S/A/B tiers each round. A single
        # season-wide graph is therefore not a meaningful set of groups.
        grouped_standings["overall"] = ([] if lid in KPL_ROUND_WINDOWS
                                         else grouped_rows(regular_ms, st.get("overall", [])))
        for key in list(st):
            if key != "overall":
                grouped_standings[key] = grouped_rows([m for m in regular_ms if m["label"] == key], st[key])

    stages: dict[str, int] = {}
    for m in ms:
        stages[m["label"]] = stages.get(m["label"], 0) + 1

    lead = league_leaders(con, lid, n_games, tmap, omap)
    mvp = league_mvp(con, lid, fin, tmap, omap)
    if lid.startswith("L:"):
        mvp["awards"] = lp_awards(con, lid)
    # FMVP：人工核验表（中文名、可链到选手页）优先，LP 奖项（2016–2018）兜底
    mvp["final_official"] = (mvp.get("final_manual")
                             or _official_fmvp(mvp.get("awards")))
    if mvp["final_official"] and lid in FMVP_SKINS:
        mvp["final_official"]["fmvp_skin"] = FMVP_SKINS[lid]
    mvp.pop("final_manual", None)

    def player_visual(name, key=""):
        row = None
        if key:
            row = con.execute("""SELECT u.player_key, u.current_name, u.segments,
                       coalesce(lp.local_id,'') local_name, coalesce(p.player_icon,'') avatar
                FROM players_unified u LEFT JOIN players p ON p.openid=u.openid
                LEFT JOIN lp_players lp ON lp.lp_id=u.lp_id
                WHERE u.player_key=?""", (key,)).fetchone()
        if not row and name:
            keys = {r[0] for r in con.execute("""SELECT DISTINCT p.player_key FROM game_players p
                JOIN games_all g USING(game_id) WHERE g.league_id=? AND p.player_name=? AND p.player_key<>''""",
                (lid, name))}
            if len(keys) == 1:
                key = next(iter(keys))
                row = con.execute("""SELECT u.player_key, u.current_name, u.segments,
                           coalesce(lp.local_id,'') local_name, coalesce(p.player_icon,'') avatar
                    FROM players_unified u LEFT JOIN players p ON p.openid=u.openid
                    LEFT JOIN lp_players lp ON lp.lp_id=u.lp_id
                    WHERE u.player_key=?""", (key,)).fetchone()
        if not row:
            return {"player_key": key, "name": name, "avatar": ""}
        visual = _apply_player_display(dict(row))
        return {"player_key": visual["player_key"], "name": visual["current_name"],
                "avatar": PLAYER_PORTRAITS.get(key, {}).get("url") or visual["avatar"]}

    if mvp.get("final_official"):
        mvp["final_official"].update(player_visual(mvp["final_official"].get("name", ""),
                                                   mvp["final_official"].get("player_key", "")))
    regular_awards_path = os.path.join(HERE, "data", "regular_season_mvp.json")
    with open(regular_awards_path, encoding="utf-8") as f:
        regular_award = json.load(f).get(lid)
    regular_key = profile_event(con, lid).get("regular_key") if regular_award else ""
    regular_visual = player_visual(regular_award.get("name", ""), regular_key) if regular_award else None
    skin_icon = ""
    skin_hero_icon = ""
    skin = (mvp.get("final_official") or {}).get("fmvp_skin") or FMVP_SKINS.get(lid)
    if skin and skin.get("hero"):
        hero_names, hero_icons, _ = hero_maps(con)
        skin_hero_icon = next((hero_icons[hid] for hid, name in hero_names.items()
                               if name == skin["hero"]), "")
    try:
        with open(os.path.join(HERE, "data", "fmvp_skin_icon_sources.json"), encoding="utf-8") as f:
            skin_icon = next((x.get("path", "") for x in json.load(f) if x.get("league_id") == lid), "")
    except (OSError, ValueError):
        pass

    players = con.execute("""
        SELECT count(DISTINCT p.player_key) FROM game_players p
        JOIN games_all g ON g.game_id=p.game_id
        WHERE g.league_id=? AND p.player_key<>''""", (lid,)).fetchone()[0]
    heroes = con.execute("""
        SELECT count(DISTINCT h.hero_id) FROM game_heroes h
        JOIN games_all g ON g.game_id=h.game_id WHERE g.league_id=?""", (lid,)).fetchone()[0]

    return {
        "league": lg,
        "summary": {
            "matches": len(ms), "battles": n_games,
            "teams": len({m["t1"] for m in ms} | {m["t2"] for m in ms}),
            "players": players, "heroes": heroes,
            "start": ms[0]["date"] if ms else "", "end": ms[-1]["date"] if ms else "",
            "champion": champ, "runner_up": runner,
            "final": ({"match_id": fin["match_id"], "date": fin["date"], "bo": fin["bo"],
                       "t1": _team_ref(tmap, fin["t1"], fin["t1_name"]),
                       "t2": _team_ref(tmap, fin["t2"], fin["t2_name"]),
                       "s1": fin["s1"], "s2": fin["s2"], "win_camp": fin["win_camp"]}
                      if fin else None),
        },
        "stages": [{"label": k, "n": v} for k, v in
                   sorted(stages.items(),
                          key=lambda kv: (STAGE_ORDER.index(kv[0])
                                          if kv[0] in STAGE_ORDER else 99, kv[0]))],
        "standings": st,
        "grouped_standings": grouped_standings,
        "bracket": build_bracket(ms, final_id, tmap),
        "qualifier": build_qualifier(ms, tmap, lid),
        "qualifier_round2": build_qualifier_round2(ms, tmap, lid),
        "playins": build_playins(ms, tmap),
        "leaders": lead,
        "mvp": mvp,
        "honours": {"champion": champ, "fmvp": mvp.get("final_official"),
                    "fmvp_skin_icon": skin_icon, "fmvp_skin_hero_icon": skin_hero_icon,
                    "regular_mvp": regular_visual},
    }


def api_leagues(con) -> dict:
    """赛季卡片墙：每个赛季的年份、名称、大场/局数、冠军。"""
    def build():
        rows = []
        ids = [(r["league_id"], "official")
               for r in con.execute("SELECT league_id FROM leagues")]
        ids += [(f"L:{r['page']}", "liquipedia")
                for r in con.execute("SELECT page FROM lp_tournaments")]
        # 玩加独有赛事（KPL 预选赛 / 席位赛）：只上有实际局数据的
        ids += [(r["lid"], "wanplus")
                for r in con.execute("""SELECT DISTINCT league_id AS lid FROM games_all
                                        WHERE league_id LIKE 'W:%'""")]
        for lid, src in ids:
            lg = _league_meta(con, lid)
            if not lg:
                continue
            tmap = team_map(con, lid)      # 卡片墙的冠军也要用当年的队名
            ms = league_matches(con, lid)
            fin = pick_final(ms)
            champ = None
            if fin and fin["win_camp"] in (1, 2) and fin["s1"] != fin["s2"]:
                w = 1 if fin["win_camp"] == 1 else 2
                champ = _team_ref(tmap, fin[f"t{w}"], fin[f"t{w}_name"])
            if champ is None:
                champ = _rr_leader(ms, agg_standings(ms, tmap), tmap, lg)
            n_games = con.execute("SELECT count(*) FROM games_all WHERE league_id=?",
                                  (lid,)).fetchone()[0]
            if not ms and not n_games:
                continue            # LP 的预选赛/外卡赛没有逐场数据，不上墙
            rows.append({
                "league_id": lid, "league_name": lg["league_name"],
                "year": lg["year"], "type": lg["league_type_name"] or "",
                "source": src, "start": lg["start_time"][:10], "icon": lg["league_icon"],
                "matches": len(ms), "battles": n_games,
                "teams": len({m["t1"] for m in ms} | {m["t2"] for m in ms}),
                "champion": champ,
            })
        rows.sort(key=lambda x: (x["year"], x["start"], x["league_id"]), reverse=True)
        return {"leagues": rows}
    return cached("leagues", 300.0, build)


# ---------------------------------------------------------------- HTTP


class Handler(BaseHTTPRequestHandler):
    server_version = "KPLData/1.0"

    def log_message(self, fmt, *a):        # 安静点
        pass

    def _send_body(self, body, ctype, cache_control="no-cache", code=200):
        # ETag prevents repeated transfers; compression especially helps full filter lists.
        etag = 'W/"' + hashlib.sha256(body).hexdigest()[:24] + '"'
        if code == 200 and self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache_control)
            self.send_header("Vary", "Accept-Encoding")
            self.end_headers()
            return
        compressed = "gzip" in self.headers.get("Accept-Encoding", "") and len(body) > 1024
        if compressed:
            body = gzip.compress(body, compresslevel=4, mtime=0)
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.send_header("ETag", etag)
        self.send_header("Vary", "Accept-Encoding")
        if compressed:
            self.send_header("Content-Encoding", "gzip")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass  # Navigation can cancel a request after its response was computed.

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False, default=str, separators=(",", ":")).encode("utf-8")
        self._send_body(body, "application/json; charset=utf-8", "private, no-cache", code)

    def _static(self, path: str):
        if path == "/" or path == "":
            path = "/index.html"
        fp = os.path.abspath(os.path.join(WEB, path.lstrip("/")))
        if os.path.commonpath([WEB, fp]) != WEB or not os.path.isfile(fp):
            self.send_error(404, "not found")
            return
        ctype = mimetypes.guess_type(fp)[0] or "application/octet-stream"
        if ctype.startswith("text") or ctype.endswith("javascript"):
            ctype += "; charset=utf-8"
        with open(fp, "rb") as f:
            self._send_body(f.read(), ctype)

    def do_GET(self):                       # noqa: N802
        # BaseHTTPRequestHandler 用 latin-1 解出 self.path，未转义的中文会变乱码；
        # 先还原成 UTF-8 再解析 query。
        raw = self.path.encode("latin-1", "replace").decode("utf-8", "replace")
        u = urllib.parse.urlparse(raw)
        p = u.path
        q = urllib.parse.parse_qs(u.query)
        # Static assets need no SQLite connection or query.
        if not p.startswith("/api/"):
            return self._static(p)
        con = db()
        try:
            def one(key, default=""):
                return (q.get(key) or [default])[0]
            routes = {
                "/api/meta": lambda: api_meta(con),
                "/api/games": lambda: api_games(con, Filters(q)),
                "/api/data-query": lambda: api_query(con, q, Filters, team_lineage_ids, hero_maps),
                "/api/data-options": lambda: api_options(con, q, Filters, team_lineage_ids, canonical_team_id),
                "/api/teams": lambda: api_lookup(con, "teams", one("q"), int(one("page", "1")), int(one("size", "50")), "games"),
                "/api/players": lambda: api_lookup(con, "players", one("q"), int(one("page", "1")), int(one("size", "50")), "games"),
                "/api/heroes": lambda: api_lookup(con, "heroes", "", 1, int(one("size", "200")), "picks"),
                "/api/team": lambda: api_team(con, one("id")),
                "/api/player": lambda: api_player(con, one("id")),
                "/api/hero": lambda: api_hero(con, int(one("id", "0"))),
                "/api/game": lambda: api_game(con, one("id")),
                "/api/series": lambda: api_series(con, one("id")),
                "/api/leagues": lambda: api_leagues(con),
                "/api/league": lambda: api_league(con, one("id")),
            }
            if p not in routes:
                return self._json({"error": "unknown endpoint"}, 404)
            # Invalidate response AND derived caches after an external data update.
            revision = tuple((os.stat(f).st_mtime_ns, os.stat(f).st_size)
                             if os.path.exists(f) else (0, 0) for f in (DB, DB + "-wal"))
            with _clock:
                if getattr(self.server, "data_revision", None) != revision:
                    _cache.clear()
                    clear_api_query_cache()
                    self.server.data_revision = revision
                if len(_cache) > 256:
                    oldest = min(_cache, key=lambda k: _cache[k][0])
                    del _cache[oldest]
            key = "http:" + p + "?" + urllib.parse.urlencode(sorted((k, tuple(v)) for k, v in q.items()), doseq=True)
            return self._json(cached(key, 30.0, routes[p]))
        except Exception as e:
            import traceback
            traceback.print_exc()
            return self._json({"error": str(e)}, 500)
        finally:
            con.close()
            _local.con = None



def main() -> None:
    if not os.path.exists(DB):
        print("找不到 kpl.db，请先跑 build_games_all.py", file=sys.stderr)
        return
    try:                       # 预热 meta：它要扫 game_heroes 全表（~200ms），
        api_meta(db())         # 放到启动时算，首个用户请求就是热的。
    except Exception:          # noqa: BLE001
        pass
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"KPL 数据站  →  http://127.0.0.1:{PORT}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


if __name__ == "__main__":
    main()
