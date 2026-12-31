import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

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
        with patch.object(core, "prepare_light_slot", wraps=core.prepare_light_slot) as calibrate:
            black = self.compose(mode="auto", size=size)
            actual = self.compose(product=dish, mode="auto", size=size)
            self.assertEqual(self.compose(mode="auto", size=size).tobytes(), black.tobytes())
            self.assertEqual(calibrate.call_count, 1)
        self.assertEqual(actual.tobytes(), expected.tobytes())
        self.assertNotEqual(actual.tobytes(), black.tobytes())
        self.assertEqual(actual.getpixel((312, 160)), (212, 108, 28))
        self.assertLess(max(actual.getpixel((172, 160))), 50)
        slot = core._prepare_template(core._template_identity(self.template), size, "auto", True, .78, None)[3]
        self.assertIsInstance(slot, core.LightSlot)
        self.assertEqual(tuple(abs(a - b) for a, b in zip(slot.box, slot.alpha.getbbox())), (2,) * 4)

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
