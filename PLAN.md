# 第三阶段开发方案：新版「合成空间站 · Liquid Glass」全屏画廊重构与长期架构地基

## 0. 目标、分支与红线约束

### 核心目标
将现有 4 层嵌套弹窗式的「合成空间站」，升级为面向长期产品演进的 **独立全屏 Liquid Glass 液态玻璃画廊工作区**，一次性解决「找自己图点 4 层」「每批上百张图卡顿/难扫图」「不能整批或多选打包 ZIP」「网格直拉整张原图慢」四大核心痛点，并为未来扩展（全站统一液态玻璃视觉、项目/客户分组、收藏标星、管理员权限）打牢底层地基。

### 分支要求
- 基于当前 `main`（`9167e76`）新建独立开发分支：`feat/phase3-space-station-liquid-glass`。
- 完成后保持工作区整洁，不要推送远端或部署线上（交回 Antigravity 验收）。

### 严格红线（不得违反）
1. **Python 3.9 生产兼容性**：生产 ECS（`ainian-cwb`）运行 **Python 3.9**。所有新建或修改的 `.py` 文件顶部必须包含 `from __future__ import annotations`，严禁在运行时使用 Python 3.10+ 语法（如 `match/case`、运行时 `isinstance(x, A | B)` 或未加 future 的 `dict[str, str | None]`）。
2. **画质与现有业务零回归**：
   - 不改动主工作台合成管线、`< 300 KB` JPG 输出算法、模板工坊/海报设计无损 RGBA PNG 导出。
   - 不改动主工作台自定义命名规则（留作后续独立方案）。
   - 不改动云端模板库 / 图片库 / 预设库 / 配方库 / 字体库的现有全员共享规则。
   - 空间站「放大预览」「单张下载」「整批/多选打包 ZIP」必须 **100% 直取 OSS 完整原图**；仅网格缩略图与胶片条走轻量缩略图接口。
3. **2C / 3.5 GB 内存服务器安全底线**：
   - 缩略图本地磁盘缓存必须有严格体积与数量上限（LRU 淘汰），绝不无限膨胀。
   - ZIP 打包必须使用磁盘临时文件 + `ZIP_STORED`（JPG 本身已压缩，避免无意义 CPU 压缩与内存暴涨），流式返回并在响应完成后清理临时文件，强制数量与字节上限保护。
4. **安全与权限边界**：
   - 保持全员已登录账号可浏览、放大预览、单张下载、打包 ZIP（仅限未过期的 `section == "history"` 记录）。
   - 批量移入回收站 / 批量恢复必须对**每一条记录**严格执行 `_can_manage_archive_record` 权限校验，所有写操作与 POST 导出接口必须执行 `check_origin(request)`。
   - 空间站接口与缩略图响应必须带 `Cache-Control: private, ...` 与 `Vary: Cookie`，防止跨账号缓存泄露。

---

## 1. 架构总览（面向长期产品演进）

| 层级 | 模块 / 文件 | 长期演进价值 |
| :--- | :--- | :--- |
| **后端 · 缩略图解耦层** | `food_compositor/archive_thumbs.py`（新增） | 本地有界 LRU 缩略图缓存（480px 轻图），与业务路由解耦；后期切换 OSS 图片处理或 CDN 时前端 0 改动 |
| **后端 · 目录与分页增强** | `server.py`（增强 `GET /api/composition-archive`） | `batch_folders` 支持一次返回每批前 7 张预览 + 模板分布（消除 N+1）；`page` 支持服务端按 `template_name` / `q` 筛选 + 游标分页（扛住单批 100~300+ 张图） |
| **后端 · 标准化批量协议** | `server.py`（新增 3 个批量端点） | 统一 `entry_keys[]` 与 `{ succeeded, failed, skipped }` 批量协议 + 流式 `export-zip`（支持 `selected` / `batch` 双模式），后期可直接扩展批量打标/收藏/转存 |
| **前端 · 独立液态玻璃设计系统** | `web/src/styles/liquidGlass.css`（新增） | 抽离作用域隔离的 Apple Liquid Glass 材质、135° 镜面高光描边、日/夜主题变量，后期可平滑复用到主工作台与模板工坊 |
| **前端 · 模块化全屏画廊** | `web/src/archive/`（新增目录） | 全屏一级工作区（`#space-station`），默认直达「我的作品」7 天时间流 → 每批 7 张精选预览 + 第 8 格液态玻璃 `+N` 展开卡 → 单批专注分页画廊 + 悬浮多选舱 + 暗房胶片条灯箱 |

