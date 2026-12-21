// sdk.js — everything you need to upload a video into Thai PBS Video CMS, in one file.
// Copy this file into your project — see the usage example below.
// No dependencies: the ByteArk upload SDK is loaded from a CDN (jsDelivr serves the browser build).
import { VideoUploadManager } from 'https://cdn.jsdelivr.net/npm/@byteark/video-upload-sdk@1.3.5/+esm';

// Matches the GitHub release tag; CHANGELOG.md lists what each version changed.
export const SDK_VERSION = '1.2.0';

/*
  Usage — construct once, queue files, then start():

    import { CmsTwoSdk } from './sdk.js';

    const uploadManager = new CmsTwoSdk({
      byteark: { formId, formSecret, projectKey },
      cms: {
        baseUrl:  '<cms base url>',
        accessId: '<accessId>',   // public — identifies your key
        secret:   '<secret>',     // signs short-lived appTokens locally; never sent over the wire
      },
      // NOTE: no teamId — it's derived from your key when the SDK exchanges a token.

      // Callback functions (all optional)
      onUploadProgress: (job, progress) => {},   // a video upload has progress ({ percent })
      onUploadCompleted: (job) => {},            // a video's records now exist in Thai PBS Video CMS
      onUploadFailed: (job, error) => {},        // a video failed; the queue continues
      onUploadWarning: (job, error) => {},       // created, but images/tags were not saved (job.error)
      onVideosCreated: (videoIds) => {},         // all queued videos are created in Thai PBS Video CMS (their ids)
    });

    uploadManager.addUploadJobs(fileList);       // FileList, or [{ file, title, shortDescription, tags, … }]
    const [job] = await uploadManager.start();   // resolves when the queue is drained

  Then poll until a video is playable (a webhook flips its status while it processes):

    const video = await uploadManager.getVideoById(job.video.id);
    // video.mediaVideo.mediaVideoStatus: 'pending' → 'processing' → 'completed'
    // video.mediaVideo.embeddedUrl: player URL once completed

  Single-file shortcut — upload() returns an awaitable job handle:

    const myVideo = uploadManager.upload(file, { title: 'My video' });
    myVideo.onProgress((pct) => console.log(pct + '%'));
    const { video } = await myVideo;             // Thai PBS Video CMS video record created
    const ready = await myVideo.whenReady();     // playable (ready.mediaVideo.embeddedUrl)

  Audio — same handle, uploaded with the podcast project's ByteArk form credentials:

    const sdk = new CmsTwoSdk({ byteark, bytearkAudio: { formId, formSecret, projectKey }, cms });
    const episode = sdk.uploadAudio(file, { title: 'Episode 1', programId });
    const { audio, warning } = await episode;
    const ready = await episode.whenReady();     // ready.mediaAudio.mediaVideoStatus === 'completed'

  `file` is a File object (from an <input type="file"> or drag-and-drop) — browsers can't
  read filesystem paths.

  How auth works (ByteArk-style, so nothing dangerous is ever on the wire):
    - Your `secret` stays in the browser and is used ONLY to sign a short-lived appToken locally.
    - The SDK POSTs that appToken to /api/v1/upload-tokens and gets back a 5-min accessToken
      (+ your team). Only tokens ever cross the network — never the raw `secret`.
    - The accessToken is sent in the `x-upload-token` header on the two write calls (a custom
      header, not Authorization, so the API gateway doesn't intercept it), cached, and re-minted
      automatically when it expires (or on a 401). Reads send it too: the CMS hides an
      unpublished video (every new upload starts as a draft) from a caller without one.
*/

// ════════════════════════════════════════════════════════════════════════════════════
//  CmsTwoSdk — construct with your credentials, queue files, then start()
// ════════════════════════════════════════════════════════════════════════════════════
export class CmsTwoSdk {
  constructor({
    byteark,                     // { formId, formSecret, projectKey }
    bytearkAudio,                // the podcast ByteArk project's { formId, formSecret, projectKey }; uploadAudio needs it
    cms,                         // { baseUrl, accessId, secret, log? }
    // Callback functions (all optional)
    onUploadProgress,            // (job, progress) — progress: { percent }
    onUploadCompleted,           // (job) — this job's media + video records exist in Thai PBS Video CMS
    onUploadFailed,              // (job, error) — this job failed; the queue continues
    onUploadWarning,             // (job, error) — the video exists but its images/tags were not saved
    onVideosCreated,             // (videoIds) — Thai PBS Video CMS video ids, after start() drains the queue
    onStatus,                    // (job, phase) — 'uploading' | 'creating-media' | 'creating-video' | 'attaching-images'
  }) {
    this.byteark = byteark;
    this.bytearkAudio = bytearkAudio;
    // One context per SDK instance, so the exchanged accessToken + teamId are cached across calls.
    this.cms = makeCmsContext(cms);
    this.callbacks = { onUploadProgress, onUploadCompleted, onUploadFailed, onUploadWarning, onVideosCreated, onStatus };
    this.jobQueue = [];
  }

  // Queue files for upload. Accepts a FileList / File[], or objects of { file } plus any video
  // metadata (title, shortDescription, longDescription, tags, programId, categoryId, firstAiredAt,
  // publishStatus, publishedAt, images, seoTitle, … — see the docs). `description` is the legacy
  // name for shortDescription. Returns the created jobs; call start().
  addUploadJobs(files) {
    const jobs = Array.from(files, (f) => (f instanceof File ? { file: f } : f))
      .map(({ file, ...meta }) => {
        assertPublishable(meta);  // fail here, not after the file has gone up
        assertTags(meta.tags);
        return {
          ...meta,
          file,
          name: file.name,
          title: meta.title || file.name,
          status: 'pending',      // pending → uploading → creating-media → creating-video → completed | failed
          progress: { percent: 0 },
          media: null, video: null,
        };
      });
    this.jobQueue.push(...jobs);
    return jobs;
  }

  getJobQueue() { return this.jobQueue; }

