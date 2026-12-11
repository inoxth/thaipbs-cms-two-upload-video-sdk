# Thai PBS Video CMS Upload Demo

An integration demo for uploading videos into Thai PBS Video CMS. The whole flow is wrapped in **one SDK
class** — copy `sdk.js` into your project, construct it once, queue files, then `start()`:

```js
import { CmsTwoSdk } from './sdk.js';

const uploadManager = new CmsTwoSdk({
  byteark: { formId, formSecret, projectKey },
  cms: {
    baseUrl:  '<cms base url>',
    accessId: '<accessId>',   // public — identifies your key
    secret:   '<secret>',     // signs appTokens locally; never sent over the wire
  },                          // no teamId — derived from your key

  // Callback functions (all optional)
  onUploadProgress: (job, progress) => console.log(job.name, progress.percent + '%'),
  onUploadCompleted: (job) => console.log('created in Thai PBS Video CMS:', job.video.id),
  onUploadFailed: (job, error) => console.error(job.name, error),
  onUploadWarning: (job, error) => console.warn('created, but images/tags not saved:', error),
  onVideosCreated: (videoIds) => console.log('all done:', videoIds),
});

uploadManager.addUploadJobs(fileList);     // FileList, or [{ file, title, shortDescription, tags, … }]
const [job] = await uploadManager.start(); // resolves when the queue is drained

// later — poll until a video is playable:
const video = await uploadManager.getVideoById(job.video.id);
const { mediaVideoStatus, embeddedUrl } = video.mediaVideo;
// mediaVideoStatus: 'pending' → 'processing' → 'completed'
```

Single-file shortcut — `upload()` returns an awaitable job handle:

```js
const myVideo = uploadManager.upload(file, { title: 'My video' });
myVideo.onProgress((pct) => console.log(pct + '%'));
const { video } = await myVideo;           // Thai PBS Video CMS video record created
const ready = await myVideo.whenReady();   // playable (ready.mediaVideo.embeddedUrl)
```

`whenReady({ intervalMs = 5000, timeoutMs = 2 h })` rejects if processing fails, on a 4xx answer,
after three failed reads in a row (server error, 408, 429 or no connection), or once `timeoutMs` passes;
calling it again resumes waiting.

What each queued job does:
1. Uploads the file to the media service.
2. Registers a **media-video** in the Thai PBS Video CMS library (`POST /api/v1/media/files`) — the record
   the processing webhook updates.
3. Creates the **video** record with the metadata (`POST /api/v1/videos`), linked to the media.
4. If you passed `images` or `tags`, saves them with an update (`PUT /api/v1/videos/:id`); the create
   call cannot carry them. If the CMS rejects an image or tag the job still completes: `job.error` is
   set and `onUploadWarning(job, error)` fires (`upload()` resolves with `warning`). A 401, 403 or 5xx
   fails the job instead, with `job.video` (or `error.video`) set. Either way, retry with
   `uploadManager.updateVideo(job.video.id, { images: job.images, tags: job.tags })`; the file is
   never uploaded twice.

## Video metadata

`addUploadJobs()`, `upload()` and `updateVideo()` take the same fields. On an update, a field you
leave out keeps its value and `''` clears it.

| Field | CMS field | Notes |
|---|---|---|
| `title` | title | |
| `shortDescription` | tagline | The short text shown in previews and search results. |
| `longDescription` | description | HTML, as the CMS editor stores it. |
| `description` | tagline on create | **Legacy.** On create it is the short text, as in 1.0. On `updateVideo()` it is the CMS field itself, the long text. Use the two names above instead. |
| `tags` | tags | An array of labels (`['ข่าว', 'sport']`) or results of `searchTags()`. A label with no tag yet creates one, shared with every team; labels are case-sensitive ("News" and "news" are two tags). Labels require a CMS-Two server update (cms-two !773). A tag object needs its `id`. On an update the list replaces the video's tags; `[]` removes them. |
| `programId` | programId | From `listPrograms()`. |
| `categoryId` | video-category | A termId from `listVideoTerms('video-category')`. |
| `firstAiredAt` | firstAiredAt | ISO timestamp. |
| `publishStatus`, `publishedAt` | publishStatus, publishType, publishedAt | `'draft'` (default), `'published'`, or `'scheduled'` with `publishedAt`. |
| `images` | images | Records from `uploadImage()`. Each image fills one slot, set by `uploadImage(file, { useFor })`: `IMAGE_USE_FOR.cover` (default, the 16:9 cover), `IMAGE_USE_FOR.cleanCover`, or `IMAGE_USE_FOR.social` (the share image in the SEO tab, 1200 × 630). An update replaces only the slots you pass; `[]` removes every image. Pass a cover with the social image: a video whose only image is the social one shows no cover on the public site. |
| `seoTitle`, `seoDescription`, `ogTitle`, `ogDescription` | same names | The SEO tab's text fields. Passed through unchanged. |

```js
const social = await uploadManager.uploadImage(shareFile, { useFor: IMAGE_USE_FOR.social });
uploadManager.addUploadJobs([{
  file,
  title: 'ข่าวเช้า 9 ธ.ค.',
  shortDescription: 'สรุปข่าวเช้า',
  longDescription: '<p>…</p>',
  tags: ['ข่าว', 'เศรษฐกิจ'],
  images: [cover, social],
  seoTitle: 'ข่าวเช้า 9 ธ.ค. | Thai PBS',
}]);

const { data } = await uploadManager.searchTags('ข่าว');  // [{ id, label, slugCode }], cursor-paginated
```