---

## 2. 后端分步实现清单

### 步骤 2.1：新增有界磁盘缩略图缓存模块 `food_compositor/archive_thumbs.py`
- [x] 新建 `food_compositor/archive_thumbs.py`（首行 `from __future__ import annotations`），实现 `ArchiveThumbCache`：
  - 存储目录：默认 `runtime/archive_thumbs/`（支持构造参数传入以便单测隔离 `tmp_path`）。
  - 缓存上限常量（支持环境变量覆盖）：
    - `MAX_THUMB_BYTES = 128 * 1024 * 1024`（128 MB）
    - `MAX_THUMB_FILES = 4000`
    - `THUMB_MAX_WIDTH = 480`、`THUMB_MAX_HEIGHT = 960`、`THUMB_QUALITY = 80`
  - 缓存键：`sha256(f"{owner}~{entry_id}~{updated_at or ''}".encode("utf-8")).hexdigest()[:32] + ".jpg"`（同一记录更新时自然失效，避免陈旧缓存）。
  - 核心方法 `get_or_create(cache_key: str, loader: Callable[[], bytes | None]) -> bytes | None`：
    1. 命中本地缓存文件时，`os.utime` 更新访问/修改时间（每 60s 节流一次避免多余写 IO）并直接返回字节。
    2. 未命中时调用 `loader()` 读取原图字节；若返回 `None` 则返回 `None`。
    3. 使用 Pillow 解码缩略图：`ImageOps.exif_transpose(img)` → 转 `RGB`（处理 RGBA/P/L 模式）→ 若原图本身宽 `<= 480` 且原字节 `<= 45 * 1024` 则可直接保留原字节，否则 `img.thumbnail((480, 960), Image.Resampling.LANCZOS)` 保存为 `JPEG (quality=80, optimize=True, progressive=True)`。
    4. 写入同一目录临时文件后 `os.replace` 原子落盘，并发请求同一键使用分段锁避免重复解码。
    5. 异步或在锁内轻量触发裁剪 `_prune_if_needed()`：当文件数超过上限或总字节超过上限时，按 `st_mtime` 从旧到新删除至上限的 80%（避免每次写入都扫全盘，可用写入计数节流，例如每 50 次写入或超过阈值时裁剪）。
  - 解码异常兜底：若个别历史文件 Pillow 无法解码，安全回退返回原图字节（不报 500）。

### 步骤 2.2：图片接口支持轻量缩略图 `?thumb=1`（`server.py`）
- [x] 更新 `GET /api/composition-archive/{entry_id}/image`：
  - 新增可选查询参数 `thumb: bool = False`。
  - **强约束**：当 `download=True` 时，**无条件忽略 `thumb`**，走原有 `archive.read_image(..., download=True, mark_exported=True)` 返回完整无损原图，响应头 `Cache-Control: private, no-store` + `Vary: Cookie` + `Content-Disposition`。
  - 当 `thumb=True` 且 `download=False` 时：
    1. 通过 `archive.get(owner, entry_id)` 验证记录存在且未过期（不限制 `section`，回收站卡片也能看缩略图）。
    2. 通过 `ArchiveThumbCache.get_or_create(...)` 读取或生成缩略图（loader 调用 `archive.read_image(owner, entry_id, download=False, mark_exported=False)`，绝不修改 OSS JSON）。
    3. 返回 `Response(thumb_bytes, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=3600", "Vary": "Cookie"})`。
  - 当 `thumb=False` 且 `download=False` 时（放大灯箱原图）：保持原图返回，增加 `Vary: Cookie` 头。