  // Process every pending job in the queue; resolves when all are completed or failed.
  // A failed job fires onUploadFailed and the queue moves on — start() itself doesn't throw.
  async start() {
    if (this.running) return this.running;
    this.running = (async () => {
      const cb = this.callbacks;
      const cms = this.cms;
      const createdVideoIds = [];
      let job;
      // ponytail: serial queue — one upload at a time; add concurrency if throughput matters.
      while ((job = this.jobQueue.find((j) => j.status === 'pending'))) {
        try {
          // Validate the credential FIRST — mint (or reuse a cached) accessToken before
          // touching ByteArk, so a bad accessId/secret fails here and never leaves an
          // orphaned video in the stream. Cached across jobs; re-minted later if it expires
          // during a long upload (authedWrite re-mints on expiry / retries once on 401).
          await getAuth(cms);

          job.status = 'uploading'; cb.onStatus?.(job, 'uploading');
          // videoKey is the raw ByteArk key — kept internal; the dev works with job.video / job.media.
          const videoKey = await uploadToByteArkStream(this.byteark, job.file, { title: job.title }, (pct) => {
            job.progress = { percent: pct };
            cb.onUploadProgress?.(job, job.progress);
          });

          job.status = 'creating-media'; cb.onStatus?.(job, 'creating-media');
          job.media = await createMediaVideo(cms, { videoKey, file: job.file });

          job.status = 'creating-video'; cb.onStatus?.(job, 'creating-video');
          // Everything on the job that isn't upload bookkeeping is video metadata.
          const { file, name, status, progress, media, video, description, images, tags, ...meta } = job;
          job.video = await createVideo(cms, { ...meta, media: job.media, tagline: description });
          const details = await attachDetails(job.video, { images, tags }, (phase) => cb.onStatus?.(job, phase), (id, patch) => updateVideo(cms, id, patch));
          job.video = details.record;

          job.status = 'completed';
          createdVideoIds.push(job.video.id);
          if (details.warning) job.error = details.warning;
          cb.onUploadCompleted?.(job);
          if (details.warning) cb.onUploadWarning?.(job, details.warning);
        } catch (error) {
          job.status = 'failed';
          cb.onUploadFailed?.(job, error);
        }
      }
      if (createdVideoIds.length) cb.onVideosCreated?.(createdVideoIds);
      return this.jobQueue;
    })();
    try { return await this.running; } finally { this.running = null; }
  }

  // Starts the upload and returns a job handle: attach .onProgress/.onStatus, await it for the
  // created records ({ media, video, warning? }), or await .whenReady() for the playable video.
  upload(file, meta = {}) {
    return jobHandle(
      (onProgress, onStatus) => uploadVideo({ ...meta, file, title: meta.title || file.name, byteark: this.byteark, cms: this.cms, onProgress, onStatus }),
      { label: 'Video', idOf: ({ video }) => video.id, read: (id) => getVideoById(this.cms, id), statusOf: (v) => v.mediaVideo?.mediaVideoStatus },
    );
  }

  // Upload an audio file and create its audio record; the same handle as upload(). Await it for
  // { audio, warning? }, or .whenReady() for the processed audio. Takes the same metadata as a video.
  uploadAudio(file, meta = {}) {
    return jobHandle(
      (onProgress, onStatus) => uploadAudio({ ...meta, file, byteark: this.bytearkAudio, cms: this.cms, onProgress, onStatus }),
      { label: 'Audio', idOf: ({ audio }) => audio.id, read: (id) => getAudioById(this.cms, id), statusOf: (a) => a.mediaAudio?.mediaVideoStatus },
    );
  }

  getAudioById(audioId) {
    return getAudioById(this.cms, audioId);
  }

  // Same options and answer as listVideos().
  listAudios(options = {}) {
    return listAudios(this.cms, options);
  }

  // Same patch as updateVideo().
  updateAudio(audioId, patch = {}) {
    return updateAudio(this.cms, audioId, patch);
  }

  // Look up a video by its id. mediaVideo.mediaVideoStatus tells you if it's playable yet.
  getVideoById(videoId) {
    return getVideoById(this.cms, videoId);
  }

  // List this key's team's programs (for linking a video to a program). The team is derived
  // from your key (via the token exchange), so you don't pass a teamId.
  listPrograms() {
    return listPrograms(this.cms);
  }

  // Search/list videos, scoped to your key's team(s). Cursor-paginated — pass nextToken/prevToken
  // from a previous result to page. `options`: { q, sortBy, limit, nextToken, prevToken, ...filters }.
  // Returns { data, nextToken, prevToken, hasNextPage, hasPrevPage }.
  listVideos(options = {}) {
    return listVideos(this.cms, options);
  }

  // List one term field's selectable terms, e.g. listVideoTerms('video-category') → the 5
  // categories as [{ id, slugCode, label }]. `id` is the termId to pass as categoryId.
  listVideoTerms(fieldName, options = {}) {
    return listVideoTerms(this.cms, fieldName, options);
  }

  // Upload an image into the team's media library; hand the result to upload()/updateVideo() as
  // `images: [image]`. options.useFor picks where it shows (IMAGE_USE_FOR; default the cover).
  uploadImage(file, options = {}) {
    return uploadImage(this.cms, file, options);
  }

  // Search the tag vocabulary by label. Returns { data: [{ id, slugCode, label }], nextToken,
  // prevToken, hasNextPage, hasPrevPage }; pass a cursor back in `options` to page.
  searchTags(q, options = {}) {
    return searchTags(this.cms, q, options);
  }

  // Update a video's fields: fetches the current record and PUTs it back with your overrides, so
  // unspecified fields are preserved and '' clears one. See updateVideo() for what the patch takes.
  updateVideo(videoId, patch = {}) {
    return updateVideo(this.cms, videoId, patch);
  }
}