`searchTags(q, { limit, nextToken, prevToken })` searches with your upload key, so it returns your
team's tags plus the shared ones. Before cms-two !772 and !773 are in production it returns the
shared tags only.

`start()` resolves as soon as every job's records exist; processing continues on the media
service. Poll `uploadManager.getVideoById(job.video.id)` (or `myVideo.whenReady()`) until
`video.mediaVideo.mediaVideoStatus` is `completed`. `getVideoById` rejects on an error answer, so a
polling loop needs a `catch`.

## Audio

Audio goes to a **separate ByteArk project**, the podcast one: pass its form credentials as
`bytearkAudio`. The CMS only takes processing updates for audio from that project, so audio sent
anywhere else stays `processing`. Audio needs CMS-Two where upload keys can write audio.

```js
const uploadManager = new CmsTwoSdk({
  byteark: { formId, formSecret, projectKey },                       // video
  bytearkAudio: { formId: podFormId, formSecret: podFormSecret, projectKey: podProjectKey },
  cms: { baseUrl, accessId, secret },
});

const episode = uploadManager.uploadAudio(file, { title: 'ตอนที่ 1', programId, tags: ['ข่าว'] });
const { audio, warning } = await episode;
const ready = await episode.whenReady();                             // ready.mediaAudio.mediaVideoStatus === 'completed'

await uploadManager.getAudioById(audio.id);
await uploadManager.listAudios({ q: 'ตอนที่' });                      // same options and answer as listVideos()
await uploadManager.updateAudio(audio.id, { shortDescription: '…' }); // same fields as updateVideo()
```

`uploadAudio(file, metadata)` takes the same metadata as a video upload and returns the same kind
of handle (`.onProgress`, `.onStatus`, `await`, `.whenReady()`). Statuses: `uploading` →
`creating-audio` → `attaching-source` → `attaching-images` → `done`.

For an **MP3 or M4A** file the SDK also stores a copy of the original, which is what the podcast
RSS feed links to. Other formats upload and play in the CMS but stay out of the feed. The SDK asks
the CMS for the copy's upload URL before the ByteArk upload, so a refusal (a 403 when CMS-Two does
not let upload keys use audio yet: cms-two !772 and `migration:patch-upload-bot-role`) fails before
any file is sent. If storing the copy fails later, the audio is still created and the result
carries a `warning`; the same goes for images and tags. If the ByteArk upload or the audio create
fails, the copy stops.

The storage upload URL comes from the CMS, and the file is sent to it straight from the browser,
so your page's origin must also be allowed by the media bucket's CORS rules.

## Files
- `sdk.js` — **the file you copy**: the `CmsTwoSdk` class + every Thai PBS Video CMS call. No DOM, no dependencies.
- `index.html` — the demo page markup (form + preview + log + integration tutorial).
- `app.js` — demo UI wiring: reads the form, calls `sdk.js`, updates preview/status/log/history.
- `styles.css` — styling (Thai PBS Video CMS design tokens).
- `i18n.js` — EN/TH text for the page.
- `proxy.mjs` — a tiny Node server that serves these static files, and can *optionally* proxy `/api/*`
  to a CMS environment, passing the short-lived `x-upload-token` along. The raw `secret` never
  passes through it. It is only useful to let a localhost page call a remote CMS without adding
  your origin to its CORS allow-list (see below).
- `CHANGELOG.md` — what each version changed. `SDK_VERSION` in `sdk.js` names the version you have.
- `test/request-shapes.mjs` — checks the requests the SDK builds against a fake CMS:
  `node test/request-shapes.mjs` (Node 24+, no install).

## Auth model

The SDK is given an **`accessId` + `secret`** (an *upload key* the Thai PBS team issues). It signs a
short-lived `appToken` with the `secret` **locally in the browser**, exchanges it at
`POST /api/v1/upload-tokens` for a 5-minute `accessToken`, and sends that in the
**`x-upload-token`** header on its reads and writes (a custom header, not `Authorization`, so the
API gateway doesn't intercept it). Reads need it too: a new upload is a draft, and the CMS hides
drafts from callers without a token. Reads are limited to the key's own team; reading another
team's video returns 403. Only the field spec and term lists are read without one. **Only tokens ever cross the network** — never the raw `secret`.
No `teamId` is configured; it comes back from the exchange.

## Run

```bash
node proxy.mjs        # serves the static files (and optional /api proxy)
```

Then open http://localhost:8899/ (or serve the files any other way).

## CORS

Because the SDK calls the CMS **directly** from the browser, your page's origin must be in that CMS's
`APP_CORS_ALLOWED_ORIGINS`. For local dev against a remote (staging) CMS you can instead run
`proxy.mjs` and point `baseUrl` at the proxy, which forwards server-to-server (no CORS).

## Using the page
1. Fill the **Upload credentials** (Form ID/Secret, Project Key).
2. **Thai PBS Video CMS** → set the **Base URL** (Local dev `http://localhost:3000`, or Staging) and paste
   your **Access ID** + **Secret** (your upload key).
3. Fill Program / Title / Description, choose the video file, click **Upload**.

Requires Node 24+ (uses global `fetch`).
