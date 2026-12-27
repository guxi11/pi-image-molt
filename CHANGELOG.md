# Changelog

## [0.1.1] - unreleased

- **Placeholder for `read` images no longer repeats the path** (it is in the `read` call right above): short "already seen; omitted" text with sha256, type, size (`WxH`, parsed from the image header) and byte count. Images without a path (and `@file` attachments) keep a path in the placeholder.
- **Log on by default**: one JSON line per request in `<agent dir>/image-molt.log.jsonl` (`PI_IMAGE_MOLT_LOG=<file>|off`): replaced counts, base64/placeholder sizes, JSON size before/after, estimated image vs placeholder tokens. **Changed**: the old `{"replaced":N}` line is gone.
- `pi-image-molt-stats` (`src/molt-stats.mjs`): before/after table per request from the log, optionally joined with the real usage of a session file.
- `pi @file.png` attachments: the placeholder now points at the original file path taken from pi's `<file name="…">` tag, instead of a copy in the store. Ambiguous mappings still fall back to the store.

## [0.1.0] - 2026-12-27

- Initial version: replace each image with a text placeholder once the model has replied after it; request-only, session file untouched; content-addressed on-disk copy for images that have no file path.
