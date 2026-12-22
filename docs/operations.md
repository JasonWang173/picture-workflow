# 发布与恢复

## 发布前

1. 使用 Python 3.11+ 和 Node 22 运行 `npm ci --prefix web`、`npm test --prefix web`、`npm run build --prefix web`、`python -m unittest discover -s tests -q`。
2. 记录 Git commit 和 `web/dist/index.html` 中的 JS 文件名，保留前一个版本的代码、首页和哈希静态资源。不要提交 OSS 凭证或 runtime 数据。
3. 在服务器确认 `picture-workflow.service` 没有运行中的批次，也没有 `runtime/batches/*/exports/*.json` 中处于 queued/preparing/packing/archiving 的导出任务；重启会把未完成批次标为失败。未完成导出在重启后可重试，无需重新合成。保留 `runtime`、OSS 配置和服务环境。
4. 当前部署使用单个 Uvicorn 主进程和有界计算进程池，不能直接增加 Uvicorn workers；缓存和限额目前是进程内的。
5. **模板工坊中文字体就绪**。随代码分发的 8 个中文字体文件提供 12 种样式。部署时保留 `food_compositor/assets/fonts/` 中的原始字体和许可文件。启动后检查 `GET /api/studio/fonts`，确认内置中文样式均返回 `supports_cjk: true`，并检查各字体的 `sample_url` 可返回 PNG 小样。参见[字体来源和许可证](../food_compositor/assets/fonts/README.md)。

## 发布检查

先上传新哈希静态资源，再更新后端、重启服务并检查本机入口，最后切换首页。不要在原地清空线上 assets。

```bash
sudo systemctl restart picture-workflow.service
python3 tools/verify_service.py http://127.0.0.1:8000 --expected-asset index-本次构建.js
python3 tools/verify_service.py https://cwb.ainiankj.com --expected-asset index-本次构建.js
sudo journalctl -u picture-workflow.service -n 100 --no-pager
```

检查脚本全程只读，检查失败退出码为 1。另用独立测试批次检查实际合成，避免用用户正在处理的素材作发布测试。发布失败时切回已保留的上一版本代码和首页后重启，保留 runtime 和 OSS 数据。回滚后再次运行同一检查脚本并指定上一版本 JS 文件名。

## 模板工坊批处理验收

- 发布时同步更新前端和服务端。先检查 `GET /api/studio/limits`，确认能返回图片格式、单图和整批限制、成品保留时长。保留已有的 `STUDIO_BATCH_ROOT` 和工作区 Cookie。
- 用 600×400 和 1280×720 两张测试图试做 400% 缩放。无论选中哪一张，都应提示大图超限。修正尺寸或明确勾选跳过后才能开始。再测试透明补边与原格式，确认导出 PNG 的边角透明。
- 完成后刷新页面，从“最近任务”重新下载。浏览器只保存最近 8 个任务编号，服务端核对工作区和账号。已完成任务默认保留 24 小时，可通过 `STUDIO_BATCH_RETENTION_HOURS` 调整。未结束上传的批次空闲 2 小时后会被清理，未上传的本地文件需重新选择。
- 给文字加描边与投影，在“我的文字样式”保存后换一层套用。样式只保存在当前浏览器，不应替换文案和位置。在“图层”中上下移动水印，检查覆盖关系与导出一致。锁定后不能拖动或删除，按住 Alt 拖动未锁定的图层可临时关闭吸附。
- 在“仅当前图”下微调图层，点“复制设置”选定部分图片和项目。未选部分应保持原状，可一次撤销。选择未微调的项目会让目标图的对应项目恢复批量设置。
- 勾选“导出前先检查成品”，处理完应停在成品网格。点开对比原图、查看 100% 成品，检查体积超限筛选。未勾选过图片时，默认导出当前筛选范围的成功项，手动清空勾选后禁止导出。选择部分成品，核对三种方式均按选中范围执行。刷新后无法对比未关联的本地原图，旧任务没有缩略图时仍可查看完整成品。
- “原设置重试”沿用该图片上一次的设置。“按当前设置重做”需要该批次的原图仍在当前编辑队列。检查重做后其他成功图片未改变。
- 在桌面版 Chrome 或 Edge 通过 HTTPS 或 localhost 验收三种导出。默认 ZIP 应能解压。导出到文件夹时直接写入所选目录，同名自动编号。没有本地写权限时仍可下载 ZIP。
- 用临时副本验收覆盖原图。导入含两个子目录、同名透明 PNG 和 JPG 的文件夹，添加文字，选择覆盖原图。取消最终确认后原图应不变。再次确认后核对路径、文件名、实际格式及文件内容，覆盖后的图片从队列移出。多选散图时授权包含原图的目录；原图变化、选错目录、格式不符或重复导入时应拒绝覆盖。逐张提交，写入中断时已完成的文件不会自动回退。刷新后的最近任务无法访问原文件。

## 监控接入

在现有监控平台对公网 `/api/health` 和 `/api/ready` 配置定时检测，连续失败后告警。另在阿里云控制台配置实例到期/欠费、磁盘余量、内存、CPU 和证书到期通知。应用就绪检查不访问 OSS，OSS 故障通过模板/空间站接口和服务日志识别。

SSH 与网站同时不通时，通过阿里云控制台检查 ECS 状态、公网 IP 和安全组；进程内重启不能恢复云实例停机或云网络拦截。本文没有自动创建云告警或修改云控制台设置。
