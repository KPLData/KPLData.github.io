# KPL 数据站

历年 KPL 及已收录杯赛的比赛、选手、战队与英雄数据查询。

网站：<https://kpldata.github.io/>

## 两种运行方式

- 本地：Python 标准库后端读取根目录的 `kpl.db`，运行 `python server.py`，默认打开 `http://127.0.0.1:8000/`。
- GitHub Pages：浏览器通过 Pyodide 在 Web Worker 中执行相同的 Python 查询代码，使用经过压缩的只读网站数据集，无需在线 Python 服务器。首页和常用目录已预生成；首次访问会加载查询运行时和数据，数据包可缓存在浏览器中。

本地 `kpl.db` 是维护数据的来源。GitHub 上只发布网站所用的表、公开比赛资料和网页素材，不上传抓取缓存、登录凭据、临时工作目录、数据库备份或研究截图。

## 更新线上数据

1. 在本地维护好 `kpl.db`、`data/` 中的荣誉和身份映射、`web/` 页面。
2. 执行 `python deploy/build_pages.py`。构建脚本以只读事务读取当前库（包括已经提交的 WAL 数据），导出网页使用的表并保留索引。结果位于 `.runtime/github-pages/`。
3. 本地预览：`python -m http.server 8012 --bind 127.0.0.1 --directory .runtime/github-pages`。这是静态服务器，可以确认网页不依赖 `/api` 后端。
4. 把源码改动提交到 `main`，把 `.runtime/github-pages/` 中的完整构建产物发布到 `gh-pages` 分支。GitHub Pages 的发布来源为该分支的根目录。

构建输出包含 `dataset/manifest.json`，记录数据集哈希、表行数和运行时版本。新数据使用新的文件名，避免浏览器继续使用旧数据。构建不会修改原数据库。

## 文件结构

- `server.py` / `data_query.py`：本地与浏览器版共享的统计、筛选和详情逻辑。
- `web/`：页面、样式、交互及本地素材。
- `data/*.json`：网站运行需要的赛事荣誉、选手身份与头像等映射。
- `deploy/`：GitHub Pages 构建脚本、浏览器查询适配层。

网页保留缺失值，不把缺失统计当作零。游戏结算 MVP 与赛事官方评选的小局 MVP 为不同字段；赛事 FMVP 使用已核实的荣誉记录。

比赛数据来源包括官方赛事接口、Liquipedia 和玩加电竞；图片和赛事标识的权利属于各自权利人。Pyodide 固定为 0.28.3，运行时随网站发布，并附其许可证。
