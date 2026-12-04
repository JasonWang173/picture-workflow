"""Reuse retained task metadata and image headers for the idle wall only."""
from collections import OrderedDict
import json
from pathlib import Path
import re

from PIL import Image


REFERENCE = re.compile(r'([a-f0-9]{64})~([a-f0-9]{12})-([0-9]{9,})')
FIELDS = ('template_index', 'product_index', 'template_fingerprint', 'product_fingerprint')


class GallerySources:
    def __init__(self, batches, remote_dimensions):
        self.batches = Path(batches)
        self.remote_dimensions = remote_dimensions
        self.statuses = OrderedDict()

    def _images(self, batch):
        path = self.batches / batch / 'status.json'
        try:
            stat = path.stat()
            stamp = (stat.st_mtime_ns, stat.st_size)
            previous = self.statuses.get(batch)
            if previous and previous[0] == stamp:
                self.statuses.move_to_end(batch)
                return previous[1]
            status = json.loads(path.read_text(encoding='utf-8'))
            images = {item['id']: item for item in status.get('images', [])}
            self.statuses[batch] = (stamp, images)
            self.statuses.move_to_end(batch)
            while len(self.statuses) > 32:
                self.statuses.popitem(last=False)
            return images
        except (OSError, ValueError, TypeError, KeyError):
            return {}

    def enrich(self, records):
        """Read each retained batch once, without decoding photos or calling OSS."""
        batches = {}
        enriched = []
        for record in records:
            match = REFERENCE.fullmatch(record.get('archive_key', ''))
            extra = {}
            if match:
                batch, index = match[2], match[3]
                if batch not in batches:
                    batches[batch] = self._images(batch)
                image = batches[batch].get(index, {})
                extra = {field: image[field] for field in FIELDS if field not in record and field in image}
            enriched.append({**record, **extra} if extra else record)
        return enriched

    def dimensions(self, record):
        match = REFERENCE.fullmatch(record.get('reference', ''))
        if not match:
            return None
        # Only a valid archive reference plus a single safe filename can select
        # a retained result. Never infer orientation from a filename or a mode.
        name = record.get('name', '')
        if name and name not in {'.', '..'} and '/' not in name and '\\' not in name:
            outputs = (self.batches / match[2] / 'outputs').resolve()
            path = (outputs / name).resolve()
            if path.parent == outputs:
                try:
                    with Image.open(path) as image:
                        width, height = image.size
                        if image.getexif().get(274) in {5, 6, 7, 8}:
                            width, height = height, width
                        return width, height
                except (OSError, ValueError):
                    pass
        return self.remote_dimensions(match[1], match[2] + '-' + match[3])