// ── the underlying one-shot function (CmsTwoSdk.upload wraps this) ───────────────────
export async function uploadVideo({
  file, title, description, images, tags,
  byteark,                     // { formId, formSecret, projectKey }
  cms: cmsOptions,             // { baseUrl, accessId, secret, log? }  — or an already-built context
  onProgress = () => {},
  onStatus = () => {},
  ...meta                      // any other video metadata createVideo takes
}) {
  // Accept either raw options or a prepared context (CmsTwoSdk passes its cached context).
  const cms = cmsOptions && cmsOptions.__cmsContext ? cmsOptions : makeCmsContext(cmsOptions);

  // 0) validate the credential and the metadata first — both BEFORE the ByteArk upload, so a bad
  // accessId/secret or a half-specified publish never leaves an orphaned video in the stream.
  assertPublishable(meta);
  assertTags(tags);
  await getAuth(cms);

  // 1) upload the file to the media service (videoKey is the raw ByteArk key — used only internally)
  onStatus('uploading');
  const videoKey = await uploadToByteArkStream(byteark, file, { title }, onProgress);

  // 2) register the file in the Thai PBS Video CMS media library (webhook updates this record)
  onStatus('creating-media');
  const media = await createMediaVideo(cms, { videoKey, file });

  // 3) create the Video record with the metadata (title / description / program / …)
  onStatus('creating-video');
  const created = await createVideo(cms, { ...meta, media, title, tagline: description });

  // 4) images and tag labels can't ride along on a create, so they follow in an update
  const { record: video, warning } = await attachDetails(created, { images, tags }, onStatus, (id, patch) => updateVideo(cms, id, patch));

  onStatus('done');
  return { media, video, ...(warning ? { warning } : {}) };
}

// The record already exists when this runs, so a rejected image or tag comes back as a warning
// instead of failing the upload: retrying is an update with the same { images, tags }, never a
// second file upload. A 401, 403 or 5xx is a key or server problem the caller must see, so it fails
// the upload, carrying the created record (error.video / error.audio) for that same retry.
async function attachDetails(record, { images, tags }, onStatus, update, kind = 'video') {
  if (!images?.length && !tags?.length) return { record };
  onStatus('attaching-images');
  try {
    return { record: await update(record.id, { images, tags }) };
  } catch (e) {
    if (e.status === 401 || e.status === 403 || e.status >= 500) throw Object.assign(e, { [kind]: record });
    return { record, warning: e };
  }
}

// The audio counterpart of uploadVideo, following the CMS's own audio upload. `byteark` must be
// the podcast project's form: the CMS takes processing updates for audio from that project only,
// so audio uploaded anywhere else stays 'processing'. Statuses: 'uploading' → 'creating-audio' →
// 'attaching-source' → 'attaching-images' → 'done'. Resolves with { audio, warning? }.
export async function uploadAudio({
  file, title, description, images, tags,
  byteark,
  cms: cmsOptions,
  onProgress = () => {},
  onStatus = () => {},
  ...meta
}) {
  const cms = cmsOptions && cmsOptions.__cmsContext ? cmsOptions : makeCmsContext(cmsOptions);
  if (!byteark?.formId) throw sdkError('byteark', 'uploadAudio needs bytearkAudio: the podcast ByteArk project\'s formId / formSecret / projectKey.');
  assertPublishable(meta);
  assertTags(tags);
  await getAuth(cms);

  // Asked before ByteArk: a CMS that refuses the upload URL (an upload-bot role without audio, say)
  // refuses the create too, so stop before the file goes anywhere.
  const target = await requestAudioSourceUrl(cms, file);
  // The PUT runs beside the ByteArk upload. Settled into a value so a failure never goes unhandled.
  const stopCopy = new AbortController();
  const source = target
    ? putAudioSource(target, file, stopCopy.signal).then(() => ({ sourceKey: target.sourceKey }), (error) => ({ error }))
    : Promise.resolve({});
  // Without an audio record there is nothing to attach the copy to, so stop sending it.
  const stopOnError = (e) => { stopCopy.abort(); throw e; };

  onStatus('uploading');
  const key = await uploadToByteArkStream(byteark, file, { title: title || file.name, credentials: 'bytearkAudio' }, onProgress)
    .catch(stopOnError);

  onStatus('creating-audio');
  const created = await createAudio(cms, { ...meta, key, file, title, tagline: description }).catch(stopOnError);

  onStatus('attaching-source');
  const sourceWarning = await attachAudioSource(cms, created.id, await source);

  const { record: audio, warning: detailsWarning } = await attachDetails(created, { images, tags }, onStatus, (id, patch) => updateAudio(cms, id, patch), 'audio');

  onStatus('done');
  const warnings = [sourceWarning, detailsWarning].filter(Boolean);
  if (!warnings.length) return { audio };
  return { audio, warning: warnings.length === 1 ? warnings[0] : new AggregateError(warnings, warnings.map((w) => w.message).join(' / ')) };
}

// The awaitable handle upload() and uploadAudio() return. `run(onProgress, onStatus)` does the work;
// whenReady() polls `read(idOf(result))` until `statusOf(record)` is 'completed'.
function jobHandle(run, { label, idOf, read, statusOf }) {
  const listeners = { progress: [], status: [] };
  // Start on a microtask so listeners attached right after this call still see every event.
  const done = Promise.resolve().then(() => run(
    (pct) => listeners.progress.forEach((fn) => fn(pct)),
    (phase) => listeners.status.forEach((fn) => fn(phase)),
  ));
  return {
    onProgress(fn) { listeners.progress.push(fn); return this; },
    onStatus(fn) { listeners.status.push(fn); return this; },
    then: (...a) => done.then(...a),
    catch: (...a) => done.catch(...a),
    finally: (...a) => done.finally(...a),
    // Rejects on a failed read, a failed transcode, or after timeoutMs, so it never polls forever.
    async whenReady({ intervalMs = 5000, timeoutMs = 2 * 60 * 60 * 1000 } = {}) {
      const id = idOf(await done);
      const deadline = Date.now() + timeoutMs;
      let status, misses = 0;
      while (true) {
        try {
          const record = await read(id);
          misses = 0;
          status = statusOf(record);
          if (status === 'completed') return record;
        } catch (e) {
          // A 4xx will not fix itself, except a timeout or rate limit. A 5xx or an error with no
          // status (no connection) may pass during a long transcode, so allow three in a row.
          if (!isRetryable(e) || ++misses >= 3) throw e;
        }
        if (status === 'failed') throw sdkError('cms', label + ' ' + id + ' failed to process.');
        if (Date.now() >= deadline) {
          const waited = timeoutMs < 60000 ? Math.round(timeoutMs / 1000) + ' s' : Math.round(timeoutMs / 60000) + ' min';
          throw sdkError('cms', label + ' ' + id + ' is ' + (status ? 'still ' + status : 'not ready') + ' after ' + waited + '; call whenReady() again to keep waiting.');
        }
        await new Promise((r) => setTimeout(r, intervalMs));
      }
    },
  };
}

