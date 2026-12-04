"""Bounded, persistent public showcase of exported history, never the recycle bin.

HTTP reads use local files/metadata only. One background warmer does OSS work
and prepares display copies when foreground work is idle. Originals are copied
without re-encoding and remain available for the enlarged view.
"""
from __future__ import annotations

from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from itertools import chain
import hashlib
import io
import json
import logging
from pathlib import Path
import re
from threading import Lock
import time
import weakref

from PIL import Image, ImageOps

from .storage_guard import ensure_space
from .record_cache import CatalogPending

BEIJING = timezone(timedelta(hours=8))
TOKEN = re.compile(r'[a-f0-9]{32}')
REFERENCE = re.compile(r'[a-f0-9]{64}~[a-f0-9]{12}-[0-9]{9,}')
FINGERPRINT = re.compile(r'[a-f0-9]{64}')
_instances = weakref.WeakSet()
LOG = logging.getLogger(__name__)


def timestamp(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00')).astimezone(timezone.utc)


def record_day(record):
    # Existing output names already carry the composition's Beijing date;
    # downloading tomorrow must not make yesterday's composition a new design.
    match = re.match(r'^(\d{8})-', record.get('name', ''))
    if match:
        try:
            return datetime.strptime(match[1], '%Y%m%d').date().isoformat()
        except ValueError:
            pass
    return timestamp(record.get('downloaded_at') or record['saved_at']).astimezone(BEIJING).date().isoformat()


def image_dimensions(record):
    """Only real dimensions classify a photo; legacy file names are not evidence."""
    width, height = record.get('width'), record.get('height')
    if (isinstance(width, int) and not isinstance(width, bool) and width > 0
            and isinstance(height, int) and not isinstance(height, bool) and height > 0):
        return {'width': width, 'height': height,
                'orientation': 'landscape' if width >= height else 'portrait'}
    return {}


def representative_images(records):
    """Cover every template first, then its second and third distinct products."""
    groups = OrderedDict()
    for record in sorted(records, key=lambda r: (r['name'], r['id'])):
        fingerprint = record.get('template_fingerprint') or ''
        batch = record['reference'].split('~')[-1].split('-')[0]
        if isinstance(fingerprint, str) and FINGERPRINT.fullmatch(fingerprint):
            template = ('content', fingerprint)
        elif record.get('template_index'):
            template = ('legacy-slot', batch, record['template_index'])
        elif record.get('template_name'):
            # Old source files may no longer exist. Do not merge different
            # tasks just because their templates happen to share a filename.
            template = ('legacy-name', batch, record['template_name'])
        else:
            template = ('legacy-record', record['id'])
        images, products = groups.setdefault(template, ([], set()))
        product = (record.get('product_fingerprint') or record.get('product_index')
                   or record.get('product_name') or record['id'])
        if len(images) < 3 and product not in products:
            images.append(record)
            products.add(product)
    return [images[index] for index in range(3) for images, _ in groups.values() if len(images) > index], len(groups)


def archive_changed(namespace, reference, record):
    for gallery in list(_instances):
        if getattr(gallery, 'source_namespace', gallery.namespace) == namespace:
            gallery.changed(reference, record)


class IdleGallery:
    def __init__(self, root, load_records, read_image, *, namespace='', busy=lambda: False,
                 now=lambda: datetime.now(timezone.utc), max_bytes=512 * 1024**2, read_dimensions=None):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.load_records, self.read_image = load_records, read_image
        self.namespace, self.busy, self.now, self.max_bytes = namespace, busy, now, max_bytes
        self.read_dimensions = read_dimensions
        self.lock = Lock()
        self.records = {}
        self.pending = OrderedDict()
        self.used = {}
        self.failed = {}
        self.dimension_failed = {}
        self.dimension_recovery_batches = 0
        self.revision = 0
        self.refreshed = 0.
        self.next_refresh = 0.
        self.dirty = True
        self.last_day = None
        self.selection = None
        self.catalog_summary = None
        self.files = {p.name: p.stat().st_size for p in self.root.glob('*.jpg') if TOKEN.fullmatch(p.name.split('.')[0])}
        try:
            payload = json.loads((self.root / 'manifest.json').read_text('utf-8'))
            if payload['namespace'] == namespace:
                self.records = {r['id']: r for r in payload['records']
                                if TOKEN.fullmatch(r['id']) and REFERENCE.fullmatch(r['reference'])}
                self.refreshed = float(payload.get('refreshed', 0))
        except (OSError, ValueError, KeyError, TypeError):
            pass
        # Small durable mutations avoid rewriting the whole day's catalog for
        # every image in a bulk trash/delete operation. Compact while idle.
        try:
            changes = {}
            with (self.root / 'changes.jsonl').open(encoding='utf-8') as journal:
                for line in journal:
                    try:
                        change = json.loads(line)
                        reference, record = change['reference'], change['record']
                        if change.get('namespace') != namespace or not REFERENCE.fullmatch(reference):
                            continue
                        if record is None or TOKEN.fullmatch(record['id']):
                            changes[reference] = record
                    except (ValueError, KeyError, TypeError):
                        continue  # An interrupted final append is harmless.
            self.records = {key: item for key, item in self.records.items() if item['reference'] not in changes}
            self.records.update({r['id']: r for r in changes.values() if r})
        except OSError:
            pass
        _instances.add(self)

    def _save(self):
        # Called under the short metadata lock; never includes image bytes.
        data = {'namespace': self.namespace, 'refreshed': self.refreshed, 'records': list(self.records.values())}
        target = self.root / 'manifest.tmp'
        target.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
        target.replace(self.root / 'manifest.json')
        (self.root / 'changes.jsonl').write_text('', encoding='utf-8')

    def _normal(self, record):
        if record.get('section') != 'history' or record.get('exported') is False:
            return None
        reference = record.get('archive_key', '')
        if not REFERENCE.fullmatch(reference):
            return None
        try:
            expires = timestamp(record['expires_at']).timestamp()
            day = record_day(record)
            if expires <= self.now().timestamp():
                return None
        except (ValueError, TypeError, KeyError):
            return None
        identity = self.namespace + ':' + reference + ':' + record['saved_at']
        token = hashlib.sha256(identity.encode()).hexdigest()[:32]
        metadata = {key: record[key] for key in ('template_name', 'product_name', 'template_index', 'product_index',
                                               'template_fingerprint', 'product_fingerprint') if key in record}
        return {'id': token, 'reference': reference, 'name': record.get('name', '合成海报.jpg'),
                'day': day, 'expires': expires, **metadata, **image_dimensions(record)}

    def changed(self, reference, record):
        with self.lock:
            self.revision += 1
            self.selection = None
            self.dirty = True
            # Remove published images immediately on trash/delete. A persistent
            # deletion also prevents an old snapshot reviving them on restart.
            removed = [key for key, r in self.records.items() if r['reference'] == reference]
            normal = self._normal({**record, 'archive_key': reference}) if record else None
            for key in removed:
                if not normal or key != normal['id']:
                    self.records.pop(key, None)
                    self.pending.pop(key, None)
            if normal:
                normal = {**self.records.get(normal['id'], {}), **normal}
                self.records[normal['id']] = normal
            if removed:
                with (self.root / 'changes.jsonl').open('a', encoding='utf-8') as journal:
                    journal.write(json.dumps({'namespace': self.namespace, 'reference': reference, 'record': normal}, ensure_ascii=False) + '\n')

    def _selected(self):
        now = self.now()
        today = now.astimezone(BEIJING).date()
        if self.selection and self.selection[0] == today and now.timestamp() < self.selection[1]:
            return self.selection[2], self.selection[3]
        yesterday = (today - timedelta(days=1)).isoformat()
        valid = [r for r in self.records.values() if r['expires'] > now.timestamp() and r['day'] <= today.isoformat()]
        days = {r['day'] for r in valid}
        earlier = [d for d in days if d < today.isoformat()]
        day = yesterday if yesterday in days else max(earlier, default=max(days, default=None))
        sources = [r for r in valid if r['day'] == day]
        items, template_count = representative_images(sources)
        self.selection = (today, min((r['expires'] for r in valid), default=now.timestamp() + 60), day, items,
                          len(sources), template_count)
        return day, items

    def catalog(self, offset=0, limit=36, orientation=None):
        with self.lock:
            day, items = self._selected()
            today = self.now().astimezone(BEIJING).date()
            if self.catalog_summary is None or self.catalog_summary[0] is not self.selection:
                version = hashlib.sha256((str(day) + '|'.join(r['id'] for r in items)).encode()).hexdigest()[:16]
                counts = {'landscape': 0, 'portrait': 0, 'unknown': 0}
                for item in items:
                    counts[image_dimensions(item).get('orientation', 'unknown')] += 1
                sync_version = hashlib.sha256(json.dumps([str(today), version, counts, self.selection[4:]], sort_keys=True).encode()).hexdigest()[:16]
                self.catalog_summary = (self.selection, version, counts, sync_version)
            _, version, counts, sync_version = self.catalog_summary
            selected = [r for r in items if image_dimensions(r).get('orientation') == orientation] if orientation else items
            page = selected[offset:offset+limit]
            for r in page:
                self.pending.setdefault(r['id'], None)
                self.used[r['id']] = time.monotonic()
            midnight = datetime.combine(today + timedelta(days=1), datetime.min.time(), BEIJING)
            return {'day': day, 'today': self.now().astimezone(BEIJING).date().isoformat(), 'version': version,
                    'sync_version': sync_version,
                    'orientation': orientation, 'orientations': counts, 'day_total': len(items),
                    'source_total': self.selection[4], 'template_total': self.selection[5],
                    'total': len(selected), 'next_offset': offset + limit if offset + limit < len(selected) else None,
                    'refresh_at': midnight.isoformat(),
                    'items': [{'id': r['id'], 'name': r['name'], 'expires_at': r['expires'] * 1000,
                               'width': r.get('width'), 'height': r.get('height'),
                               'orientation': image_dimensions(r).get('orientation'),
                               'thumb_url': f"/api/idle-gallery/{r['id']}/preview",
                               'url': f"/api/idle-gallery/{r['id']}/image"} for r in page]}

    def version(self):
        # limit=0 neither queues previews nor serializes image records. Summary
        # selection/counting is cached until actual data, orientation, or day changes.
        page = self.catalog(limit=0)
        return {'version': page['sync_version'], 'refresh_at': page['refresh_at']}

    def _remember_dimensions(self, token, width, height):
        # A tiny journal append persists incremental discoveries without rewriting
        # thousands of records. The normal catalog refresh compacts this journal.
        with self.lock:
            record = self.records.get(token)
            if not record or record['expires'] <= self.now().timestamp():
                return
            dimensions = image_dimensions({'width': width, 'height': height})
            if not dimensions or image_dimensions(record) == dimensions:
                return
            record.update(dimensions)
            self.catalog_summary = None
            with (self.root / 'changes.jsonl').open('a', encoding='utf-8') as journal:
                journal.write(json.dumps({'namespace': self.namespace, 'reference': record['reference'],
                                          'record': record}, ensure_ascii=False) + '\n')

    def _recover_cached_dimensions(self):
        """Upgrade a bounded set of legacy cached files while idle, never in HTTP."""
        now = time.monotonic()
        with self.lock:
            day, selected = self._selected()
            today = self.now().astimezone(BEIJING).date().isoformat()
            # Show the currently selected day first, then tomorrow's standby.
            # Old retained days must not delay the visible wall after midnight.
            ordered = chain(selected,
                            (r for r in self.records.values() if r['day'] == today and r['day'] != day),
                            (r for r in self.records.values() if r['day'] not in {day, today}))
            pending = []
            for record in ordered:
                token = record['id']
                if (not image_dimensions(record) and record['expires'] > self.now().timestamp()
                        and self.dimension_failed.get(token, 0) <= now
                        and (token + '.jpg' in self.files or token + '.preview.jpg' in self.files)):
                    pending.append(token)
                    if len(pending) == 24:
                        break
        for token in pending:
            if self.busy():
                return True
            try:
                path = self.root / (token + '.jpg')
                if not path.is_file():
                    path = self.root / (token + '.preview.jpg')
                with Image.open(path) as image:
                    width, height = image.size
                    if image.getexif().get(274) in {5, 6, 7, 8}:
                        width, height = height, width
                if self.busy():
                    return True
                self._remember_dimensions(token, width, height)
            except (OSError, ValueError):
                self.dimension_failed[token] = now + 60
        return bool(pending)

    def _recover_source_dimensions(self):
        """Metadata discovery must not depend on free space in the photo cache."""
        if self.read_dimensions is None or self.busy():
            return
        started = time.monotonic()
        with self.lock:
            day, selected = self._selected()
            today = self.now().astimezone(BEIJING).date().isoformat()
            standby, _ = representative_images([r for r in self.records.values() if r['day'] == today
                                                 and r['day'] != day and r['expires'] > self.now().timestamp()])
            pending = [r.copy() for r in chain(selected, standby) if not image_dimensions(r)
                       and self.dimension_failed.get(r['id'], 0) <= started][:8]
        for record in pending:
            if self.busy():
                return
            token = record['id']
            try:
                dimensions = self.read_dimensions(record)
                if self.busy():
                    return
                if not dimensions:
                    raise ValueError('Image header unavailable')
                self._remember_dimensions(token, *dimensions)
            except Exception:
                self.dimension_failed[token] = time.monotonic() + 60
            if time.monotonic() - started >= .05:
                return  # At most one slow network header, or eight local headers.

    def file(self, token, preview):
        if not TOKEN.fullmatch(token):
            return None, False
        with self.lock:
            _, items = self._selected()
            record = next((r for r in items if r['id'] == token), None)
            if not record:
                return None, False
            self.used[token] = time.monotonic()
            path = self.root / (token + ('.preview.jpg' if preview else '.jpg'))
            if path.is_file():
                return (path, record), False
            self.pending.setdefault(token, None)
            return None, True

    def _room(self, required, keep, demanded):
        size = sum(self.files.values())
        if required > self.max_bytes:
            return False
        if size + required > self.max_bytes and not demanded:
            return False  # Do not churn through a day's images beyond the budget.
        for name in sorted(self.files, key=lambda name: self.used.get(name.split('.')[0], 0)):
            if size + required <= self.max_bytes:
                break
            if name.split('.')[0] in keep or time.monotonic() - self.used.get(name.split('.')[0], 0) < 20:
                continue
            try:
                (self.root / name).unlink(missing_ok=True)
            except OSError:
                continue  # An in-flight local response may still hold the file.
            size -= self.files.pop(name)
        if size + required > self.max_bytes:
            return False
        ensure_space(self.root, required)
        return True

    def step(self):
        """One bounded unit of optional background work; no HTTP path calls this."""
        if self.busy():
            return
        now_mono = time.monotonic()
        day = self.now().astimezone(BEIJING).date().isoformat()
        refresh_due = self.dirty or self.last_day != day or now_mono >= self.next_refresh
        # Existing local images can classify immediately even if the OSS catalog
        # is temporarily offline. Let a due catalog refresh through after at most
        # two local batches, so a large legacy cache cannot starve synchronization.
        yield_for_refresh = refresh_due and self.dimension_recovery_batches >= 2
        if not yield_for_refresh and self._recover_cached_dimensions():
            self.dimension_recovery_batches += 1
            return
        self.dimension_recovery_batches = 0
        if refresh_due:
            with self.lock:
                revision = self.revision
            try:
                records = self.load_records()
                if self.busy():
                    return
                with self.lock:
                    if revision != self.revision:
                        return  # A slow refresh must never resurrect deleted records.
                    normalized = [self._normal(r) for r in records]
                    self.records = {r['id']: {**self.records.get(r['id'], {}), **r} for r in normalized if r}
                    self.selection = None
                    self.refreshed = self.now().timestamp()
                    self._save()
                    self.dirty = False
                    self.last_day = day
                    self.next_refresh = now_mono + 60
                    valid = set(self.records)
                for path in self.root.glob('*.jpg'):
                    if TOKEN.fullmatch(path.name.split('.')[0]) and path.name.split('.')[0] not in valid:
                        path.unlink(missing_ok=True)
                        self.files.pop(path.name, None)
            except CatalogPending:
                self.next_refresh = now_mono + 1
                self.dirty = False
                self.last_day = day
                return  # Cold catalog is already loading in its shared reader.
            except Exception:
                self.next_refresh = now_mono + 30
                self.dirty = False
                self.last_day = day
                LOG.warning('历史图片墙后台目录暂不可用，继续使用有效缓存', exc_info=True)
                return
        if yield_for_refresh:
            # Resume local recovery next tick before attempting any new OSS image
            # transfer; a slow file download must not hold up already cached photos.
            return
        self._recover_source_dimensions()
        if self.busy():
            return
        with self.lock:
            selected_day, items = self._selected()
            # Prepare tomorrow's first screen before Beijing midnight too.
            # This does not publish today's records while yesterday is selected.
            selected_ids = {r['id'] for r in items}
            standby, _ = representative_images([r for r in self.records.values() if selected_day != day and r['day'] == day
                                                and r['id'] not in selected_ids and r['expires'] > self.now().timestamp()])
            by_id = {r['id']: r for r in items + standby}
            priority = list(self.pending)
            # Warm the first screen of both orientations, instead of spending the
            # entire budget on whichever category happens to sort first.
            def first_screens(records, count):
                return ([r for r in records if image_dimensions(r).get('orientation') == 'landscape'][:count]
                        + [r for r in records if image_dimensions(r).get('orientation') == 'portrait'][:count]
                        + [r for r in records if not image_dimensions(r)][:count])
            first = first_screens(items, 36) + first_screens(standby, 36)
            first_ids = {r['id'] for r in first}
            ordered = first + [r for r in items + standby if r['id'] not in first_ids]
            candidates = priority + [r['id'] for r in ordered if r['id'] not in self.pending]
            record = next((by_id[k] for k in candidates if k in by_id
                           and self.failed.get(k, 0) <= now_mono
                           and not (k + '.jpg' in self.files and k + '.preview.jpg' in self.files)), None)
            for key in priority:
                if key not in by_id or (key + '.jpg' in self.files and key + '.preview.jpg' in self.files):
                    self.pending.pop(key, None)
            if not record:
                return
            token = record['id']
            demanded = token in self.pending or token in first_ids
            # Pin the first screen and recently requested pictures against eviction.
            keep = {r['id'] for r in first_screens(items, 6) + first_screens(standby, 6)} | {k for k, t in self.used.items() if now_mono - t < 20}
        try:
            if not self._room(1024 * 1024, keep, demanded):
                # A newly requested picture may evict cold files immediately;
                # speculative cache saturation must not cause a minute's wait.
                if demanded:
                    self.failed[token] = now_mono + 5
                return
            data = self.read_image(record['reference'])
            if self.busy():
                return
            if data is None:
                self.failed[token] = now_mono + 60
                return
            if len(data) > 8 * 1024**2:
                raise ValueError('Unexpected showcase image size')
            with Image.open(io.BytesIO(data)) as source:
                if source.width * source.height > 8_000_000:
                    raise ValueError('Unexpected showcase image dimensions')
                image = ImageOps.exif_transpose(source).convert('RGB')
                dimensions = image.size
                image.thumbnail((960, 960), Image.Resampling.LANCZOS)
                stream = io.BytesIO()
                image.save(stream, 'JPEG', quality=92, subsampling=0)
                preview = stream.getvalue()
            if self.busy():
                return
            with self.lock:
                if token not in self.records or self.records[token]['expires'] <= self.now().timestamp():
                    return
                if not self._room(len(data) + len(preview), keep, demanded):
                    return
                for suffix, content in (('.jpg', data), ('.preview.jpg', preview)):
                    target = self.root / (token + suffix)
                    temporary = target.with_suffix(target.suffix + '.tmp')
                    temporary.write_bytes(content)
                    temporary.replace(target)
                    self.files[target.name] = len(content)
                self.pending.pop(token, None)
            self._remember_dimensions(token, *dimensions)
        except Exception:
            self.failed[token] = now_mono + 60
            LOG.warning('历史图片墙图片暂未准备完成：%s', token, exc_info=True)
