# Changelog

Each version is a tag on GitHub (`v1.0.1`, …) and matches `SDK_VERSION` in `sdk.js`. Copy `sdk.js`
from the tag you want.

## 1.1.0

More video metadata. Calls written for 1.0 still run: `description` on a create still means the
short text, and publish options are unchanged. Read "Behaviour changes" before upgrading.

- `shortDescription` and `longDescription`, on create and `updateVideo()`. They map to the CMS
  `tagline` and `description`. `description` on create is now the legacy name for
  `shortDescription`.
- `tags`, on create and `updateVideo()`: labels or `searchTags()` results. A label with no tag yet
  creates one. The tag field's name is read from the CMS field spec. On an update the list replaces
  the video's tags.
- `searchTags(q, { limit, nextToken, prevToken })`: search tags by label with the upload key.
- `uploadImage(file, { useFor })` and `IMAGE_USE_FOR`: choose the cover (default), the clean cover
  or the social-share image. `updateVideo({ images })` now replaces only the slots you pass, so
  setting the social image keeps the cover; `images: []` still removes every image.
- If the video is created but saving its images or tags fails, the upload no longer counts as
  failed: the job stays `completed`, `job.error` is set, and the new `onUploadWarning(job, error)`
  callback fires. `upload()` resolves with `warning`. Retrying is an `updateVideo()` call, so the
  file is never uploaded twice.
- Documented the SEO text fields that already pass through: `seoTitle`, `seoDescription`,
  `ogTitle`, `ogDescription`.
- Demo page: short and long description, tags with a tag search, social image, SEO fields.

### Behaviour changes

- A failed images or tags save after the create no longer fails the upload. In 1.0 the job became
  `failed`, `onUploadFailed` fired, the video id was left out of `onVideosCreated`, and `upload()`
  rejected. Now the job is `completed` with `job.error` set, `onUploadCompleted` and then
  `onUploadWarning` fire, the id is in `onVideosCreated`, and `upload()` resolves with `warning`.
  Code that only listens to `onUploadFailed` will not hear about it.
- `updateVideo({ images })` replaces only the slots you pass (matched by `useFor`) and keeps the
  others; `images: []` still removes them all. 1.0 replaced the whole list and set every image to
  the cover slot, which removed a clean cover or social image set in the CMS. An image passed with
  its own `useFor` now keeps it.
- `tags` must be an array. Anything else throws before the upload starts.

### Needs on the CMS-Two side

- `tags` given as labels: CMS-Two with tag lookup by taxonomy.
- `searchTags()` returning your team's tags: CMS-Two where upload keys can read tags. Before that it
  returns the shared tags only.
- Everything else: any CMS-Two that 1.0 works with.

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