// ════════════════════════════════════════════════════════════════════════════════════
//  Auth — sign an appToken locally, exchange it for a short-lived accessToken, cache it
// ════════════════════════════════════════════════════════════════════════════════════

// Build the context every Thai PBS Video CMS call uses. Holds the credentials + a token cache.
export function makeCmsContext({ baseUrl, accessId, secret, log }) {
  return {
    __cmsContext: true,
    baseUrl: baseUrl.replace(/\/$/, ''),
    accessId,
    secret,
    log,
    _auth: null,                 // { accessToken, teamId, expiresAtMs } — populated by getAuth()
  };
}

function base64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Sign a short-lived appToken (HS256) with the key's secret — entirely in the browser, using
// WebCrypto. The raw secret is used to sign but never leaves the page.
async function signAppToken(secret) {
  const enc = new TextEncoder();
  const now = Math.floor(Date.now() / 1000);
  const segment = (obj) => base64url(enc.encode(JSON.stringify(obj)));
  // Backdate iat and use a 5-min window so a skewed client clock (vs the server's) doesn't
  // reject the token on arrival. ponytail: fixed ±clock tolerance; the accessToken it mints is
  // itself only 5 min, so a wider appToken changes nothing security-wise.
  const data = segment({ alg: 'HS256', typ: 'JWT' }) + '.' + segment({ typ: 'app', iat: now - 60, exp: now + 300 });
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return data + '.' + base64url(new Uint8Array(sig));
}

// Tag SDK errors with which credential set / step failed, so callers (and the demo log) can tell
// an Upload-credential problem (ByteArk: formId/formSecret/projectKey) from a CMS-Two-credential
// problem (cms.accessId/secret). `error.source` is 'byteark' | 'cms'.
// A valid key still gets 403 on audio until CMS-Two gives the upload-bot role audio rights, so a
// 403 there points at the server first, not at the key.
const audio403Hint = (status, path) => (status === 403 && path.startsWith('/audios')
  ? ' — CMS-Two may not let upload keys use audio yet: it needs cms-two !772 and `migration:patch-upload-bot-role` run on that environment. If both are done, check your upload key (cms.accessId / cms.secret).'
  : null);

const isRetryable = (e) => e.status === undefined || e.status >= 500 || e.status === 408 || e.status === 429;

function sdkError(source, message, cause) {
  const e = new Error(message);
  e.source = source;
  if (cause !== undefined) e.cause = cause;
  return e;
}

// Return a valid { accessToken, teamId }, minting a fresh one via the exchange when the cache is
// empty, near expiry, or force-refreshed (after a 401). Only tokens cross the network.
// A failure here is a CMS-Two credential problem (cms.accessId / cms.secret) — NOT ByteArk.
async function getAuth(cms, force = false) {
  if (!force && cms._auth && cms._auth.expiresAtMs - 10000 > Date.now()) return cms._auth;
  const appToken = await signAppToken(cms.secret);
  cms.log?.('POST /api/v1/upload-tokens →');
  const res = await fetch(cms.baseUrl + '/api/v1/upload-tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accessId: cms.accessId, appToken }),
  });
  const json = await res.json().catch(() => ({}));
  cms.log?.('  ' + res.status + ':'); cms.log?.({ ...json, accessToken: json.accessToken ? '(token)' : undefined });
  if (!res.ok) {
    const detail = json.message || ('HTTP ' + res.status);
    // 401 = the key itself was rejected (bad/revoked accessId, or appToken signed with the wrong secret).
    const hint = res.status === 401
      ? ' — check your CMS-Two upload key (cms.accessId / cms.secret).'
      : '';
    throw Object.assign(sdkError('cms', 'CMS-Two rejected the upload key: ' + detail + hint), { status: res.status });
  }
  cms._auth = { accessToken: json.accessToken, teamId: json.teamId, expiresAtMs: Date.parse(json.expiresAt) };
  return cms._auth;
}

// ── ByteArk Stream ──────────────────────────────────────────────────────────────────
// The media service endpoint is fixed — callers never need to set it.
const BYTEARK_STREAM_ENDPOINT = 'https://stream.byteark.com';

// ByteArk's uploader 1.3.5 never calls onUploadFailed (its failure handler returns early when one
// is set), and when it cannot create the ByteArk object it resolves addUploadJobs with nothing
// queued. So failures are read from its job queue instead: a job marked failed, or one whose bytes
// have not moved for STALLED_UPLOAD_MS.
const WATCH_INTERVAL_MS = 2000;
// Longer than the tus client's own retry schedule (~160 s), so only a connection that hangs
// without erroring counts as stalled.
const STALLED_UPLOAD_MS = 5 * 60_000;

