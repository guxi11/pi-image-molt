# pi-image-molt

A [pi](https://pi.dev) extension that stops old images from being re-sent on every turn. As soon as the model has replied to a request that contained an image, that image is replaced — in what is sent to the model — by a short text placeholder with its hash, source path and a re-read hint.

- **One rule, no config knobs.** An image followed by an assistant message is replaced; an image with no assistant message after it yet (in flight) is left alone.
- **Request-only.** Your session file and in-memory history are never modified. Nothing is summarised or deleted from the session.
- **Pairing intact.** Only the content of image blocks changes. No message is added, dropped or reordered, so every tool call keeps its tool result.
- **Deterministic.** Same history in, same bytes out; no counters, timestamps or hidden state. This is what keeps the prompt-cache prefix stable (see [Prompt cache](#prompt-cache)).
- No runtime dependencies.

The name: an animal that molts leaves its old shell behind. The image is shed from the conversation and what stays in its place is the shell, a text placeholder carrying the hash and a path to get the original back.

> **Privacy warning — this extension writes to disk.** Images that have no file path (pasted/attached by the user, or returned by a tool other than `read`) are saved to a store directory *before* they are replaced, so the model can re-read them. They stay there until you delete them. There is no cleanup and no encryption. See [Privacy and persistent storage](#privacy-and-persistent-storage).

## Install

```bash
pi install npm:pi-image-molt      # once published
pi install ./path/to/pi-image-molt   # local checkout
pi -e ./path/to/pi-image-molt        # try it for one run, without installing
```

`pi install` takes npm, git or a directory; it does not take a `.tgz` file (pi tries to load it as an extension and fails). To test a packed tarball, extract it or `npm install` it into a directory and install that directory.

Requires pi with the `context` extension hook (developed and tested against pi 1.12.0) and Node >= 22.19. Run `pi config` to turn the extension off and on, or set `PI_IMAGE_MOLT=0` for one run.

## Behavior

Before every LLM call pi fires the `context` hook with a copy of the messages. The extension walks that copy:

| Image position | Action |
|---|---|
| A later `assistant` message exists | replace with a text placeholder |
| No assistant message after it (in flight) | leave as is |

If nothing changes the hook returns `undefined` and the request is sent untouched.

Every image gets a path before it is replaced ("first make sure the image has a path, then replace"):

- **`read` tool result** — the path is already in the `read` tool call just above the result, so the placeholder does **not** repeat it: it only says the image was seen and omitted, plus size and sha256. Nothing is written to disk.
- **`pi @file.png` attachments** — the path from the `<file name="…">` tag pi writes next to the image in the same user message (matched by order, only when the number of image tags equals the number of image blocks; otherwise falls through to the next case). The placeholder carries that path. Nothing is written to disk.
- **Everything else** (pasted data, SDK/RPC images, other tools such as screenshot MCP servers) — the image bytes are first saved to the store (below) and the placeholder carries the store path, because there is no other path anywhere.

No copy is made of images that already have a path, including temporary ones (see "Re-read can fail" in the limitations).

Text next to the image is untouched. In particular the line pi puts into a `read` result (`Read image file x.png [image/png]`) stays, and so does everything the model itself said about the image in its own reply.

If a copy cannot be secured (store not writable, size check fails) the image is **kept** in the request. The extension prefers spending tokens to losing the only copy of an image.

## Placeholder format

Deliberately tiny, English, one line. `read` result (the path is in the read call above, so it is not repeated; about 58 characters):

```
[image omitted: already viewed (sha256:263acc0d, 512x512)]
```

`@file` attachment or an image with no path (the path is repeated because it is not anywhere else; for images without a file it is the store copy):

```
[image omitted: already viewed (sha256:95f896a1, 512x512). re-read: "/…/image-molt/95f896a1b868cbe0b0a1d91600b0058a.png"]
```

- The hash (first 8 hex of sha256) is over the bytes **as sent to the model**. pi may have resized the image first (≤ 2000 px), so it is not necessarily the hash of the file on disk. Use it to recognise "the same image", not to verify a file.
- `WxH` is read from the PNG/JPEG/GIF/WebP header and left out if it cannot be parsed. Media type and byte size are not in the placeholder; they are in the log.

## Environment variables

| Variable | Effect |
|---|---|
| `PI_IMAGE_MOLT=0` | Disable the extension. |
| `PI_IMAGE_MOLT_STORE=<dir>` | Store directory for images without a file path. Default: `<agent dir>/image-molt`, where agent dir is `$PI_CODING_AGENT_DIR` or `~/.pi/agent`. |
| `PI_IMAGE_MOLT_LOG=<file>` | Where the per-request log goes (see [Is it working?](#is-it-working)). Default `<agent dir>/image-molt.log.jsonl`; `off` disables it. |

## Is it working? Log and numbers you can check

The extension writes **one JSON line per request** (also when nothing was replaced, so "loaded but nothing to do" is distinguishable from "not loaded") to `<agent dir>/image-molt.log.jsonl` (or `PI_IMAGE_MOLT_LOG`; `off` disables). No base64 and no file paths are logged. It grows by a few hundred bytes per request and is never rotated.

| Field | Meaning |
|---|---|
| `turn` | assistant messages so far + 1, i.e. this request produces assistant reply number `turn` |
| `images` | `total` image blocks in the history / `replaced` in this request / `kept` (in flight, or no copy could be made) |
| `jsonBytes` | JSON size of the message list the hook saw, before → after (**not** the final provider request body) |
| `items[]` | per replaced image: `src` (`read` / `attached` / `stored`), `sha`, `mime`, `w`, `h`, `bytes`, `b64Chars` removed, `phChars` added, estimated tokens |
| `est` | **estimates**: image ≈ `w*h/750` tokens, placeholder ≈ `chars/4`, and their difference |

Each request re-replaces every answered image still in the history, so one image shows up in the log once per later request; that is exactly what would otherwise have been re-sent each time.

One-command summary (a table of "before vs after" per request; add `--session` to put the provider's real usage next to it):

```bash
npx pi-image-molt-stats --session "$(ls -t ~/.pi/agent/sessions/*/*.jsonl | head -1)"
# or, without installing: node ~/.pi/agent/npm/node_modules/pi-image-molt/src/molt-stats.mjs --session <file>
```

**How to tell it works**
1. The log has lines for your session, and `images.replaced` is > 0 from the request after the first image was answered.
2. The request really got smaller: a `before_provider_request` hook (see pi's `examples/extensions/provider-payload.ts`) or any logging proxy shows `[image omitted: already viewed (…)]` text instead of base64 in the provider body, while the session file still contains the images (molt never edits it).
3. Real numbers, not estimates: run the same prompt twice, `PI_IMAGE_MOLT=0` and `=1`, and compare the provider's usage in the two session files (`input + cacheRead + cacheWrite` per turn and total cost). With molt on the per-turn curve should be flatter.

**Small images can cost more than they save in tokens.** The `read` placeholder is about 58 characters (≈ 15 tokens); by the estimate above an image below roughly 105×105 px is cheaper than its placeholder (with DeepSeek's measured cost of ≈ 180 tokens for 512×512, the break-even is similar or lower). Replacement still removes the base64 from the request (about 1.3 MB less per 1 MB PNG), which matters for request-size limits.

**What the numbers do not prove**: the token columns are estimates (providers count images differently; DeepSeek's rule is not published in a form I could verify), a cached prefix is billed far below normal input tokens so the estimate overstates money saved, and replies vary from run to run, so repeat a comparison before trusting a small difference.

## Privacy and persistent storage

- Store files are named `<first 32 hex of sha256>.<ext>` (content-addressed: identical images share one file). Directory mode `0700`, files `0600`, written atomically (temp file + rename) and size-checked.
- **Pasted screenshots can contain secrets** (tokens, personal data, private chats). Once an image has been replaced, its copy remains in the store indefinitely. There is no garbage collection and no encryption. Delete the directory yourself when you no longer need it, point `PI_IMAGE_MOLT_STORE` at a tmpfs/temporary directory, or disable the extension for sensitive sessions.
- Images read through `read` are **not** copied; they are only re-readable while the original file is unchanged.
- The session file written by pi still contains every original image in full (this extension does not touch it), so the store adds a second on-disk copy of user images.
- The request log (`image-molt.log.jsonl`) holds hashes, sizes and counts but no base64 and no paths; it is never cleaned up. Set `PI_IMAGE_MOLT_LOG=off` to not write it.
- Nothing is sent anywhere by this extension; it makes no network calls.

## Prompt cache

Replacing an image changes the request from that message onward; the part before it is unchanged. With this rule each image is replaced exactly once, on the request right after the model answered it, so the cost is one recompute of the suffix after that image. That is only cheap because the output is deterministic: the replaced part is byte-identical on every later request, including after `/resume` or a restart. The unit tests assert this (determinism, prefix stability, one change per request).

Trade-off: there is no "keep the newest N images" buffer, so even the image the model just looked at is gone on the next turn; looking again costs a `read` round trip plus the image tokens.

## Known limitations

- **No "one more look".** A follow-up question about an image the model just saw (compare, zoom, coordinates) needs a re-read. For long "act on the screenshot" loops, every step costs an extra `read`.
- **Re-read can fail.** If the original file was edited, moved or deleted (temporary screenshots, generated images), `read` returns something else or an error. The hash can hint that the content changed, but it is over the resized bytes, so it cannot be compared with the file directly. Relative paths depend on the working directory not changing.
- **Persistent, unencrypted copies** of user images (see above). No cleanup command.
- **Images pasted with Ctrl+V** are saved by pi to a temporary file (`<os tmpdir>/pi-clipboard-<uuid>.png`) and only the path is put in the prompt; the model sees the image when it `read`s that path, so the placeholder points at that path and nothing is copied. The system may delete temporary files later, after which the re-read fails (see "Re-read can fail").
- **"Assistant message after it" is a proxy for "the model saw it".** An errored or aborted reply also counts.
- **Only the `openai-completions` wire format was tested end to end.** Anthropic, Responses and Gemini paths are untested; the hook runs on pi's unified message layer and only swaps image blocks, so they should behave the same, but this is inference.
- Cache behaviour was checked on request bodies (shared prefix), not against a real provider's cached-token counters.
- Not tested: TUI display, loading together with `pi-image-compact`, several pi processes writing the same store at once (writes are temp + rename, so it should be safe), store permissions changed by something else.
- Never cleans up after itself: the store only grows.

## Difference from pi-image-compact

[`pi-image-compact`](https://www.npmjs.com/package/pi-image-compact) is a set of four extensions (WebP compression, request image budget, pruning after compaction, footer indicator). Compared with it, as of its 0.1.2:

| | pi-image-molt | pi-image-compact |
|---|---|---|
| Trigger | the model has replied after the image | request image bytes exceed a budget (16 MB → trimmed to 8 MB) |
| What is kept | nothing but the in-flight image | newest images within the budget |
| Session file | never modified | `prune` extension rewrites it after compaction |
| Images without a file | saved to a content-addressed store, placeholder points there | placeholder only |
| Configurable | on/off, store path | constants in source |
| Compression / UI | none | WebP compression, status indicator |

They solve different problems (pruning policy vs. size budget), and I have not tested loading both at once. If you only need to stay under a provider's byte limit, a budget is the more natural rule.

Also on npm: [`@hank-warren/pi-image-prune`](https://www.npmjs.com/package/@hank-warren/pi-image-prune), a fork of `@ogulcancelik/pi-anthropic-image-cap` that drops the oldest images only when a size limit is crossed. Its README warns against loading it together with its upstream because both prune the same requests; the same applies between it and this package.

Closest in spirit: [`LiHtCocoa/pi-image-context`](https://github.com/LiHtCocoa/pi-image-context) (GitHub only; not on npm when last checked, 2026-12-27). It keeps a sliding window of the newest `visibleImages` images (default 3), stores every image content-addressed, leaves a frozen text stub for older ones, and has adapters for the `pi-dcp` context manager, a config file and a `/imgctx` command. By default (`ingressPersist: "placeholder"`) it also removes the base64 from the stored tool result, so the session file no longer holds the image. This package differs by having no window (every answered image is replaced), never touching the session file, no config file, and no adapters. If you want a window of recent images or `pi-dcp` interop, look at that project instead.

## Development

```bash
npm test                      # unit tests, node --test (Node >= 22.19 runs .ts natively)
bash test/e2e/run.sh basic    # needs `pi` on PATH; mock provider, no real API calls
```

`test/e2e/` starts a mock OpenAI-compatible server that makes pi `read` five images, runs pi with a temporary `PI_CODING_AGENT_DIR`, then reports per request how many images and placeholders were sent and how much of the previous request's prefix is reused. It is not part of the published package.

## License

MIT
