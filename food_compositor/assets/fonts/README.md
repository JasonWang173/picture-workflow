# Template Studio Fonts Directory

Template Studio bundles eight Chinese typefaces with twelve choices. Canvas and Pillow use the same original files. The five weights of `NotoSansSC-VF.ttf` (Noto Sans SC / 思源黑体) share a single file URL. Weights 300, 400, 500, 700 and 900 use the suffixes light, regular, medium, bold and black. Existing recipe IDs and the default weight remain unchanged.

The font is an unmodified copy from Noto CJK version 2.004. Copyright © 2014–2021 Adobe, with Reserved Font Name “Source”. [Upstream file](https://github.com/notofonts/noto-cjk/blob/165c01b46ea533872e002e0785ff17e44f6d97d8/Sans/Variable/TTF/Subset/NotoSansSC-VF.ttf) · [SIL Open Font License 1.1](OFL-NotoSansSC.txt)

SHA-256 `d68bafcb48a2707749396aa12bbbd833cb70401f3a9a689fd2902c7e0d295964`

## Display and handwriting fonts

All seven files below are unmodified. Each ships with its own copyright notice and SIL Open Font License 1.1. The gallery uses small cached PNG specimens. A browser only requests a full font when the corresponding text layer is enabled. No font CDN or operating system installation is needed for these faces.

| Name | Source | License |
| --- | --- | --- |
| 得意黑 | [SmileySans-Oblique.ttf, v2.0.1](https://github.com/atelier-anchor/smiley-sans/releases/tag/v2.0.1) | [OFL](OFL-SmileySans.txt) |
| 站酷快乐体 | [ZCOOLKuaiLe-Regular.ttf](https://github.com/google/fonts/blob/ba5b6e57f9ba58c967fbe54dafb5eaa12fcc77c9/ofl/zcoolkuaile/ZCOOLKuaiLe-Regular.ttf) | [OFL](OFL-ZCOOLKuaiLe.txt) |
| 站酷小薇体 | [ZCOOLXiaoWei-Regular.ttf](https://github.com/google/fonts/blob/ba5b6e57f9ba58c967fbe54dafb5eaa12fcc77c9/ofl/zcoolxiaowei/ZCOOLXiaoWei-Regular.ttf) | [OFL](OFL-ZCOOLXiaoWei.txt) |
| 站酷庆科黄油体 | [ZCOOLQingKeHuangYou-Regular.ttf](https://github.com/google/fonts/blob/ba5b6e57f9ba58c967fbe54dafb5eaa12fcc77c9/ofl/zcoolqingkehuangyou/ZCOOLQingKeHuangYou-Regular.ttf) | [OFL](OFL-ZCOOLQingKeHuangYou.txt) |
| 马善政楷书 | [MaShanZheng-Regular.ttf](https://github.com/google/fonts/blob/ba5b6e57f9ba58c967fbe54dafb5eaa12fcc77c9/ofl/mashanzheng/MaShanZheng-Regular.ttf) | [OFL](OFL-MaShanZheng.txt) |
| 龙藏体 | [LongCang-Regular.ttf](https://github.com/google/fonts/blob/ba5b6e57f9ba58c967fbe54dafb5eaa12fcc77c9/ofl/longcang/LongCang-Regular.ttf) | [OFL](OFL-LongCang.txt) |
| 流江毛笔草体 | [LiuJianMaoCao-Regular.ttf](https://github.com/google/fonts/blob/ba5b6e57f9ba58c967fbe54dafb5eaa12fcc77c9/ofl/liujianmaocao/LiuJianMaoCao-Regular.ttf) | [OFL](OFL-LiuJianMaoCao.txt) |

Display faces cover fewer symbols and rare characters than Noto Sans SC. The renderer reports missing characters for these faces. Use 成品预览 to check a title before a batch export.

## Additional fonts

Add optional `.ttf`, `.otf`, or `.woff2` fonts to a directory listed below. Examples include

- `NotoSerifSC-VF.ttf` or `NotoSerifSC-Regular.ttf` + `NotoSerifSC-Bold.ttf` (思源宋体)
- `AlibabaPuHuiTi-3-55-Regular.ttf` / `AlibabaPuHuiTi-3-85-Bold.ttf` (阿里巴巴普惠体)

## Discovery Priority
1. `food_compositor/assets/fonts/` (built-in repo/deploy fonts)
2. `STUDIO_FONTS_DIR` environment variable (optional deployment font directory)
3. `runtime/studio-fonts/` (runtime custom fonts)
4. System installed browser-compatible `.ttf` / `.otf` fonts (Linux `/usr/share/fonts`, Windows `C:\Windows\Fonts`, macOS `/Library/Fonts`)

Note: `.ttc` font collections are skipped because browser `FontFace` / `@font-face` requires `.ttf`, `.otf`, or `.woff2`. Every registered font is probed by `font_supports_cjk()` and tagged with `supports_cjk: true/false` in `GET /api/studio/fonts`.