// Upload the file, resolve with its videoKey. `config` = { formId, formSecret, projectKey };
// `credentials` is the option they came from, named in the error when ByteArk refuses them.
export function uploadToByteArkStream(config, file, { title, credentials = 'byteark' }, onProgress) {
  const what = (credentials === 'bytearkAudio' ? 'Audio' : 'Video') + ' upload to ByteArk ';
  // A transfer that fails or stalls after ByteArk accepted the upload is the connection, not the credentials.
  const stopped = (why) => sdkError('byteark', what + why + '. Check the connection and try again.');
  return new Promise((resolve, reject) => {
    let watch;
    const finish = (settle, value) => { clearInterval(watch); settle(value); };
    const manager = new VideoUploadManager({
      serviceName: 'byteark.stream',
      serviceEndpoint: BYTEARK_STREAM_ENDPOINT,
      formId: config.formId,
      formSecret: config.formSecret,
      projectKey: config.projectKey,
      onUploadProgress: (_job, p) => onProgress(p?.percent ?? 0),
      onUploadCompleted: (job) => finish(resolve, job.uploadId),   // uploadId is the ByteArk video key
      onUploadFailed: (_job, err) => finish(reject, bytearkError(what, credentials, err)),
    });

    let last = { bytes: -1, at: Date.now() };
    const check = () => {
      const [job] = manager.getJobQueue();
      if (job.status === 'failed') return finish(reject, stopped('failed partway'));
      // The queue can say completed before the callback runs; either one settles the upload.
      if (job.status === 'completed') return finish(resolve, job.uploadId);
      const { bytesUploaded = 0, bytesTotal = 0 } = job.progress ?? {};
      if (bytesUploaded !== last.bytes) { last = { bytes: bytesUploaded, at: Date.now() }; return; }
      // Every byte is sent: cancelling now would delete an upload ByteArk may already have.
      if (bytesTotal > 0 && bytesUploaded >= bytesTotal) return;
      if (Date.now() - last.at < STALLED_UPLOAD_MS) return;
      Promise.resolve().then(() => manager.cancelUploadById(job.uploadId)).catch(() => {});
      finish(reject, stopped('stopped: no upload progress for ' + STALLED_UPLOAD_MS / 60_000 + ' minutes'));
    };

    // await addUploadJobs (it creates the video object) before start().
    // videoMetadata only takes { tags, title } — ByteArk rejects other fields.
    manager
      .addUploadJobs([{ file, videoMetadata: { title, tags: [{ name: file.name }] } }])
      .then(() => {
        if (!manager.getJobQueue().length) throw new Error('ByteArk did not create the upload');
        watch = setInterval(check, WATCH_INTERVAL_MS);
        return manager.start();
      })
      .catch((err) => finish(reject, bytearkError(what, credentials, err)));
  });
}

// ByteArk refusing the upload points at the Upload credentials, never the CMS-Two key.
function bytearkError(what, credentials, err) {
  const detail = err?.message || (typeof err === 'string' ? err : JSON.stringify(err));
  return sdkError(
    'byteark',
    what + 'failed — check your Upload credentials (' + credentials + '.formId / formSecret / projectKey): ' + detail,
    err,
  );
}

// ── Thai PBS Video CMS ─────────────────────────────────────────────────────────────────────────
// Every call takes `cms` (see makeCmsContext).

// Authenticated write (POST/PUT): attaches the accessToken (x-upload-token header) and builds the
// body via `makeBody(teamId)` (teamId from the token exchange). On a 401 we re-mint once and retry.
async function authedWrite(cms, method, path, makeBody) {
  const send = async (auth) => {
    cms.log?.(method + ' /api/v1' + path + ' →');
    const body = makeBody(auth.teamId);
    cms.log?.(body);
    const isForm = body instanceof FormData;   // image uploads go up as multipart
    return fetch(cms.baseUrl + '/api/v1' + path, {
      method,
      // Custom header (not Authorization) so the API gateway doesn't intercept it as a
      // Zitadel bearer before it reaches the CMS. FormData sets its own content-type.
      headers: { ...(isForm ? {} : { 'content-type': 'application/json' }), 'x-upload-token': auth.accessToken },
      body: isForm ? body : JSON.stringify(body),
    });
  };

  let auth = await getAuth(cms);
  let res = await send(auth);
  if (res.status === 401) {                    // token expired/revoked mid-flight — re-mint once
    auth = await getAuth(cms, true);
    res = await send(auth);
  }
  const json = await res.json().catch(() => ({}));
  cms.log?.('  ' + res.status + ':'); cms.log?.(json);
  if (!res.ok) {
    const detail = json.message || json.errorMessage || ('HTTP ' + res.status);
    // 401/403 here point back at the upload key (expired/revoked, or lacks scope for this team).
    const hint = audio403Hint(res.status, path) ?? ((res.status === 401 || res.status === 403)
      ? ' — check your CMS-Two upload key (cms.accessId / cms.secret).'
      : '');
    throw Object.assign(sdkError('cms', 'CMS-Two ' + method + ' ' + path + ' failed: ' + detail + hint), { status: res.status });
  }
  return json;
}

// Authenticated GET: attaches the accessToken (x-upload-token) so the API scopes the result to the
// key's readable team(s). Re-mints the token once on a 401, mirroring authedWrite.
async function authedGet(cms, path) {
  const send = (auth) => {
    cms.log?.('GET /api/v1' + path + ' →');
    return fetch(cms.baseUrl + '/api/v1' + path, { headers: { 'x-upload-token': auth.accessToken } })
      .catch((e) => { throw sdkError('cms', 'CMS-Two ' + path + ' could not be reached: ' + e.message, e); });
  };

  let auth = await getAuth(cms);
  let res = await send(auth);
  if (res.status === 401) { auth = await getAuth(cms, true); res = await send(auth); }
  const json = await res.json().catch(() => ({}));
  cms.log?.('  ' + res.status + ':'); cms.log?.(json);
  if (!res.ok) {
    const detail = json.message || json.errorMessage || ('HTTP ' + res.status);
    const hint = audio403Hint(res.status, path) ?? (res.status === 401 ? ' — check your CMS-Two upload key (cms.accessId / cms.secret).'
      : res.status === 403 ? ' — check your CMS-Two upload key (cms.accessId / cms.secret); a key reads only its own team\'s videos.'
      : '');
    throw Object.assign(sdkError('cms', 'CMS-Two ' + path + ' failed: ' + detail + hint), { status: res.status });
  }
  return json;
}

// Register the file in the media library. Creates a media-video keyed by the ByteArk
// videoKey; ByteArk's webhook later finds it by that key and updates mediaVideoStatus.
export async function createMediaVideo(cms, { videoKey, file }) {
  const json = await authedWrite(cms, 'POST', '/media/files', (teamId) => ({
    type: 'video',
    videos: [{
      teamId,
      type: 'video',
      filename: file.name,
      parentFolderId: null,
      key: videoKey,
      sourceType: 'stream',
      durationSeconds: 0,
      mediaVideoStatus: 'pending',
      mediaVideoAvailabledAt: null,
      mp4MediaStatus: 'unknown',
      mp4MediaAvailabledAt: null,
    }],
  }));
  return json.videos[0];
}