### 步骤 2.3：增强 `GET /api/composition-archive`（预览项 + 模板统计 + 服务端筛选）
- [x] 在 `server.py` 的 `list_composition_archive` 中增强以下能力（完全向后兼容旧参数）：
  1. 响应头统一确保包含 `Cache-Control: private, no-store` 与 `Vary: Cookie`。
  2. **`view == "batch_folders"` 新增 `previews: int = 0`（校验 `0 <= previews <= 12`）**：
     - 对每个分组，同时在 `history` 和 `trash` 两个 `section` 下都尝试提取 `username`（使用 `_archive_record_owner_username(record)`，确保回收站批次也能准确归属到当前账号）。
     - 统计该批次内各 `template_name` 的出现次数，输出 `templates: [{"name": str, "count": int}, ...]`（按 count 降序，其次按名称排序）。
     - 当 `previews > 0` 时，对该批次记录按与 `view == "page"` 一致的顺序排序（`history` 按 `history_timestamp` 倒序；`trash` 按 `trashed_at` / `saved_at` 倒序），取前 `previews` 条构造 `preview_items`：
       - 每条包含：`id`, `archive_key`, `name`, `product_name`, `template_name`, `section`, `saved_at`, `downloaded_at`, `trashed_at`, `expires_at`, `username`, `width`, `height`, 以及当前请求动态计算的 `can_manage`（通过 `_can_manage_archive_record`）。
     - 注意：当 `previews == 0` 时不返回 `preview_items`，保持旧调用方响应体积最小且 100% 兼容现有测试。
  3. **`view == "page"` 新增 `template_name: str | None = None` 与 `q: str | None = None`**：
     - 在按 `section` / `day` / `folder` / `batch` 筛选完当前批次全部记录后：
       - 若传入 `q`（strip 后非空，限长 120 字符），做不区分大小写子串匹配 `name` / `product_name` / `template_name`。
       - 在应用 `template_name` 过滤**之前**，计算该集合的 `templates: [{"name": str, "count": int}, ...]` 并返回在响应顶层，这样前端点击某个模板胶囊时，其余模板胶囊和计数依然完整保留。
       - 若传入 `template_name`（strip 后非空），精确过滤 `record.get("template_name") == template_name`。
     - 将 `template_name` 与 `q` 写入 `next_cursor` 的 base64 JSON 并在解析 cursor 时校验（使用 `.get("template_name")` / `.get("q")` 保持兼容性）。
     - 响应结构：`{"items": page, "next_cursor": next_cursor, "total": total, "templates": templates}`。

### 步骤 2.4：新增标准化批量操作与流式 ZIP 导出接口（`server.py`）
- [x] **常量定义**（可在单测中 monkeypatch）：
  - `ARCHIVE_BATCH_MAX_ITEMS = 200`
  - `ARCHIVE_ZIP_MAX_ITEMS = 200`
  - `ARCHIVE_ZIP_MAX_BYTES = 120 * 1024 * 1024`（120 MB）
- [x] **`POST /api/composition-archive/batch/trash`**（移入回收站）与 **`POST /api/composition-archive/batch/restore`**（恢复）：
  - 必须调用 `check_origin(request)`。
  - 请求体 Pydantic 模型：`{"entry_keys": list[str]}`，去重保序，校验 `1 <= len(entry_keys) <= ARCHIVE_BATCH_MAX_ITEMS`（否则 `400`）。
  - 逐条解析 `_archive_location(request, ref, archive)` 并检查 `archive.get(owner, entry_id)` 与 `_can_manage_archive_record(...)`：
    - 不可管理的记录记入 `failed`（`{"entry_key": ref, "status": 403, "detail": "只能管理自己账号的合成记录"}`）；
    - 不存在或已过期的记录记入 `failed`（`{"entry_key": ref, "status": 404, "detail": "合成记录不存在或已过期"}`）；
    - 已处于目标状态的记录记入 `skipped`（`{"entry_key": ref, "item": ...}`）或直接幂等返回在 `succeeded` 中（建议幂等归入 `succeeded` 以便前端统一更新状态，或明确记录）。
    - 可管理且执行成功的记录调用 `archive.trash` / `archive.restore`，将更新后的完整 item（含 `archive_key` 和 `can_manage: True`）加入 `succeeded`。
  - 状态码规则：
    - 若 `len(succeeded) == 0` 且 `failed` 全部为 `403`，返回 HTTP `403`（`detail: "只能管理自己账号的合成记录"`）；
    - 若 `len(succeeded) == 0` 且 `failed` 全部为 `404`，返回 HTTP `404`（`detail: "选中的合成记录不存在或已过期"`）；
    - 其余情况返回 HTTP `200`，JSON 为 `{"succeeded": [...], "failed": [...], "skipped": [...]}`。
