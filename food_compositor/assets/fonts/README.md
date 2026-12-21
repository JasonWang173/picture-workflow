# Template Studio Fonts Directory

Place commercial-free `.ttf`, `.otf`, or `.woff2` Chinese/Latin font files in this directory so the backend (`studio_engine.py`) and frontend (`GET /api/studio/fonts/{font_id}/file`) load the **exact same font binary**.

> **Why no 17MB+ CJK binary is committed to Git:** Complete Simplified Chinese OFL fonts (`NotoSansSC-VF.ttf` ≈ 17.7 MB, `NotoSerifSC-VF.ttf` ≈ 25.1 MB) would bloat Git history. Instead, `studio_store.py` probes every discovered font with `font_supports_cjk()` (`中`/`满`/`减`/`鲜` glyph verification) and `studio_engine.py` refuses to silently render tofu boxes (`□□□`) when no CJK-verified font is present.

## Production Linux One-Line Setup (Ubuntu / Debian / Alibaba Cloud Linux)
Option A — Drop OFL Noto Sans SC variable font directly into this directory (works on any Linux distro, zero package-manager quirks):
```bash
curl -fL "https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/Variable/TTF/Subset/NotoSansSC-VF.ttf" \
  -o food_compositor/assets/fonts/NotoSansSC-VF.ttf
```

Option B — Install system CJK `.ttf`/`.otf` package (ensure `.ttf`/`.otf` is present, not `.ttc`-only):
```bash
# Ubuntu / Debian (WenQuanYi ZenHei / MicroHei .ttf or Noto CJK .otf)
sudo apt-get update && sudo apt-get install -y fonts-wqy-zenhei fonts-noto-cjk
```

Recommended free commercial CJK fonts (SIL OFL 1.1 / Apache 2.0):
- `NotoSansSC-VF.ttf` or `NotoSansSC-Regular.ttf` + `NotoSansSC-Bold.ttf` (思源黑体)
- `NotoSerifSC-VF.ttf` or `NotoSerifSC-Regular.ttf` + `NotoSerifSC-Bold.ttf` (思源宋体)
- `AlibabaPuHuiTi-3-55-Regular.ttf` / `AlibabaPuHuiTi-3-85-Bold.ttf` (阿里巴巴普惠体)
- `SmileySans-Oblique.otf` (得意黑)

## Discovery Priority
1. `food_compositor/assets/fonts/` (built-in repo/deploy fonts)
2. `STUDIO_FONTS_DIR` environment variable (optional deployment font directory)
3. `runtime/studio-fonts/` (runtime custom fonts)
4. System installed browser-compatible `.ttf` / `.otf` fonts (Linux `/usr/share/fonts`, Windows `C:\Windows\Fonts`, macOS `/Library/Fonts`)

Note: `.ttc` font collections are skipped because browser `FontFace` / `@font-face` requires `.ttf`, `.otf`, or `.woff2`. Every registered font is probed by `font_supports_cjk()` and tagged with `supports_cjk: true/false` in `GET /api/studio/fonts`.
