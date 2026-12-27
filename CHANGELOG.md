# Changelog

## [0.1.1] - 2026-12-27

- **Placeholders are one short English line.** `read` images: `[image omitted: already viewed (sha256:263acc0d, 512x512)]` (about 58 characters; the path is in the `read` call right above and is not repeated). `@file` attachments and images without a path: the same plus `. re-read: "<path>"`. `WxH` is parsed from the image header (junk headers are ignored). **Changed** from 0.1.0: media type and byte size are no longer in the text (they are in the log), the wording is shorter, hash is 8 hex.
- **Log on by default**: one JSON line per request in `<agent dir>/image-molt.log.jsonl` (`PI_IMAGE_MOLT_LOG=<file>|off`): replaced counts, base64/placeholder sizes, JSON size before/after, estimated image vs placeholder tokens. **Changed**: the old `{"replaced":N}` line is gone.
- `pi-image-molt-stats` (`src/molt-stats.mjs`): before/after table per request from the log, optionally joined with the real usage of a session file.
- `pi @file.png` attachments: the placeholder now points at the original file path taken from pi's `<file name="…">` tag, instead of a copy in the store. Ambiguous mappings still fall back to the store.

## [0.1.0] - 2026-12-27

- Initial version: replace each image with a text placeholder once the model has replied after it; request-only, session file untouched; content-addressed on-disk copy for images that have no file path.
