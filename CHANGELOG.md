# Changelog

Each version is a tag on GitHub (`v1.0.1`, …) and matches `SDK_VERSION` in `sdk.js`. Copy `sdk.js`
from the tag you want.

## 1.0.1

Fixes. The calls and their options are unchanged, but some now reject where 1.0 resolved (see
"What callers will notice").

- `getVideoById()` now sends the upload token. Every upload starts as a draft, and the CMS only
  shows a draft to an authenticated caller, so the read used to fail right after an upload.
- `upload().whenReady()` no longer polls forever. It rejects when the video fails to process, on
  a 4xx answer, after three failed reads in a row (server error, 408, 429 or no connection), or
  after `timeoutMs` (default 2 hours; call it again to keep waiting).
- `updateVideo()` now fails with a clear error when it cannot read the video or the field spec,
  instead of saving a record built from an error answer. Attaching `images` during an upload
  goes through the same call and is fixed with it.
- `proxy.mjs` forwards the `x-upload-token` header, so the demo works through the local proxy.
- New: `SDK_VERSION` export, this file, and `test/request-shapes.mjs`.

### What callers will notice

- `getVideoById()` rejects on an error answer (404, 5xx) or when the CMS cannot be reached. 1.0
  resolved `{}` or the error body, so a polling loop written for 1.0 needs a `catch`.
- `getVideoById()` needs a valid upload key for every video, published ones included. It gets a
  token first when there is none cached or the cached one is about to expire.
- Once CMS-Two !773 is live, a key reads only its own team's videos. `getVideoById()` on another
  team's video, published or not, rejects with 403 ("a key reads only its own team's videos").
- `listVideoTerms()` rejects when the CMS answers with an error. 1.0 resolved `[]`.

## 1.0.0

The SDK as of commit `d77b9c9`, before versions were tagged.