- [x] **`POST /api/composition-archive/export-zip`**（整批 / 多选无损原图流式打包 ZIP）：
  - 必须调用 `check_origin(request)`。
  - 请求体 Pydantic 模型：
    - `mode: Literal["selected", "batch"]`
    - `entry_keys: list[str] | None = None`（`mode == "selected"` 必填）
    - `folder: str | None = None`、`batch: str | None = None`、`template_name: str | None = None`、`q: str | None = None`（`mode == "batch"` 使用，严格复用 `NUMBERED_FOLDER` / 日期正则与 `batch` 12位 hex 校验）
    - `filename: str | None = None`（可选期望文件名，服务端做安全清洗，去除路径分隔符与控制字符，强制 `.zip` 后缀）
  - 筛选规则：
    - 仅允许打包未过期且 `section == "history"` 的记录（已移入回收站的记录不打包）。
    - 若匹配记录为 0 条，返回 `404`（`"没有可打包下载的合成记录"`）。
    - 若匹配记录超过 `ARCHIVE_ZIP_MAX_ITEMS`（200 张），返回 `400`（`"单次打包最多支持 200 张原图，请先按模板筛选或分批勾选下载"`）。
  - 打包实现（低内存 / 低 CPU）：
    - 在系统临时目录创建临时 `.zip` 文件，使用 `zipfile.ZipFile(..., mode="w", compression=zipfile.ZIP_STORED)`。
    - 逐张调用 `archive.read_image(owner, entry_id, download=True, mark_exported=False)`（**注意 `mark_exported=False`**，避免团队二次打包时触发上百次 OSS JSON 写入！），累计字节数超过 `ARCHIVE_ZIP_MAX_BYTES` 时立即关闭删除临时文件并返回 `400`（`"本次打包体积超过 120 MB 上限，请分批下载"`）。
    - 压缩包内文件名去重：若 `name` 重复，在扩展名前自动追加 `_2`, `_3`…；清洗任何 `/` 或 `\` 防止 Zip Slip。
    - 响应返回 `FileResponse(tmp_path, media_type="application/zip", headers={...}, background=BackgroundTask(cleanup_tmp_file))`，响应头包含 `Cache-Control: private, no-store`、`Vary: Cookie`、`Content-Disposition: attachment; filename="archive-export.zip"; filename*=UTF-8''{quote(safe_name, safe='')}`。

---

## 3. 前端分步实现清单

### 步骤 3.1：建立可复用液态玻璃设计系统 `web/src/styles/liquidGlass.css`
- [x] 新建 `web/src/styles/liquidGlass.css`，全部规则严格嵌套在 `.space-station-page` 作用域下，**绝不污染主工作台、模板工坊和登录页全局样式**：
  - 定义两套完整主题变量：
    - `.space-station-page.theme-light`（**晨光液态玻璃**，默认）：暖米白底 `#f4efe8`、4 个柔和流动环境光晕球（杏桃/天雾/暖金/鼠尾草绿）、`rgba(255,255,255,0.56~0.76)` 磨砂材质、135° 白色镜面折射描边（`::before` gradient mask）、暖陶橙主强调色 `#e05222`。
    - `.space-station-page.theme-dark`（**暗夜液态玻璃**）：深黑曜石底 `#090b0f`、4 个深邃柔和环境光晕球、`rgba(255,255,255,0.08~0.18)` 磨砂材质、135° 高光折光描边、暖橙 `#f46532`。
  - 实现核心视觉组件类：
    - 顶部悬浮 macOS Tahoe 液态玻璃胶囊导航（`.ss-floating-header` / `.ss-glass-capsule`）
    - 24px 大圆角 135° 镜面描边无框海报卡（`.ss-poster-card`）、悬停微抬与内图缩放、渐进显现的底部磨砂标题薄纱（`.ss-card-veil`）与左上角勾选圆珠（`.ss-check-orb`）
    - 第 8 格液态玻璃「`+N` · 查看本批全部海报」展开卡（`.ss-more-card`，底层透出第 8 张图的模糊缩影 + 磨砂遮罩 + 居中数字与箭头）
    - 底部悬浮液态玻璃多选操作舱（`.ss-selection-dock`，带 3 张微缩叠图预览与弹簧弹出动画）
    - 全屏暗房胶片条灯箱（`.ss-lightbox`，带主色环境光晕、悬浮玻璃操作栏、玻璃元数据胶囊与底部胶片缩略条）
  - 完整适配桌面端（1440px+）、平板与移动端（390px），并支持 `@media (prefers-reduced-motion: reduce)` 关闭光晕漂移动画。

