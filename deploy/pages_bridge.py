"""Run the existing, read-only API in a browser worker (no HTTP server)."""
import json
from urllib.parse import parse_qs, urlsplit
import server as app


def request(url):
    parsed = urlsplit(url)
    q = parse_qs(parsed.query)
    one = lambda name, default="": (q.get(name) or [default])[0]
    con = app.db()
    routes = {
        "/api/meta": lambda: app.api_meta(con),
        "/api/games": lambda: app.api_games(con, app.Filters(q)),
        "/api/data-query": lambda: app.api_query(con, q, app.Filters, app.team_lineage_ids, app.hero_maps),
        "/api/data-options": lambda: app.api_options(con, q, app.Filters, app.team_lineage_ids, app.canonical_team_id),
        "/api/teams": lambda: app.api_lookup(con, "teams", one("q"), int(one("page", "1")), int(one("size", "50")), "games"),
        "/api/players": lambda: app.api_lookup(con, "players", one("q"), int(one("page", "1")), int(one("size", "50")), "games"),
        "/api/heroes": lambda: app.api_lookup(con, "heroes", "", 1, int(one("size", "200")), "picks"),
        "/api/team": lambda: app.api_team(con, one("id")),
        "/api/player": lambda: app.api_player(con, one("id")),
        "/api/hero": lambda: app.api_hero(con, int(one("id", "0"))),
        "/api/game": lambda: app.api_game(con, one("id")),
        "/api/series": lambda: app.api_series(con, one("id")),
        "/api/leagues": lambda: app.api_leagues(con),
        "/api/league": lambda: app.api_league(con, one("id")),
    }
    if parsed.path not in routes:
        raise ValueError("Unknown endpoint: " + parsed.path)
    if len(app._cache) > 128:
        oldest = min(app._cache, key=lambda key: app._cache[key][0])
        del app._cache[oldest]
    return json.dumps(routes[parsed.path](), ensure_ascii=False, default=str, separators=(",", ":"))