// Create the Video record from that media-video. The video item is the media's data
// + metaInfo; passing media.id links the two (so the webhook's status also reaches the video).
// `categoryId` is a video-category termId; the create endpoint takes terms as internalRelatedTerms
// (it ignores metaInfo.termIds), so it goes in with the same request. The create body can't carry
// images (it always stores images: []) or tag labels (internalRelatedTerms takes termIds only), so
// callers attach those with updateVideo.
export async function createVideo(cms, { media, categoryId, ...meta }) {
  const json = await authedWrite(cms, 'POST', '/videos', (teamId) => ({
    teamId,
    videos: [{
      id: media.id,
      teamId,
      type: 'video',
      sourceType: 'stream',
      key: media.key,
      externalId: media.key,
      filename: media.filename,
      originalFilename: media.originalFilename || media.filename,
      useFor: 'video',
      parentFolderId: null,
      coverImageUrl: media.coverImageUrl ?? null,
      usedIn: [],
      durationSeconds: media.durationSeconds,
      mediaVideoStatus: media.mediaVideoStatus,
      mediaVideoAvailabledAt: media.mediaVideoAvailabledAt ?? null,
      mp4MediaStatus: media.mp4MediaStatus,
      mp4MediaAvailabledAt: media.mp4MediaAvailabledAt ?? null,
      createdAt: media.createdAt,
      updatedAt: media.updatedAt,
      metaInfo: toMetaInfo(meta),
      ...(categoryId ? { internalRelatedTerms: [{ key: CATEGORY_FIELD, docId: categoryId }] } : {}),
    }],
  }));
  return json.videos[0];
}

// The create body's metaInfo, shared by video and audio. Anything not named here (firstAiredAt,
// seoTitle, …) passes through; the CMS reads it from metaInfo.
const toMetaInfo = ({ shortDescription, longDescription, tagline, programId, publishStatus, publishedAt, ...meta }) => ({
  ...meta,
  tagline: shortDescription ?? tagline,
  ...(longDescription !== undefined ? { description: longDescription } : {}),
  programId: programId || null,
  ...publishFields(publishStatus, publishedAt),
});

// Create the Audio record. Audio has no separate media-library record, so the embedded media id
// is minted here; ByteArk's processing updates find the audio by `key`. Title defaults on the CMS
// side to the file name without its extension. Same metaInfo and categoryId handling as createVideo.
export async function createAudio(cms, { key, file, categoryId, ...meta }) {
  const now = new Date().toISOString();
  const json = await authedWrite(cms, 'POST', '/audios', (teamId) => ({
    teamId,
    audios: [{
      id: objectIdHex(),
      teamId,
      filename: file.name,
      originalFilename: file.name,
      parentFolderId: null,
      key,
      sourceType: 'stream',
      externalId: null,
      durationSeconds: 0,                        // ByteArk's processing update fills in the real one
      mediaVideoStatus: 'processing',
      mediaVideoAvailabledAt: null,
      coverImageUrl: null,
      mp4MediaStatus: 'unknown',
      mp4MediaAvailabledAt: null,
      useFor: 'main',
      createdAt: now,
      updatedAt: now,
      metaInfo: toMetaInfo(meta),
      ...(categoryId ? { internalRelatedTerms: [{ key: CATEGORY_FIELD, docId: categoryId }] } : {}),
    }],
  }));
  return json.audios[0];
}

// The CMS reads embedded media ids as Mongo ObjectIds: 4 bytes of seconds, then 8 random bytes.
const objectIdHex = () => Math.floor(Date.now() / 1000).toString(16).padStart(8, '0')
  + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');

// A podcast RSS enclosure can carry MP3 or M4A only. Other formats still upload and play in the
// CMS, but stay out of the feed. The extension decides when the browser's type is missing or
// unusual (some report MP3 as audio/mp3).
const ENCLOSURE_TYPES = ['audio/mpeg', 'audio/mp4', 'audio/x-m4a'];
const ENCLOSURE_TYPE_BY_EXTENSION = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4' };
const enclosureType = (file) => (ENCLOSURE_TYPES.includes(file.type)
  ? file.type
  : ENCLOSURE_TYPE_BY_EXTENSION[file.name.slice(file.name.lastIndexOf('.')).toLowerCase()] ?? null);

// A copy of the file for the RSS enclosure: ask the CMS for an upload URL, then PUT the file there.
// Resolves with { sourceKey, uploadUrl, contentType }, or null for a format the feed cannot carry.
async function requestAudioSourceUrl(cms, file) {
  const contentType = enclosureType(file);
  if (!contentType) return null;
  const { sourceKey, uploadUrl } = await authedWrite(cms, 'POST', '/audios/source-upload-url', (teamId) => ({ teamId, contentType }));
  return { sourceKey, uploadUrl, contentType };
}

async function putAudioSource({ uploadUrl, contentType }, file, signal) {
  // Plain fetch with only the content type: the URL is presigned, and other headers break its signature.
  const res = await fetch(uploadUrl, { method: 'PUT', body: file, headers: { 'content-type': contentType }, signal });
  if (!res.ok) throw sdkError('cms', 'storing the source copy failed: HTTP ' + res.status);
}

// Point the audio's RSS enclosure at the stored copy. Returns a warning (an Error) or null: the
// audio exists and plays either way, it only stays out of the feed.
async function attachAudioSource(cms, audioId, { sourceKey, error }) {
  if (!error && !sourceKey) return null;
  try {
    if (error) throw error;
    const { attached } = await authedWrite(cms, 'POST', '/audios/' + audioId + '/source', () => ({ sourceKey }));
    if (!attached) throw new Error('the CMS did not attach it');
    return null;
  } catch (e) {
    return sdkError('cms', 'Audio ' + audioId + ' was created, but its source copy was not stored, so it will not appear in the podcast RSS feed: ' + e.message, e);
  }
}