### 步骤 3.2：升级查询缓存与批量操作层
- [x] 更新 `web/src/archiveQueries.ts`：
  - 扩展 `ArchiveFolder` 类型，新增可选字段：
    - `preview_items?: ArchiveEntry[]`
    - `templates?: Array<{ name: string; count: number }>`
  - 扩展 `Result` 类型，新增 `templates?: Array<{ name: string; count: number }>`。
  - 更新 `folderQueryKey(section)` 返回 `` `view=batch_folders&section=${section}&scope=team&previews=7` ``（保留 `scope=team` 且不含 `viewer=`，兼容现有 `archive-queries.test.mjs`）。
  - 在 `readArchiveQuery` 中对 `view=page` 保持原有游标追加与去重逻辑，并正确保留最新的 `templates` 字段。
- [x] 更新 `web/src/archiveDirectoryCache.ts`：
  - 将 `localStorage` 前缀升级为 `composition-archive:directory:public:v3:`，避免读取旧结构。
  - `currentDirectory()` 剪枝过期记录时，同步过滤 `folder.preview_items` 中 `Date.parse(item.expires_at) <= now` 的项，避免展示已过期缩略图。
  - 注意多账号同机切换安全：在 `web/src/App.tsx` 的 `applySession` 中，当登录账号 `username` 发生变化时调用 `clearArchiveQueries(true)`（清除本地目录缓存），确保上一账号的 `can_manage` 状态绝不会残留给下一个登录账号。
- [x] 保持 `web/src/compositionArchiveFolders.ts` 现有导出函数（`archiveBatchLabel`, `groupArchiveFolders`, `dayIdentity`, `groupArchiveEntriesByDay`, `historyTimeFormat`）向后兼容，另可新增辅助函数 `formatRelativeDayLabel(day: string)`（返回 `今天` / `昨天` / `M月D日`）。
- [x] 新建 `web/src/archive/archiveActions.ts`：
  - `archiveThumbUrl(ref: string)` → `/api/composition-archive/${ref}/image?thumb=1`
  - `archiveOriginalUrl(ref: string)` → `/api/composition-archive/${ref}/image`
  - `archiveDownloadUrl(ref: string)` → `/api/composition-archive/${ref}/image?download=true`
  - `batchTrashArchive(entryKeys: string[])` → `POST /api/composition-archive/batch/trash`
  - `batchRestoreArchive(entryKeys: string[])` → `POST /api/composition-archive/batch/restore`
  - `exportArchiveZip(payload)` → `POST /api/composition-archive/export-zip`（以 `apiFetch` 拿 `Blob`，从 `Content-Disposition` 解析 UTF-8 文件名并触发浏览器下载，下载后释放 ObjectURL；遇到 400/404/500 正确读取 JSON `detail` 抛出可读中文提示）。

