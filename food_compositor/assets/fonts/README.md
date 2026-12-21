# Template Studio Fonts Directory

This release bundles `NotoSansSC-VF.ttf` (Noto Sans SC / 思源黑体). Template Studio registers the font at weights 400 and 700 when it starts. The renderer and the frontend font endpoint use the same file.

The font is an unmodified copy from Noto CJK version 2.004. Copyright © 2014–2021 Adobe, with Reserved Font Name “Source”. [Upstream file](https://github.com/notofonts/noto-cjk/blob/165c01b46ea533872e002e0785ff17e44f6d97d8/Sans/Variable/TTF/Subset/NotoSansSC-VF.ttf) · [SIL Open Font License 1.1](OFL-NotoSansSC.txt)

SHA-256 `d68bafcb48a2707749396aa12bbbd833cb70401f3a9a689fd2902c7e0d295964`

## Additional fonts

Add optional `.ttf`, `.otf`, or `.woff2` fonts to a directory listed below. Examples include

- `NotoSerifSC-VF.ttf` or `NotoSerifSC-Regular.ttf` + `NotoSerifSC-Bold.ttf` (思源宋体)
- `AlibabaPuHuiTi-3-55-Regular.ttf` / `AlibabaPuHuiTi-3-85-Bold.ttf` (阿里巴巴普惠体)
- `SmileySans-Oblique.otf` (得意黑)

## Discovery Priority
1. `food_compositor/assets/fonts/` (built-in repo/deploy fonts)
2. `STUDIO_FONTS_DIR` environment variable (optional deployment font directory)
3. `runtime/studio-fonts/` (runtime custom fonts)
4. System installed browser-compatible `.ttf` / `.otf` fonts (Linux `/usr/share/fonts`, Windows `C:\Windows\Fonts`, macOS `/Library/Fonts`)

Note: `.ttc` font collections are skipped because browser `FontFace` / `@font-face` requires `.ttf`, `.otf`, or `.woff2`. Every registered font is probed by `font_supports_cjk()` and tagged with `supports_cjk: true/false` in `GET /api/studio/fonts`.
