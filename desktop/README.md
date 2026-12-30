# FrameFood 海报工坊 · Windows x64

客户端启动时访问 `https://cwb.ainiankj.com`。网站更新后刷新窗口即可使用新功能。文件桥、离线页和 Electron 运行环境随桌面安装包更新。

## 使用

- 在普通浏览器登录工作台，点击顶栏「下载桌面端」。安装包文件名为 `FrameFood-Setup-1.0.1.exe`。可选择当前用户可写的安装位置，例如 D 盘。浏览器缓存、窗口尺寸和上次保存目录仍由 Electron 保存在用户数据目录中。
- 1.0.0 没有内置更新器，需手动安装一次 1.0.1。此后客户端启动 8 秒后自动检查，也可以按 Alt 打开「工坊 → 检查桌面端更新」。选择下载后，可立即重启安装或等到退出时安装。写入文件时暂不能立即重启。
- 免安装版需要保留整个 `dist/win-unpacked/`。双击其中的 `FrameFood 海报工坊.exe` 即可启动。重复启动会激活当前窗口。
- 在受信任的电脑上选择登录页的 30 天快捷登录选项。重启后按网站原有规则选择账号。桌面端不保存账号密码。
- 按 Alt 展开菜单。F5 或 Ctrl+R 刷新，Ctrl+Shift+R 忽略缓存刷新，Ctrl+=、Ctrl+- 和 Ctrl+0 调整缩放。
- 模板工坊和照片转换器都可以直接覆盖已导入的原图。转换器的「保存到原图目录」保留原图，重名时自动编号。命名器支持跨文件夹原地改名，在当前清单中可以撤销。

## 文件保护与恢复

窗口只向受信任的主页面提供文件桥。原生选择器和真实拖放建立临时授权。重新启动客户端或从历史任务恢复后，需要重新关联本机素材才可写回。选择本机文件仅允许改动对应原件或在其旁边新建媒体文件。另选导出目录后可以创建子目录。路径不可越界，也不能指向符号链接、系统目录或网络共享。

每个文件独立校验与提交。覆盖前检查文件身份、大小及修改时间，再验证写入同目录的临时文件长度和 SHA-256。批次中已完成的文件会保留。发生冲突时请核对界面显示的路径，确认后再重试失败项。

改名或改格式覆盖时，旧图以原文件名进入 Windows 回收站。同名替换时，旧图在回收站中显示为 `.原文件名.随机编号.pw-old`。要取回旧图，先还原到原目录，再改成一个可用的图片名。若回收站不可用，请按告警中的路径查找旧图。处理过程中若突然断电，请先检查同目录的 `.pw-old`、`.pw-case` 和 `.pw-tmp`，核对后再清理。

## 本地开发与验证

在仓库根目录使用 Node.js 24 和 npm。首次构建需要下载 Electron 及 NSIS 工具。图标脚本从 SVG 渲染透明 PNG，再从 PNG 生成七档 ICO。

```powershell
npm ci --prefix web
npm test --prefix web
npm run build --prefix web
npm ci --prefix desktop
npm test --prefix desktop
npm run build:icon --prefix desktop
npm run build:win --prefix desktop
```

按仓库说明启动后端并让它提供本分支的前端产物。退出已有实例，再执行以下命令联调。

```powershell
npm start --prefix desktop -- --url=http://127.0.0.1:8000
```

也可用环境变量 `DESKTOP_START_URL` 指定地址。只有显式指定端口的 `http://127.0.0.1` 或 `http://localhost` 可用于本机联调。使用本地地址时仅该来源能够使用文件桥。请只连接自己信任的本机服务。

发布前可在两个临时子文件夹中分别放入一张同名 PNG 和一个内容不同的视频。在客户端中验证模板工坊同名覆盖、命名器原位改名及撤销、转换器另存和变格式覆盖。检查旧图进入回收站，在普通浏览器中确认原有下载与文件夹授权流程仍可使用。未配置签名证书时，生成的程序和安装包均未签名。

## 发布桌面版本

先按[发布与恢复](../docs/operations.md)部署支持下载接口的后端与网页。每次发布桌面版本时递增 `desktop/package.json` 的版本号并同步锁文件，再从仓库根目录执行以下命令。

```powershell
npm run build:win --prefix desktop
python tools/publish_desktop_release.py --dist desktop/dist --dry-run
python tools/publish_desktop_release.py --dist desktop/dist
```

发布脚本读取 `OSS_BUCKET`、`OSS_ENDPOINT`、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET`。可传入 `--env-file` 指定含上述变量的私有配置文件。发布机与服务端使用相同的 `OSS_DESKTOP_RELEASE_PREFIX`，默认值为 `desktop-releases/win-x64/`。外网发布时使用公网 HTTPS endpoint。ECS 可使用阿里云内网 endpoint，服务端会将下载链接转换为对应区域的公网地址。

脚本校验大小和 SHA-512，依次上传 EXE、同名 .blockmap，最后更新 latest.yml。每次上传均显式设置对象权限为 private，不改动存储桶权限。请保留历史版本的差量文件，避免并发发布到同一前缀。清单缓存 60 秒，未找到版本时缓存 15 秒。

发布后核对[公开清单](https://cwb.ainiankj.com/api/desktop/updates/latest.yml)并实测登录后的下载按钮。未经签名直接访问这三个 OSS 对象应返回 403。任何人均可通过公开更新接口取得安装包的临时签名链接。

安装版会优先复用已有安装包缓存，以单段 Range 请求获取变更块。缓存缺失或差量失败时会回退到整包下载。两种路径都验证 SHA-512。当前版本没有 Windows 代码签名，SHA-512 用于检查文件与清单是否一致，发布端必须保护好存储桶写权限和 HTTPS 站点。

开发模式默认不检查更新。测试打包版时可将 `DESKTOP_UPDATE_URL` 指向本机回环 HTTP 服务，例如 `http://127.0.0.1:8310/updates`。仅使用可信测试服务和隔离的缓存目录。