### 步骤 3.3：实现模块化全屏液态玻璃空间站 `web/src/archive/`
- [x] 新建 `web/src/archive/PosterCard.tsx`：
  - 9:14 大圆角无框海报卡，`<img>` 使用 `archiveThumbUrl(ref)` + `loading="lazy"` + `decoding="async"`。
  - 悬停或选中时浮现左上角勾选圆珠（支持点击与 `Shift+Click` 区间连选）及底部磨砂操作薄纱：
    - `history` 视图：显示 `原图` 下载链接（`href={archiveDownloadUrl(ref)}`）+ 仅当 `can_manage !== false` 时显示删除图标按钮；他人只读图在右上角微胶囊轻标 `只读`。
    - `trash` 视图：仅当 `can_manage !== false` 时显示 `恢复` 按钮，否则轻标 `仅创建账号可恢复`。
  - 支持 `alwaysVeil`（常显标注 / 纯享看图）模式与 `compact`（6 列高密度紧凑模式）。
- [x] 新建 `web/src/archive/OverviewTimeline.tsx`（视图 1：7 天全景时间流）：
  - **顶部 7 天日期胶囊**：按实际有记录的日期聚合（`全部 7 天` + 最多 7 个日期胶囊，显示 `今天 3批 · 234张` 等统计），永不撑爆导航栏。
  - **「团队画廊」成员玻璃头像横条**：横向展示 `全部成员` + 当前账号置顶（`{username} · 我`）+ 其他成员；历史未归属记录自动统一收纳在末尾的 `历史未归属 · 只读` 胶囊中，默认不混入日常团队流（点击该胶囊即可查看）。
  - **「我的作品」与「回收站」默认自动按当前登录账号过滤**（兼容 `folder.username` 与文件夹名中的账号缩写），用户打开空间站 0 点击直达自己的最新批次。
  - **每批展示规则（扛住单批 100~300 张）**：
    - 批次标题栏：显示 `{今天/昨天/M月D日} · {第 N 批}`、`{count} 张`、入库时间、模板摘要、`查看全部 ({count})` 玻璃按钮、`整批 ZIP ({count})`（或回收站 `一键恢复`）按钮。
    - 网格区：若该批 `count <= 7`（或无更多记录），展示全部预览卡；若 `count > 7`，展示前 **7 张预览卡 + 第 8 格液态玻璃展开卡**（显示 `+{count - 7}` / `查看本批全部海报`，底层透出预览图模糊缩影，点击直接切入「单批专注画廊」）。
    - 当目录缓存尚未带回 `preview_items`（极少数降级情况）时，点击批次卡片依然可直接进入单批专注画廊拉取 `view=page`。
- [x] 新建 `web/src/archive/FocusBatchGallery.tsx`（视图 2：单批专注全屏画廊）：
  - 顶部批次头：显示文件夹代号、归属/只读标识、总张数、入库与到期信息、缩放滑块（`1=6列` / `2=4列` / `3=3列`）、`常显标注 / 纯享看图` 开关、`全选已加载`、`整批打包 ZIP`（或按当前模板筛选打包）。
  - **服务端游标分页**：查询 `view=page&section=...&scope=team&folder=...&batch=...&limit=48`（附加 `template_name` 和 `q` 参数，搜索做 250ms 防抖）。
  - 模板快捷筛选胶囊：直接消费接口返回的 `templates` 数组，点击后精准筛选整批所有记录（覆盖未滚动到的后续页）。
  - 底部 `加载下一页` 液态玻璃按钮（清晰显示 `已加载 M / N 张` 及剩余张数），并提示「整批 ZIP 由服务端直接打包全批原图，无需全部滚完」。
  - 完整支持 `Shift+Click` 区间连选。
- [x] 新建 `web/src/archive/SelectionDock.tsx`（悬浮底部液态玻璃操作舱）：
  - 选中 `>= 1` 张时平滑浮出，左侧显示最多 3 张微缩叠图 + `已选 N 张` + `取消选择`。
  - `history` 模式：`打包下载 ZIP`（所有人可用）+ `移入回收站`（若选中项包含任何 `can_manage === false` 的记录，自动禁用并提示 `含他人素材 · 不可删`）。
  - `trash` 模式：`批量恢复`（仅本人可恢复项）。
  - 执行中显示加载态并防重复点击，成功后刷新目录与页面缓存、清空选择并弹出液态玻璃 Toast 提示。