// Where the CMS shows a video image: the 16:9 cover, the clean 16:9 cover, and the social-share
// image in the SEO tab. Values are the CMS's own useFor names.
export const IMAGE_USE_FOR = { cover: 'display', cleanCover: 'general-cover', social: 'opengraph-image' };

// Upload an image to the team's media library (multipart POST /media/files — the same endpoint and
// permission as the video media). Hand the result to createVideo/updateVideo as `images: [image]`.
export async function uploadImage(cms, file, { parentFolderId = '', useFor = IMAGE_USE_FOR.cover } = {}) {
  const record = await authedWrite(cms, 'POST', '/media/files', (teamId) => {
    const form = new FormData();
    form.append('type', 'image');
    form.append('teamId', teamId);
    // Required by the multipart schema even at the library root — empty coerces to null there.
    form.append('parentFolderId', parentFolderId);
    form.append('file', file, file.name);
    return form;
  });
  return { ...record, useFor };
}

// Look up a video by its id (poll until video.mediaVideo.mediaVideoStatus is 'completed').
// Sends the token: without one the CMS answers 404 for any video that is not published yet.
// Throws on a non-OK answer, so callers never mistake an error body for a video.
export function getVideoById(cms, videoId) {
  return authedGet(cms, '/videos/' + videoId);
}

// Same as getVideoById; the processing status is under audio.mediaAudio.mediaVideoStatus.
export function getAudioById(cms, audioId) {
  return authedGet(cms, '/audios/' + audioId);
}

// Update an existing video. The CMS update is a full PUT, so we fetch the current video, override
// the fields you pass and send the whole record back — everything else is preserved. The patch
// takes anything the CMS video body holds (title, programId, firstAiredAt, seoTitle, …) plus the
// ones the SDK translates: shortDescription/longDescription, categoryId (a video-category termId),
// tags (labels or searchTags() results), publishStatus/publishedAt, and images (records from
// uploadImage). Pass '' to clear a field.
export function updateVideo(cms, videoId, patch) {
  return updateRecord(cms, '/videos/' + videoId, patch);
}

// Audio takes the same patch: the CMS stores the same fields under the same names and reuses the
// video field spec for its terms.
export function updateAudio(cms, audioId, patch) {
  return updateRecord(cms, '/audios/' + audioId, patch);
}

async function updateRecord(cms, path, { categoryId, tags, shortDescription, longDescription, publishStatus, publishedAt, images, ...patch } = {}) {
  assertPublishable({ publishStatus, publishedAt });   // before the round-trips, not during them
  assertTags(tags);
  // The two GETs are independent. The spec bridges term names: the update body keys terms
  // by reqBodyFieldName (e.g. "tagIds") but the GET returns them under resBodyFieldName ("tags"),
  // so without it the PUT would clear the terms.
  const [current, termFields] = await Promise.all([authedGet(cms, path), getVideoTermFields(cms)]);
  const termIds = termsToTermIds(current.terms, termFields);
  if (categoryId) termIds[CATEGORY_FIELD] = { value: categoryId, isCreated: true };
  else if (categoryId !== undefined) delete termIds[CATEGORY_FIELD];
  if (tags !== undefined) termIds[tagField(termFields).reqBodyFieldName] = tags.map(toTagInput).filter((t) => t.value);
  if (shortDescription !== undefined) patch.tagline = shortDescription;
  if (longDescription !== undefined) patch.description = longDescription;
  return authedWrite(cms, 'PUT', path, () => ({
    ...current,
    // '' clears a field (the CMS stores null); everything else goes through as given.
    ...Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, v === '' ? null : v])),
    ...publishFields(publishStatus, publishedAt),
    ...(images !== undefined ? { images: mergeImages(current.images, images) } : {}),
    termIds,
  }));
}

// A label goes in as { isCreated: false }: the CMS finds the tag with that label or creates it.
// A term object (from searchTags) goes in by id.
const toTagInput = (tag) => (typeof tag === 'string'
  ? { value: tag.trim(), isCreated: false }
  : { value: tag.id, isCreated: true });

// The tag field is found by its spec key, the tag taxonomy's slug the CMS seeds it with; its
// request name ('tagIds' in the default spec) and taxonomy come from the spec.
const TAG_FIELD_KEY = 'tag';
function tagField(termFields) {
  const field = termFields.find((s) => s.key === TAG_FIELD_KEY);
  if (!field) throw sdkError('cms', 'The CMS video field spec has no tag field.');
  return field;
}

// Passing images replaces only the slots (useFor) they fill, so setting the social image keeps
// the cover an editor chose. An empty list clears every image.
const mergeImages = (current = [], images) => {
  const next = images.map(toEmbeddedImage);
  return next.length ? [...current.filter((i) => !next.some((n) => n.useFor === i.useFor)), ...next] : [];
};

// ponytail: the category is just one term field, hardcoded because it's the only one with a
// first-class option. Anything else goes through termIds directly.
// isCreated:true means "value is an existing termId" — with false the CMS *creates* a new term
// labelled with whatever you sent (apps/server/src/utils/customField.ts).
// The create body keys terms by the spec's `key` and the update body by `reqBodyFieldName`; those
// are equal for video-category but NOT for others (tags: key 'tag', reqBodyFieldName 'tagIds'), so
// this one constant only stands in for both here.
const CATEGORY_FIELD = 'video-category';

// A 'scheduled' video with no publishedAt is a state the CMS accepts and never resolves — it just
// sits there. Checked at the entry points, before anything goes up.
function assertPublishable({ publishStatus, publishedAt } = {}) {
  if (publishStatus === 'scheduled' && !publishedAt) {
    throw sdkError('cms', "publishStatus 'scheduled' needs a publishedAt (when it should go live).");
  }
}

