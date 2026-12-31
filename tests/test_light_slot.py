import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageOps

from food_compositor import core


class LightSlotTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(core._prepare_template.cache_clear)
        self.root = Path(tmp.name)
        self.template = self.root / "template.png"
        self.product = self.root / "black.png"
        Image.new("RGB", (144, 192), "black").save(self.product)

    def compose(self, name="out.png", *, product=None, mode="cutout", **kwargs):
        source = None if mode == "template_replace" else product or self.product
        path = core.compose(source, self.template, self.root / name, mode=mode, **kwargs)
        with Image.open(path) as result:
            return result.convert("RGB")

    @staticmethod
    def rounded_panel(fill):
        size = (640, 360)
        large = Image.new("L", (2560, 1440))
        ImageDraw.Draw(large).rounded_rectangle((913, 154, 2414, 1313), radius=121, fill=255)
        opening = large.resize(size, Image.Resampling.BOX)
        backing = Image.new("RGB", size, (224, 84, 41))
        shadow = opening.filter(ImageFilter.GaussianBlur(9)).point(lambda x: x // 4)
        backing.paste((20, 8, 5), (4, 5, 644, 365), shadow)
        template = backing.copy()
        template.paste(fill, (0, 0, *size), opening)
        backing.paste("black", (0, 0, *size), opening)
        return template, backing, opening

    def test_native_mix_is_removed_once_and_external_shadow_is_untouched(self):
        for fill in ("white", (229, 234, 241)):
            with self.subTest(fill=fill):
                template, expected, opening = self.rounded_panel(fill)
                template.save(self.template)
                actual = np.asarray(self.compose(), dtype=np.int16)
                error = abs(actual - np.asarray(expected))
                outside = np.asarray(opening) == 0
                self.assertEqual(int(error[outside].max()), 0)
                self.assertEqual(int(actual[np.asarray(opening) == 255].max()), 0)
                self.assertLessEqual(int(error.max()), 25)

    @staticmethod
    def jpeg_panel(radius, rule=0):
        size = (640, 420)

        def mask(pad):
            high = Image.new("L", (2560, 1680))
            ImageDraw.Draw(high).rounded_rectangle(
                ((210 - pad) * 4, (45 - pad) * 4, (577 + pad) * 4 - 1, (385 + pad) * 4 - 1),
                radius=(radius + pad) * 4, fill=255)
            return high.resize(size, Image.Resampling.BOX)

        # Multiple backing colours give different chroma bleed on each side.
        page = Image.new("RGB", size, (218, 67, 28))
        draw = ImageDraw.Draw(page)
        draw.polygon(((0, 0), (400, 0), (0, 450)), fill=(247, 121, 42))
        draw.polygon(((390, 0), (650, 0), (650, 300)), fill=(186, 8, 25))
        draw.polygon(((390, 420), (650, 420), (650, 150)), fill=(214, 1, 12))
        shadow = mask(rule + 8 if rule else 0).filter(ImageFilter.GaussianBlur(7)).point(lambda x: x // 4)
        page.paste((12, 6, 4), (3, 4, 643, 424), shadow)
        if rule:
            page.paste("white", (0, 0, *size), mask(rule + 8))
            page.paste((35, 35, 35), (0, 0, *size), mask(rule))
        opening = mask(0)
        page.paste((254, 254, 254), (0, 0, *size), opening)
        if rule:
            badge = (180, 170, 252, 224)
            draw.ellipse(badge, fill=(22, 142, 211))
            draw.rectangle((200, 181, 232, 200), fill="white")
            ImageDraw.Draw(opening).ellipse(badge, fill=0)
        return page, np.asarray(opening)

    def test_jpeg_ringing_leaves_no_bright_components_or_interior_grey_holes(self):
        for radius in (10, 26):
            page, opening = self.jpeg_panel(radius)
            for quality, sampling in ((85, 0), (85, 2), (88, 1), (90, 2), (92, 0), (92, 2)):
                with self.subTest(radius=radius, quality=quality, subsampling=sampling):
                    # Upload names need not reflect the actual decoder.
                    page.save(self.template, format="JPEG", quality=quality, subsampling=sampling)
                    with Image.open(self.template) as decoded:
                        original = np.asarray(decoded.convert("RGB"))
                    actual = np.asarray(self.compose())
                    self.assertTrue(np.array_equal(actual[opening == 0], original[opening == 0]))
                    # Count every pixel, including isolated holes missed by a percentile.
                    self.assertLess(int(actual[opening > 0].min(axis=1).max()), 200)
                    self.assertLess(int(actual[opening == 255].min(axis=1).max()), 64)

    def test_jpeg_ring_does_not_cross_a_divider_or_white_lettered_badge(self):
        for rule in (1, 2):
            page, opening = self.jpeg_panel(26, rule)
            for quality, sampling in ((85, 2), (88, 1), (92, 0)):
                with self.subTest(rule=rule, quality=quality, subsampling=sampling):
                    page.save(self.template, format="JPEG", quality=quality, subsampling=sampling)
                    with Image.open(self.template) as decoded:
                        original = np.asarray(decoded.convert("RGB"))
                    actual = np.asarray(self.compose())
                    self.assertTrue(np.array_equal(actual[opening == 0], original[opening == 0]))
                    self.assertEqual(int(actual[90:340, 270:540].max()), 0)

    def test_three_pixel_mix_and_isolated_highlight_in_the_shadow(self):
        _, _, mask = self.rounded_panel("white")
        mask = mask.filter(ImageFilter.GaussianBlur(.7))
        page = Image.new("RGB", mask.size, (195, 74, 28))
        expected = page.copy()
        page.paste((234, 238, 242), (0, 0, *mask.size), mask)
        expected.paste("black", (0, 0, *mask.size), mask)
        page.save(self.template)
        error = abs(np.asarray(self.compose(), dtype=np.int16) - np.asarray(expected))
        self.assertLessEqual(int(error.max()), 25)
        self.assertEqual(int(error[np.asarray(mask) == 0].max()), 0)

        page = Image.new("RGB", mask.size, (195, 74, 28))
        draw = ImageDraw.Draw(page)
        draw.rectangle((228, 38, 603, 328), fill="white")
        draw.line((227, 139, 227, 145), fill=(225, 165, 142))
        page.save(self.template)
        self.assertEqual(self.compose().getpixel((227, 142)), (225, 165, 142))

    def test_dark_dish_cache_bleed_and_single_contain_resample(self):
        template, _, _ = self.rounded_panel("white")
        template.save(self.template)
        food = Image.new("RGB", (160, 100), (22, 13, 8))
        ImageDraw.Draw(food).ellipse((47, 16, 118, 87), fill=(212, 108, 28))
        dish = self.root / "dish.png"
        food.save(dish)
        size = (480, 320)
        native = self.compose(product=dish, mode="auto")
        expected = core.fit_contain(native.convert("RGBA"), size).convert("RGB")
        core._prepare_template.cache_clear()
        with patch.object(core, "prepare_light_slot", wraps=core.prepare_light_slot) as calibrate, \
                patch.object(core, "fit_contain", wraps=core.fit_contain) as full_page:
            black = self.compose(mode="auto", size=size)
            actual = self.compose(product=dish, mode="auto", size=size)
            self.assertEqual(self.compose(mode="auto", size=size).tobytes(), black.tobytes())
            self.assertEqual(calibrate.call_count, 1)
            self.assertEqual(full_page.call_count, 1)
        self.assertEqual(actual.tobytes(), expected.tobytes())
        self.assertNotEqual(actual.tobytes(), black.tobytes())
        self.assertEqual(actual.getpixel((312, 160)), (212, 108, 28))
        self.assertLess(max(actual.getpixel((172, 160))), 50)
        slot = core._prepare_template(core._template_identity(self.template), size, "auto", True, .78, None)[3]
        self.assertIsInstance(slot, core.LightSlot)
        self.assertEqual(tuple(abs(a - b) for a, b in zip(slot.box, slot.alpha.getbbox())), (2,) * 4)

    def test_patch_matches_whole_page_at_every_pixel_including_filter_halo(self):
        rng = np.random.default_rng(280)
        page = Image.fromarray(rng.integers(0, 256, (360, 640, 3), dtype=np.uint8))
        product = Image.fromarray(rng.integers(0, 256, (107, 153, 3), dtype=np.uint8))
        mask = Image.new("L", page.size)
        mask.paste(Image.fromarray(rng.integers(0, 256, (228, 280), dtype=np.uint8)), (340, 51))
        slot = core.LightSlot((338, 49, 622, 281), mask)
        reference = page.convert("RGBA")
        plate = ImageOps.fit(product, (284, 232), method=Image.Resampling.LANCZOS)
        reference.paste(plate, (338, 49), mask.crop(slot.box))
        # Downscale, upscale, portrait letterboxing, no resample and coprime
        # dimensions. The latter must not silently round the sampling phase.
        for size, tiled in (((400, 256), True), ((960, 540), True), ((320, 500), True),
                            (page.size, False), ((639, 360), False)):
            with self.subTest(size=size):
                tile = core.light_patch(page, slot, size)
                self.assertEqual(tile is not None, tiled)
                backdrop = core.fit_contain(page, size).convert("RGB") if tile else page
                actual = core._place_light_slot(backdrop, product, slot._replace(patch=tile), size)
                expected = core.fit_contain(reference, size).convert("RGB")
                self.assertEqual(actual.tobytes(), expected.tobytes())

    def test_thin_antialiased_rule_keeps_outer_stroke_and_cleans_mixed_corners(self):
        size = (640, 420)

        def mask(pad):
            high = Image.new("L", (3840, 2520))
            ImageDraw.Draw(high).rounded_rectangle(
                ((210 - pad) * 6, (45 - pad) * 6, (577 + pad) * 6 - 1, (385 + pad) * 6 - 1),
                radius=(26 + pad) * 6, fill=255)
            return high.resize(size, Image.Resampling.BOX)

        frame = Image.new("RGB", size, (184, 50, 34))
        frame.paste("white", (0, 0, *size), mask(9))
        frame.paste((35, 35, 35), (0, 0, *size), mask(1))
        opening = mask(0)
        template = frame.copy()
        template.paste("white", (0, 0, *size), opening)
        template.save(self.template)
        frame.paste("black", (0, 0, *size), opening)
        delta = abs(np.asarray(self.compose(), dtype=np.int16) - np.asarray(frame)).max(axis=2)
        self.assertEqual(int(delta[np.asarray(opening) == 0].max()), 0)
        # Ambiguous points stay untouched. The uncorrected rule left 60.
        self.assertLessEqual(int(np.count_nonzero(delta > 50)), 32)

    def test_independent_white_stroke_separator_and_overlapping_badge(self):
        for fill, divider in (("white", 2), ((225, 225, 225), 0)):
            with self.subTest(fill=fill):
                def draw_panel(color):
                    page = Image.new("RGB", (640, 420), (199, 38, 27))
                    draw = ImageDraw.Draw(page)
                    draw.rectangle((200, 35, 586, 394), fill="white")
                    if divider:
                        draw.rectangle((208, 43, 578, 386), fill=(43, 21, 9))
                    draw.rectangle((210, 45, 576, 384), fill=color)
                    draw.ellipse((180, 170, 252, 224), fill=(22, 142, 211))
                    draw.rectangle((208, 185, 234, 197), fill="white")
                    return page

                draw_panel(fill).save(self.template)
                self.assertEqual(self.compose().tobytes(), draw_panel("black").tobytes())

    def test_weak_evidence_retains_legacy_placement(self):
        template, _, _ = self.rounded_panel("white")
        ImageDraw.Draw(template).rectangle((315, 120, 491, 225), fill=(210, 200, 186))
        template.save(self.template)
        with patch.object(core, "prepare_light_slot", return_value=None) as legacy:
            expected = self.compose()
            legacy.assert_called_once()
        core._prepare_template.cache_clear()
        self.assertEqual(self.compose().tobytes(), expected.tobytes())
        # A weak colour change or one unsupported side is not a reliable edge.
        for bg, end in (((251, 251, 251), 539), ((210, 89, 19), 639)):
            page = Image.new("RGBA", (640, 360), bg)
            ImageDraw.Draw(page).rectangle((120, 60, end, 299), fill="white")
            slot = core._manual_slot(page, (120 / 640, 60 / 360, 420 / 640, 240 / 360))
            self.assertIsNone(core.prepare_light_slot(page, slot))

    def test_other_paths_do_not_calibrate_white_edges(self):
        with patch.object(core, "prepare_light_slot", side_effect=AssertionError("unexpected calibration")):
            for color in ((0, 255, 0, 255), (0, 0, 0, 255), (255, 255, 255, 0)):
                template = Image.new("RGBA", (320, 240), (218, 107, 31, 255))
                ImageDraw.Draw(template).rectangle((54, 33, 272, 207), fill=color)
                template.save(self.template)
                self.assertEqual(self.compose().getpixel((151, 137)), (0, 0, 0))
            self.rounded_panel("white")[0].save(self.template)
            self.compose(mode="template_replace")
            self.compose(mode="overlay")
            self.compose(manual_slot=(.3, .2, .4, .4))
            subject = Image.new("RGBA", (80, 80), (11, 25, 39, 255))
            with patch.object(core, "_template_replace_slot", return_value=None), \
                    patch.object(core, "_rembg_cutout", return_value=None) as rembg, \
                    patch.object(core, "_grabcut_cutout", return_value=subject) as grabcut:
                self.compose()
                rembg.assert_called_once()
                grabcut.assert_called_once()