- [x] 新建 `web/src/archive/DarkroomLightbox.tsx`（全屏暗房胶片条灯箱）：
  - 点击任意海报打开，图片 `<img src={archiveOriginalUrl(ref)}>` **直取完整原图**（不带 `?thumb=1`）。
  - 顶部悬浮玻璃栏（序号 `i / total`、文件名、`下载无损原图`、`移入回收站 / 恢复`、`关闭 ×`）。
  - 中央大图 + 悬浮左右切换圆形玻璃按钮 + 右侧磨砂元数据胶囊（创作者、模板、分辨率/体积、入库时间、7 天剩余留存进度条）。
  - 底部胶片缩略条（使用 `?thumb=1`，围绕当前索引显示 15 张滑动窗口，避免 128 张全渲染卡顿）。
  - 键盘支持：`ArrowLeft` / `ArrowRight` 切图、`Escape` 关闭灯箱（阻止冒泡，不误关空间站）。
- [x] 新建 `web/src/archive/SpaceStationPage.tsx` 并更新 `web/src/CompositionArchive.tsx`：
  - `SpaceStationPage` 负责统筹顶部悬浮 Liquid Glass 导航栏（左侧上下文返回按钮：`← 海报合成` / `← 返回全部批次`；居中 `我的作品 | 团队画廊 | 回收站` + 搜索框；右侧 `晨光玻璃 / 暗夜玻璃` 主题切换、刷新同步、账号头像徽章）、视图切换（Overview ↔ FocusBatch）、多选状态、Toast 提示与 `DarkroomLightbox`。
  - 主题选择持久化至 `localStorage['space-station:theme']`（默认 `'light'` 晨光液态玻璃，支持随时切换 `'dark'` 暗夜液态玻璃）。
  - `web/src/CompositionArchive.tsx` 改为精简导出包装组件（对外保留原有 `account` / `onClose` Props），不再依赖旧弹窗样式；若 `web/src/ArchiveDirectory.tsx` 已无任何引用可安全移除（或先确认无测试引用后清理）。

### 步骤 3.4：接入 `web/src/App.tsx` 为独立全屏页面（与模板工坊平级）
- [x] 在 `web/src/App.tsx` 中将 `CompositionArchive` 改为 `lazy(() => import('./CompositionArchive'))` 按需加载。
- [x] 参照 `studioOpen` / `#template-studio` 模式升级 `archiveOpen`：
  - 初始化检查 `window.location.hash === '#space-station'`；监听 `hashchange` 同步状态。
  - 点击顶部「合成空间站」按钮时设置 `setArchiveOpen(true)` 且 `window.location.hash = 'space-station'`。
  - 关闭空间站时清除 `#space-station` hash（`window.history.replaceState`）。
  - 将 `<main className="app-shell" inert={!!studioOpen || archiveOpen}>` 保持挂载在底层，确保返回主工作台时已添加的商品图、模板队列和合成结果 **100% 不丢失**。
  - 调整 `App.tsx` 全局 `Escape` 监听：当 `archiveOpen` 为 `true` 时，由 `SpaceStationPage` 自行接管 `Escape`（优先关闭灯箱 → 再退回全部批次 → 再关闭空间站），避免按 Esc 误关整个页面。

---

## 4. 验收与自动化测试标准

### 后端测试（`python -m pytest` 必须 100% 通过）
- [x] 新增 `tests/test_space_station_phase3.py`，覆盖以下场景：
  1. **轻缩略图与原图保真**：`GET /api/composition-archive/{ref}/image?thumb=1` 返回 `<= 480px` 宽 JPEG、响应头含 `Cache-Control: private, max-age=3600` 与 `Vary: Cookie`、命中磁盘缓存不再重复读 OSS、不修改 `exported`；`?download=true&thumb=1` 强制返回无损原图字节；LRU 缓存超过容量上限后正确裁剪旧文件。
  2. **目录预览与模板统计**：`view=batch_folders&previews=7` 正确返回最多 7 条 `preview_items`（带准确的 per-user `can_manage`）、`templates` 分布计数，且 `section=trash` 也能正确解析 `username`。
  3. **单批服务端筛选与分页**：`view=page` 传 `template_name` 和 `q` 时跨全批准确过滤、返回未过滤模板计数 `templates`、游标分页连续翻页无重复无遗漏、非法 cursor 返回 400。
  4. **批量移入回收站与批量恢复**：本人记录批量成功并持久化；他人记录或历史未归属记录返回 403；混合批次只操作本人记录并在 `failed` 中标明 403；超 200 条返回 400；缺失 Origin 返回 403。
  5. **流式 ZIP 打包导出**：`mode="selected"` 与 `mode="batch"`（含 `template_name` 过滤）生成的 ZIP 可正常解压且每张字节与原图 100% 一致；重名文件自动去重；不包含已移入回收站的记录；超过 200 张返回 400；不改写 OSS 元数据 `exported`；响应头含合法 UTF-8 `Content-Disposition` 和 `Vary: Cookie`；临时文件下载后已清理。
