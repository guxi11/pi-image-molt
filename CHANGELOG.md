# Changelog

## [0.1.1] - unreleased

- `pi @file.png` attachments: the placeholder now points at the original file path taken from pi's `<file name="…">` tag, instead of a copy in the store. Ambiguous mappings still fall back to the store.

## [0.1.0] - 2026-12-27

- Initial version: replace each image with a text placeholder once the model has replied after it; request-only, session file untouched; content-addressed on-disk copy for images that have no file path.
