"""Build a self-contained GitHub Pages site from the current read-only database.

Usage: python deploy/build_pages.py
The source kpl.db is opened read-only, including its committed WAL data.
Only tables used by the website are exported; crawler caches and local files
are never copied into the publication directory.
"""
from __future__ import annotations
import concurrent.futures
import gzip
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import shutil
import sqlite3
import sys
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / '.runtime' / 'github-pages'
PYODIDE = '0.28.3'
CDN = f'https://cdn.jsdelivr.net/pyodide/v{PYODIDE}/full/'
DATA_FILES = [
    'fmvp_manual.json', 'fmvp_skins.json', 'fmvp_skin_icon_sources.json',
    'player_portraits.json', 'player_competition_names.json',
    'player_selection_awards.json', 'team_names.json', 'team_history_logos.json',
    'regular_season_mvp.json', 'official_openid_identity_merges.json',
    'player_exact_nickname_profiles.json', 'player_recorded_nickname_merges.json',
    'league_visual_sources.json',
]


def packed_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def download(url, path):
    if path.exists() and path.stat().st_size:
        return
    with urllib.request.urlopen(url, timeout=90) as response:
        payload = response.read()
    path.write_bytes(payload)
    print('Runtime:', path.name, len(payload), flush=True)


def build():
    OUT.mkdir(parents=True, exist_ok=True)
    shutil.copytree(ROOT / 'web', OUT, dirs_exist_ok=True)
    source = '\n'.join((ROOT / name).read_text(encoding='utf8') for name in ('server.py', 'data_query.py'))
    src = sqlite3.connect((ROOT / 'kpl.db').as_uri() + '?mode=ro', uri=True)
    src.execute('BEGIN')
    dst = sqlite3.connect(':memory:')
    schemas = {r[0]: r[1] for r in src.execute("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
    tables = sorted(name for name in schemas if re.search(r'\b' + re.escape(name) + r'\b', source))
    counts = {}
    for name in tables:
        dst.execute(schemas[name])
        cursor = src.execute(f'SELECT * FROM "{name}"')
        dst.executemany(f'INSERT INTO "{name}" VALUES (' + ','.join('?' for _ in cursor.description) + ')', cursor)
        counts[name] = dst.execute(f'SELECT count(*) FROM "{name}"').fetchone()[0]
        assert counts[name] == src.execute(f'SELECT count(*) FROM "{name}"').fetchone()[0]
    for name, sql in src.execute("SELECT tbl_name,sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL"):
        if name in tables:
            dst.execute(sql)
    dst.commit()
    src.rollback()
    src.close()
    assert dst.execute('PRAGMA quick_check').fetchone()[0] == 'ok'
    raw = dst.serialize()
    compressed = gzip.compress(raw, compresslevel=6, mtime=0)
    sha = hashlib.sha256(compressed).hexdigest()
    data_dir = OUT / 'dataset'
    data_dir.mkdir(exist_ok=True)
    # Remove only obsolete generated dataset artifacts inside this build output.
    for old in data_dir.glob('kpl-*.sqlite.gz'):
        old.unlink()
    db_name = f'dataset/kpl-{sha[:16]}.sqlite.gz'
    (OUT / db_name).write_bytes(compressed)
    print(f'Dataset: {len(raw)/1048576:.2f} MiB -> {len(compressed)/1048576:.2f} MiB, {counts["games_all"]} games', flush=True)

    bundle = {name: (ROOT / name).read_text(encoding='utf8') for name in ('server.py', 'data_query.py')}
    bundle['pages_bridge.py'] = (ROOT / 'deploy/pages_bridge.py').read_text(encoding='utf8')
    for name in DATA_FILES:
        bundle['data/' + name] = (ROOT / 'data' / name).read_text(encoding='utf8')
    engine = packed_json(bundle)
    revision = hashlib.sha256((sha + engine).encode()).hexdigest()[:16]
    engine_name = f'dataset/engine-{revision}.json'
    for old in data_dir.glob('engine-*.json'):
        old.unlink()
    (OUT / engine_name).write_text(engine, encoding='utf8')
    manifest = {'revision': revision, 'pyodide': PYODIDE, 'engine': engine_name,
                'database': {'file': db_name, 'bytes': len(compressed), 'uncompressed_bytes': len(raw), 'sha256': sha},
                'counts': counts}
    (OUT / 'dataset/manifest.json').write_text(packed_json(manifest), encoding='utf8')

    # Pre-render the initial catalog/home requests so the page opens before the
    # browser has loaded the query engine. These use the exact exported data.
    sys.path.insert(0, str(ROOT))
    sys.path.insert(0, str(ROOT / 'deploy'))
    import pages_bridge
    dst.row_factory = sqlite3.Row
    dst.execute('PRAGMA query_only=ON')
    pages_bridge.app._local.con = dst
    presets = [
        '/api/meta', '/api/leagues', '/api/games?size=60&sort=date&order=desc',
        '/api/heroes?size=12', '/api/heroes?size=200',
        '/api/players?size=12', '/api/players?size=2000', '/api/teams?size=500',
    ]
    preload = {}
    for url in presets:
        parsed = urllib.parse.urlsplit(url)
        query = urllib.parse.urlencode(sorted(urllib.parse.parse_qsl(parsed.query)))
        normalized = parsed.path + ('?' + query if query else '')
        preload[normalized] = json.loads(pages_bridge.request(url))
    (OUT / 'pages-preload.js').write_text('window.KPL_PAGES_MANIFEST=' + packed_json(manifest) + ';\nwindow.KPL_PAGES_PRELOAD=' + packed_json(preload) + ';\n', encoding='utf8')
    for name in ('pages-worker.js', 'pages-transport.js'):
        shutil.copy2(ROOT / 'deploy' / name, OUT / name)
    app_path = OUT / 'app.js'
    app = app_path.read_text(encoding='utf8')
    fetch_code = 'r = await fetch(url, {signal: AbortSignal.timeout(20000)});'
    assert app.count(fetch_code) == 1, 'The API transport changed; review the Pages adapter.'
    app = app.replace(fetch_code, 'r = window.KPLPages ? await window.KPLPages.fetch(url) : await fetch(url, {signal: AbortSignal.timeout(20000)});')
    app = app.replace('请确认后端已启动：<code>python server.py</code>', '请检查网络连接后刷新重试。')
    app_path.write_text(app, encoding='utf8')
    index_path = OUT / 'index.html'
    index = index_path.read_text(encoding='utf8')
    marker = '<script src="/query-duel.js'
    assert index.count(marker) == 1
    index = index.replace(marker, f'<script src="/pages-preload.js?v={revision}" defer></script>\n<script src="/pages-transport.js?v={revision}" defer></script>\n' + marker)
    index_path.write_text(index, encoding='utf8')
    (OUT / '.nojekyll').write_text('', encoding='utf8')

    vendor = OUT / 'vendor' / 'pyodide'
    vendor.mkdir(parents=True, exist_ok=True)
    download(CDN + 'pyodide-lock.json', vendor / 'pyodide-lock.json')
    lock = json.loads((vendor / 'pyodide-lock.json').read_text(encoding='utf8'))
    sqlite_package = lock['packages']['sqlite3']
    names = ['pyodide.js', 'pyodide.asm.js', 'pyodide.asm.wasm', 'python_stdlib.zip', sqlite_package['file_name']]
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        for future in [pool.submit(download, CDN + name, vendor / name) for name in names]:
            future.result()
    assert hashlib.sha256((vendor / sqlite_package['file_name']).read_bytes()).hexdigest() == sqlite_package['sha256']
    download(f'https://raw.githubusercontent.com/pyodide/pyodide/{PYODIDE}/LICENSE', vendor / 'LICENSE')
    files = [p for p in OUT.rglob('*') if p.is_file() and '.git' not in p.relative_to(OUT).parts]
    assert max(p.stat().st_size for p in files) < 100 * 1024**2
    assert sum(p.stat().st_size for p in files) < 1024**3
    print('Pages build:', OUT, 'files:', len(files), 'MiB:', round(sum(p.stat().st_size for p in files)/1048576, 2), flush=True)


if __name__ == '__main__':
    build()