- [x] 现有全部后端测试保持全绿，并运行 Python 3.9 AST 语法检查脚本确保所有修改/新增 `.py` 文件 100% 兼容 Python 3.9。

### 前端测试与构建（`npm.cmd test` + `npm.cmd run build` 必须 100% 通过）
- [x] 更新 `web/tests/composition-archive.test.mjs`：
  - 保留既有 `compositionArchiveStore` 与 `NamingTool` 全部断言。
  - 更新真实浏览器（Chrome）测试流程，验证新版全屏「合成空间站」在桌面（1440px）与移动端（390px）下的完整交互：
    - 默认直达「我的作品」并展示 7 天日期胶囊与批次预览；
    - 多于 7 张时显示第 8 格 `+N` 液态玻璃展开卡，点击进入「单批专注画廊」并支持模板胶囊筛选与分页加载；
    - 团队画廊下所有人可预览/下载/打包 ZIP，但他人只读记录隐藏删除/恢复按钮，多选混入他人图时底部悬浮操作舱自动禁用删除；
    - 回收站仅允许恢复本人记录；
    - 点击海报打开暗房胶片条灯箱，`ArrowRight`/`ArrowLeft`/`Escape` 快捷键正常；
    - 晨光玻璃 / 暗夜玻璃主题切换正常生效。
- [x] 补齐 `web/tests/archive-queries.test.mjs` 对 `preview_items` 过期裁剪与账号切换清空目录缓存的测试。
- [x] `npm.cmd run build` 成功构建，确认 `SpaceStationPage` / `CompositionArchive` 已按独立 chunk 拆包，不明显增大主 bundle 体积。

---

## 5. 执行完成后的勾选清单（供 Codex 汇报）
- [x] 新建分支 `feat/phase3-space-station-liquid-glass`
- [x] 完成后端缩略图缓存、目录/分页增强、批量操作与流式 ZIP 接口
- [x] 完成前端 `liquidGlass.css` 设计系统、`web/src/archive/` 模块群与 `App.tsx` 全屏接入
- [x] 新增并更新后端/前端测试，`python -m pytest`、`npm.cmd test`、`npm.cmd run build` 全部通过
- [x] 通过 Python 3.9 语法检查，无遗留临时文件或未跟踪垃圾文件

## 6. 本地验收记录

- 基于 `main` 的 `9167e76` 开发，分支为 `feat/phase3-space-station-liquid-glass`。未推送或部署。
- `python -m pytest` 通过 303 项。Starlette 测试客户端报告 1 条依赖弃用警告。
- `npm.cmd test` 通过 224 项，无跳过。Chrome 在 1440px 和 390px 下覆盖时间流、分页、筛选、多选、跨账号只读权限、ZIP 下载、暗房快捷键和主题持久化。
- `npm.cmd run build` 通过。空间站按需加载，独立 JS 为 23.67 kB，CSS 为 21.89 kB，主入口 JS 为 361.08 kB。
- 对新增及修改的 5 个 Python 文件使用 `ast.parse(feature_version=(3, 9))` 解析，检查延迟注解导入及运行时类型判断，全部通过。全量测试使用本机 Python 3.14.6。
- 使用隔离测试数据库、模拟 OSS 和浏览器测试数据验证原图字节、权限与临时文件清理，未连接生产环境。