// Checked before the upload: otherwise a bad value only surfaces in the update after the create.
// A tag object without an id would be dropped, and on an update an empty list clears every tag.
function assertTags(tags) {
  if (tags !== undefined && (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string' && !t?.id))) {
    throw sdkError('cms', "tags must be an array of labels or searchTags() results (objects with an id), e.g. ['ข่าว'].");
  }
}

// publishStatus 'draft' | 'published' | 'scheduled'. publishType rides along because the CMS reads
// both. publishedAt is when it goes live: required for 'scheduled'; on an update the CMS fills in
// now for a 'published' without one (and clears it for a draft), but a create stores it as null.
const publishFields = (publishStatus, publishedAt) => {
  assertPublishable({ publishStatus, publishedAt });
  return (publishStatus
    ? { publishStatus, publishType: publishStatus, ...(publishedAt !== undefined ? { publishedAt: publishedAt || null } : {}) }
    : {});
};

// A video's `images` entries are media records; `useFor` says where the CMS shows them.
const toEmbeddedImage = (image) => ({ ...image, type: 'image', useFor: image.useFor || IMAGE_USE_FOR.cover });

// Fetch (and cache) the video's term-field specs. Public endpoint, no token. The *promise* is
// cached, so concurrent first-callers share one request instead of each firing their own.
function getVideoTermFields(cms) {
  cms._videoTermFields ??= publicGet(cms, '/settings/custom-fields?limit=50').then(({ data = [] }) => {
    const videoSpec = data.find((d) => d.type === 'video');
    return (videoSpec?.settings || []).filter((s) => s.type === 'term');
  }).catch((e) => { cms._videoTermFields = null; throw e; });
  return cms._videoTermFields;
}

// GET an endpoint that needs no token (the CMS serves these publicly). Throws on a non-OK answer:
// an empty spec read as data would make updateVideo send the terms back under their response
// names, which the PUT ignores, so it would clear them.
async function publicGet(cms, path) {
  const res = await fetch(cms.baseUrl + '/api/v1' + path)
    .catch((e) => { throw sdkError('cms', 'CMS-Two ' + path + ' could not be reached: ' + e.message, e); });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw sdkError('cms', 'CMS-Two ' + path + ' failed: ' + (json.message || 'HTTP ' + res.status));
  return json;
}

// List the selectable terms of one video term field — e.g. listVideoTerms(cms, 'video-category')
// returns the 5 categories. Public endpoint, no token. Returns [{ id, slugCode, label }] — `id` is
// the termId a video's termIds / internalRelatedTerms takes.
export async function listVideoTerms(cms, fieldName, { limit = 100 } = {}) {
  const field = (await getVideoTermFields(cms)).find((s) => s.reqBodyFieldName === fieldName);
  if (!field) throw sdkError('cms', 'No video term field named ' + fieldName + '.');
  const qs = new URLSearchParams({ taxonomyIds: field.taxonomyId, limit });
  const { data = [] } = await publicGet(cms, '/terms?' + qs);
  // ponytail: one page. Fine for small taxonomies (category = 5); tags go through searchTags.
  return data.map(toTermSummary);
}

const toTermSummary = (t) => ({ id: t.id, slugCode: t.slugCode, label: t.label });

// Search the tag vocabulary by label (GET /terms/search, cursor-paginated). Sends the token, so the
// CMS answers the key's team's tags plus the shared ones. Returns { data: [{ id, slugCode, label }],
// nextToken, prevToken, hasNextPage, hasPrevPage }.
export async function searchTags(cms, q = '', { limit = 20, nextToken, prevToken } = {}) {
  const { taxonomyId } = tagField(await getVideoTermFields(cms));
  const qs = new URLSearchParams({ taxonomyId, limit });
  for (const [k, v] of Object.entries({ q: q.trim(), nextToken, prevToken })) if (v) qs.set(k, v);
  const res = await authedGet(cms, '/terms/search?' + qs);
  return { ...res, data: res.data.map(toTermSummary) };
}

// Convert the GET response's `terms` object (keyed by resBodyFieldName, holding full term objects)
// into the update body's `termIds` (keyed by reqBodyFieldName, holding { value, isCreated } objects).
// Existing terms go back as { value: <termId>, isCreated: true }. Preserves each field's
// single/array shape. Empty terms → {}.
function termsToTermIds(terms, termFields) {
  const toEntry = (t) => ({ value: (t && (t.id ?? t.docId ?? t.value)) ?? t, isCreated: true });
  const out = {};
  for (const [resKey, val] of Object.entries(terms || {})) {
    const reqKey = termFields.find((s) => s.resBodyFieldName === resKey)?.reqBodyFieldName || resKey;
    if (Array.isArray(val)) out[reqKey] = val.map(toEntry);
    else if (val && typeof val === 'object') out[reqKey] = toEntry(val);
  }
  return out;
}

// List the key's team's programs. Sends the x-upload-token (authenticated GET) plus the team's id
// as `teamIds` (plural — the program query's param name), derived from the token exchange. Returns
// the programs array.
export async function listPrograms(cms) {
  const { teamId } = await getAuth(cms);
  const { data = [] } = await authedGet(cms, '/programs?teamIds=' + encodeURIComponent(teamId) + '&limit=100');
  return data;
}

// Search/list videos via Atlas Search (GET /videos/search), scoped to the key's readable team(s)
// (sends the x-upload-token + teamId from the token exchange). Cursor-paginated: pass `nextToken` or
// `prevToken` from a previous response to move a page. `options` also takes q, sortBy, limit, and any
// video filter (programId, publishStatus, mediaStatus, type, …); empty values are dropped.
// Returns { data, nextToken, prevToken, hasNextPage, hasPrevPage }.
export function listVideos(cms, options = {}) {
  return searchRecords(cms, '/videos/search', options);
}

// The audio counterpart of listVideos (GET /audios/search), with the same options and answer.
export function listAudios(cms, options = {}) {
  return searchRecords(cms, '/audios/search', options);
}

async function searchRecords(cms, path, options) {
  const { teamId } = await getAuth(cms);
  const qs = new URLSearchParams();
  qs.set('teamId', teamId);            // scope to the key's team (from the token exchange)
  for (const [k, v] of Object.entries(options)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, v);   // caller can override teamId
  }
  return authedGet(cms, path + '?' + qs.toString());
}
