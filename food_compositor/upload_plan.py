"""Immutable input order and byte budget for incremental composition uploads."""
from __future__ import annotations

import math
from pathlib import Path

from fastapi import HTTPException


def build_upload_plan(data, *, max_products, max_templates, max_outputs, max_file_bytes,
                      max_batch_bytes, validate_size, parse_slot, product_name):
    if not isinstance(data, dict):
        raise HTTPException(400, '上传计划格式不正确')
    mode = data.get('mode', 'auto')
    if mode not in ('auto', 'cutout', 'overlay', 'template_replace'):
        raise HTTPException(400, '合成方式不正确')
    products, templates = data.get('products', []), data.get('templates', [])
    if not isinstance(products, list) or not isinstance(templates, list) or not templates:
        raise HTTPException(400, '请上传有效的模板图片')
    if (mode != 'template_replace' and not products) or (mode == 'template_replace' and products):
        raise HTTPException(400, '商品图片与当前合成方式不匹配')
    if len(products) > max_products or len(templates) > max_templates or max(1, len(products)) * len(templates) > max_outputs:
        raise HTTPException(413, '本批商品、模板或输出数量超过限制，请分批处理')
    size = data.get('size', '1080x1920')
    if not isinstance(size, str):
        raise HTTPException(400, '画面尺寸不正确')
    size = validate_size(size)
    slot = data.get('slot')
    if slot is not None and not isinstance(slot, str):
        raise HTTPException(400, '框选区域格式不正确')
    slot = parse_slot(slot)
    if slot is not None and (mode not in ('cutout', 'template_replace') or len(templates) != 1):
        raise HTTPException(400, '手动框选仅支持单张模板的模板替换或主体抠图合成')
    try:
        outline = float(data.get('outline', .78))
        quality = int(data.get('quality', 100))
        if not math.isfinite(outline):
            raise ValueError()
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(400, '合成参数不正确') from None
    preserve = data.get('preserve_logo_pill', True)
    if not isinstance(preserve, bool):
        raise HTTPException(400, '合成参数不正确')
    manifest = {'progressive': True, 'items': [], 'templates': [],
                'settings': {'mode': mode, 'size': size, 'outline_strength': max(0., min(1., outline)),
                             'preserve_logo_pill': preserve, 'quality': max(1, min(100, quality))}}
    total_bytes = 0
    for kind, files in (('items', products), ('templates', templates)):
        for index, item in enumerate(files, 1):
            if not isinstance(item, dict) or not isinstance(item.get('name'), str) or len(item['name']) > 1024:
                raise HTTPException(400, '图片名称不正确')
            suffix = Path(item['name']).suffix.lower()
            if suffix not in ('.jpg', '.jpeg', '.png', '.webp'):
                raise HTTPException(400, '图片格式不正确，请使用 JPG、PNG 或 WebP')
            count = item.get('bytes')
            if type(count) is not int or count <= 0:
                raise HTTPException(400, '图片文件为空或长度无效')
            if count > max_file_bytes:
                raise HTTPException(413, '单张图片大小超过限制')
            total_bytes += count
            entry = {'index': index, 'name': product_name(item['name']), 'bytes': count,
                     'work': f"{'product' if kind == 'items' else 'template'}-{index:04d}{suffix}"}
            if kind == 'templates':
                selected = item.get('mode', mode)
                if selected not in (('auto', 'cutout', 'overlay') if mode == 'auto' else (mode,)):
                    raise HTTPException(400, '模板合成方式不正确')
                entry.update(mode=selected, slot=slot)
            manifest[kind].append(entry)
    if total_bytes > max_batch_bytes:
        raise HTTPException(413, f'上传总大小超过 {max_batch_bytes // 1024 // 1024} MB，请分批处理')
    if mode == 'template_replace':
        manifest['items'] = [{'index': 1, 'work': None, 'name': '空白模板'}]
    manifest['upload_bytes'] = total_bytes
    return manifest
