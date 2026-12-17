// Checks the requests sdk.js builds, against a fake CMS. No network, no dependencies.
// Run: node test/request-shapes.mjs   (Node 24+; exits non-zero on the first broken shape)
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { registerHooks } from 'node:module';

// Node cannot import sdk.js's https: CDN module, so it gets a stand-in whose behaviour each check
// sets through globalThis.fakeUploadManager.
registerHooks({
  resolve: (specifier, context, next) => (specifier.startsWith('https://')
    ? { shortCircuit: true, url: 'data:text/javascript,export class VideoUploadManager { constructor(o) { return globalThis.fakeUploadManager(o); } }' }
    : next(specifier, context)),
});
const { CmsTwoSdk, SDK_VERSION, IMAGE_USE_FOR } = await import('../sdk.js');

const SECRET = 'test-secret';
const TOKEN = 'access-token-1';
const TEAM = 'team-1';

// routes: { 'METHOD /path': (body, url, headers) => [status, json] }. Returns the list of requests made.
function fakeCms(routes) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    const path = u.pathname.replace('/api/v1', '');
    calls.push({ method, path, query: u.searchParams, headers: init.headers || {}, body });
    const handler = {
      'POST /upload-tokens': () => [200, { accessToken: TOKEN, teamId: TEAM, expiresAt: new Date(Date.now() + 300e3).toISOString() }],
      ...routes,
    }[method + ' ' + path];
    const [status, json] = handler ? handler(body, u, init.headers || {}) : [404, { message: 'no route ' + method + ' ' + path }];
    return new Response(JSON.stringify(json), { status });
  };
  return calls;
}

// ByteArk stand-in that "uploads" instantly and reports this key.
let bytearkUploadCount = 0;
const bytearkUploads = (key) => (globalThis.fakeUploadManager = (o) => ({
  addUploadJobs: async () => {},
  start: async () => { bytearkUploadCount++; o.onUploadCompleted({ uploadId: key }); },
}));

const newSdk = (callbacks = {}) => new CmsTwoSdk({
  byteark: { formId: 'f', formSecret: 's', projectKey: 'p' },
  cms: { baseUrl: 'https://cms.test/', accessId: 'acc-1', secret: SECRET },
  ...callbacks,
});
const file = (name = 'clip.mp4', type = 'video/mp4') => new File(['x'], name, { type });

const MEDIA = { id: 'media-1', key: 'bk-1', filename: 'clip.mp4', mediaVideoStatus: 'pending', mp4MediaStatus: 'unknown', durationSeconds: 0 };
// The tag field's request name is deliberately not the default 'tagIds': the SDK must read it from the spec.
const SPEC = { data: [{ type: 'video', settings: [
  { type: 'term', key: 'tag', reqBodyFieldName: 'tagRefs', resBodyFieldName: 'tags', taxonomyId: 'tax-tag' },
  { type: 'term', key: 'video-category', reqBodyFieldName: 'video-category', resBodyFieldName: 'video-category', taxonomyId: 'tax-cat' },
] }] };
const COVER = { id: 'img-cover', type: 'image', useFor: 'display' };
const DRAFT = {
  id: 'media-1', title: 'Old', tagline: 'old short', description: '<p>old long</p>', publishStatus: 'draft', images: [COVER],
  terms: { tags: [{ id: 'tag-1', label: 'news' }], 'video-category': { id: 'cat-1' } }, mediaVideo: { mediaVideoStatus: 'processing' },
};
const updateRoutes = (put = (b) => [200, b]) => ({
  'GET /videos/media-1': () => [200, DRAFT],
  'GET /settings/custom-fields': () => [200, SPEC],
  'PUT /videos/media-1': put,
});
const createRoutes = {
  'POST /media/files': () => [200, { videos: [MEDIA] }],
  'POST /videos': (b) => [200, { videos: [{ ...b.videos[0], id: 'media-1' }] }],
};

const checks = {
  'version is semver'() {
    assert.match(SDK_VERSION, /^\d+\.\d+\.\d+$/);
  },

  async 'token exchange sends a locally signed appToken, never the secret'() {
    const calls = fakeCms({ 'GET /videos/v1': () => [200, DRAFT] });
    await newSdk().getVideoById('v1');
    const { body } = calls.find((c) => c.path === '/upload-tokens');
    assert.equal(body.accessId, 'acc-1');
    assert.ok(!JSON.stringify(calls).includes(SECRET));
    const [h, p, sig] = body.appToken.split('.');
    assert.equal(createHmac('sha256', SECRET).update(h + '.' + p).digest('base64url'), sig);
    assert.equal(JSON.parse(Buffer.from(p, 'base64url')).typ, 'app');
  },

  async 'getVideoById sends the token, so a draft is readable'() {
    const calls = fakeCms({ 'GET /videos/v1': () => [200, DRAFT] });
    assert.equal((await newSdk().getVideoById('v1')).id, 'media-1');
    assert.equal(calls.at(-1).headers['x-upload-token'], TOKEN);
  },

  async 'getVideoById throws on a 404 instead of returning the error body'() {
    fakeCms({ 'GET /videos/v1': () => [404, { message: 'Video v1 not found' }] });
    await assert.rejects(newSdk().getVideoById('v1'), /Video v1 not found/);
  },

  async 'create body: description is the short text, metadata rides in metaInfo'() {
    bytearkUploads('bk-1');
    const calls = fakeCms(createRoutes);
    const sdk = newSdk();
    sdk.addUploadJobs([{ file: file(), title: 'T', description: 'short', programId: 'p1', categoryId: 'cat-1', seoTitle: 'S', publishStatus: 'published' }]);
    const [job] = await sdk.start();
    assert.equal(job.status, 'completed');
    const create = calls.find((c) => c.method === 'POST' && c.path === '/videos');
    assert.equal(create.headers['x-upload-token'], TOKEN);
    assert.equal(create.body.teamId, TEAM);
    const [item] = create.body.videos;
    assert.equal(item.id, MEDIA.id);
    assert.deepEqual(item.internalRelatedTerms, [{ key: 'video-category', docId: 'cat-1' }]);
    assert.deepEqual(
      { title: item.metaInfo.title, tagline: item.metaInfo.tagline, programId: item.metaInfo.programId, seoTitle: item.metaInfo.seoTitle, publishStatus: item.metaInfo.publishStatus, publishType: item.metaInfo.publishType },
      { title: 'T', tagline: 'short', programId: 'p1', seoTitle: 'S', publishStatus: 'published', publishType: 'published' },
    );
  },

  async 'updateVideo reads the draft with the token and keeps its terms'() {
    const calls = fakeCms({
      'GET /videos/v1': () => [200, DRAFT],
      'GET /settings/custom-fields': () => [200, SPEC],
      'PUT /videos/v1': (b) => [200, b],
    });
    await newSdk().updateVideo('v1', { title: 'New', tagline: '' });
    assert.deepEqual(calls.find((c) => c.method === 'PUT').body.images, [COVER]);
    const put = calls.find((c) => c.method === 'PUT');
    assert.equal(calls.find((c) => c.path === '/videos/v1' && c.method === 'GET').headers['x-upload-token'], TOKEN);
    assert.equal(put.headers['x-upload-token'], TOKEN);
    assert.equal(put.body.title, 'New');
    assert.equal(put.body.tagline, null);
    assert.equal(put.body.publishStatus, 'draft');
    assert.deepEqual(put.body.termIds, { tagRefs: [{ value: 'tag-1', isCreated: true }], 'video-category': { value: 'cat-1', isCreated: true } });
  },

  async 'updateVideo stops before the PUT when the field spec cannot be read'() {
    const calls = fakeCms({ 'GET /videos/v1': () => [200, DRAFT], 'GET /settings/custom-fields': () => [500, { message: 'down' }] });
    await assert.rejects(newSdk().updateVideo('v1', { title: 'New' }), /custom-fields\?limit=50 failed: down/);
    assert.ok(!calls.some((c) => c.method === 'PUT'));
  },

  async 'images attach with an update right after the create'() {
    bytearkUploads('bk-1');
    const calls = fakeCms({ ...createRoutes, ...updateRoutes() });
    const sdk = newSdk();
    sdk.addUploadJobs([{ file: file(), images: [{ id: 'img-1', type: 'image' }] }]);
    const [job] = await sdk.start();
    assert.equal(job.status, 'completed');
    assert.deepEqual(calls.find((c) => c.method === 'PUT').body.images.map((i) => [i.id, i.useFor]), [['img-1', 'display']]);
  },

  async 'whenReady rejects on a failed read instead of polling forever'() {
    bytearkUploads('bk-1');
    let reads = 0;
    fakeCms({ ...createRoutes, 'GET /videos/media-1': () => { reads++; return [404, { message: 'Video media-1 not found' }]; } });
    await assert.rejects(newSdk().upload(file()).whenReady({ intervalMs: 1 }), /not found/);
    assert.equal(reads, 1);
  },

  async 'whenReady rejects when the video fails to process'() {
    bytearkUploads('bk-1');
    let reads = 0;
    fakeCms({ ...createRoutes, 'GET /videos/media-1': () => { reads++; return [200, { ...DRAFT, mediaVideo: { mediaVideoStatus: 'failed' } }]; } });
    await assert.rejects(newSdk().upload(file()).whenReady({ intervalMs: 1 }), /failed to process/);
    assert.equal(reads, 1);
  },

  async 'whenReady retries a 408 or 429, and its timeout message never says undefined'() {
    bytearkUploads('bk-1');
    const answers = [[429, {}], [408, {}], [200, { ...DRAFT, mediaVideo: { mediaVideoStatus: 'completed' } }]];
    fakeCms({ ...createRoutes, 'GET /videos/media-1': () => answers.shift() });
    assert.equal((await newSdk().upload(file()).whenReady({ intervalMs: 1 })).mediaVideo.mediaVideoStatus, 'completed');

    bytearkUploads('bk-1');
    fakeCms({ ...createRoutes, 'GET /videos/media-1': () => [503, {}] });
    await assert.rejects(newSdk().upload(file()).whenReady({ intervalMs: 1, timeoutMs: 0 }), /is not ready after 0 s/);
  },

  async 'a 403 read says the key reads only its own team'() {
    fakeCms({ 'GET /videos/v1': () => [403, { message: 'Forbidden' }] });
    await assert.rejects(newSdk().getVideoById('v1'), { status: 403, message: /own team/ });
  },

  async 'an unreachable public read is wrapped like an authed one'() {
    globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
    await assert.rejects(newSdk().listVideoTerms(), { source: 'cms', message: /could not be reached: fetch failed/ });
  },

  async 'whenReady gives up after timeoutMs'() {
    bytearkUploads('bk-1');
    fakeCms({ ...createRoutes, 'GET /videos/media-1': () => [200, DRAFT] });
    await assert.rejects(newSdk().upload(file()).whenReady({ intervalMs: 1, timeoutMs: 0 }), /still processing/);
  },
  async 'a 401 re-mints the token once and resends, for reads and writes'() {
    let mints = 0;
    const calls = fakeCms({
      'POST /upload-tokens': () => [200, { accessToken: 'tok-' + ++mints, teamId: TEAM, expiresAt: new Date(Date.now() + 300e3).toISOString() }],
      'GET /videos/v1': (_b, _u, h) => (h['x-upload-token'] === 'tok-1' ? [401, { message: 'expired' }] : [200, DRAFT]),
      'GET /settings/custom-fields': () => [200, SPEC],
      'PUT /videos/v1': (b, _u, h) => (h['x-upload-token'] === 'tok-2' ? [401, { message: 'expired' }] : [200, b]),
    });
    const sdk = newSdk();
    assert.equal((await sdk.getVideoById('v1')).id, DRAFT.id);
    assert.equal((await sdk.updateVideo('v1', { title: 'New' })).title, 'New');
    assert.deepEqual(
      calls.filter((c) => c.path === '/videos/v1').map((c) => c.method + ' ' + c.headers['x-upload-token']),
      ['GET tok-1', 'GET tok-2', 'GET tok-2', 'PUT tok-2', 'PUT tok-3'],
    );
  },

  async 'a token about to expire is re-minted before the next call, a fresh one is reused'() {
    let mints = 0;
    const calls = fakeCms({
      'POST /upload-tokens': () => [200, { accessToken: 'tok-' + ++mints, teamId: TEAM, expiresAt: new Date(Date.now() + (mints === 1 ? 5e3 : 300e3)).toISOString() }],
      'GET /videos/v1': () => [200, DRAFT],
    });
    const sdk = newSdk();
    for (let i = 0; i < 3; i++) await sdk.getVideoById('v1');
    assert.deepEqual(calls.filter((c) => c.method === 'GET').map((c) => c.headers['x-upload-token']), ['tok-1', 'tok-2', 'tok-2']);
  },

  async 'a failed field-spec read is not cached, a good one is'() {
    let specReads = 0;
    fakeCms({
      'GET /videos/v1': () => [200, DRAFT],
      'GET /settings/custom-fields': () => (++specReads === 1 ? [500, { message: 'down' }] : [200, SPEC]),
      'PUT /videos/v1': (b) => [200, b],
    });
    const sdk = newSdk();
    await assert.rejects(sdk.updateVideo('v1', { title: 'New' }), /down/);
    await sdk.updateVideo('v1', { title: 'New' });
    await sdk.updateVideo('v1', { title: 'Newer' });
    assert.equal(specReads, 2);
  },

  async 'updateVideo sets and clears the category'() {
    const calls = fakeCms({
      'GET /videos/v1': () => [200, { ...DRAFT, terms: { ...DRAFT.terms, 'video-category': { id: 'cat-1' } } }],
      'GET /settings/custom-fields': () => [200, SPEC],
      'PUT /videos/v1': (b) => [200, b],
    });
    const sdk = newSdk();
    await sdk.updateVideo('v1', { title: 'New' });
    await sdk.updateVideo('v1', { categoryId: 'cat-2' });
    await sdk.updateVideo('v1', { categoryId: '' });
    const [kept, set, cleared] = calls.filter((c) => c.method === 'PUT').map((c) => c.body.termIds['video-category']);
    assert.deepEqual([kept, set, cleared], [{ value: 'cat-1', isCreated: true }, { value: 'cat-2', isCreated: true }, undefined]);
  },

  async 'whenReady waits through server errors, and gives up after three failed reads in a row'() {
    bytearkUploads('bk-1');
    const answers = [[502, {}], [503, {}], [200, { ...DRAFT, mediaVideo: { mediaVideoStatus: 'completed' } }]];
    fakeCms({ ...createRoutes, 'GET /videos/media-1': () => answers.shift() });
    assert.equal((await newSdk().upload(file()).whenReady({ intervalMs: 1 })).mediaVideo.mediaVideoStatus, 'completed');

    bytearkUploads('bk-1');
    let reads = 0;
    fakeCms({ ...createRoutes, 'GET /videos/media-1': () => { reads++; throw new TypeError('fetch failed'); } });
    await assert.rejects(newSdk().upload(file()).whenReady({ intervalMs: 1 }), { source: 'cms', message: /could not be reached: fetch failed/ });
    assert.equal(reads, 3);
  },

  async 'create maps shortDescription/longDescription and passes SEO fields through'() {
    bytearkUploads('bk-1');
    const calls = fakeCms(createRoutes);
    const sdk = newSdk();
    const seo = { seoTitle: 'st', seoDescription: 'sd', ogTitle: 'ot', ogDescription: 'od' };
    sdk.addUploadJobs([
      { file: file(), shortDescription: 'short', longDescription: '<p>long</p>', ...seo },
      { file: file(), description: 'legacy short' },
    ]);
    await sdk.start();
    const [a, b] = calls.filter((c) => c.method === 'POST' && c.path === '/videos').map((c) => c.body.videos[0].metaInfo);
    assert.deepEqual({ tagline: a.tagline, description: a.description, ...Object.fromEntries(Object.keys(seo).map((k) => [k, a[k]])) },
      { tagline: 'short', description: '<p>long</p>', ...seo });
    assert.equal(a.shortDescription, undefined);
    assert.equal(b.tagline, 'legacy short');
    assert.equal(b.description, undefined);
  },

  async 'tags on create go in the follow-up update as labels, under the spec request name'() {
    bytearkUploads('bk-1');
    const calls = fakeCms({ ...createRoutes, ...updateRoutes() });
    const sdk = newSdk();
    sdk.addUploadJobs([{ file: file(), tags: ['ข่าว', ' sport ', ''] }]);
    const [job] = await sdk.start();
    assert.equal(job.status, 'completed');
    assert.equal(calls.find((c) => c.method === 'POST' && c.path === '/videos').body.videos[0].metaInfo.tags, undefined);
    const put = calls.find((c) => c.method === 'PUT');
    assert.deepEqual(put.body.termIds.tagRefs, [{ value: 'ข่าว', isCreated: false }, { value: 'sport', isCreated: false }]);
    assert.deepEqual(put.body.termIds['video-category'], { value: 'cat-1', isCreated: true });
    assert.equal(put.body.termIds.tags, undefined);
  },

  async 'updateVideo maps the new names, takes tag objects by id, keeps the cover when the social image is set'() {
    const calls = fakeCms(updateRoutes());
    const social = { id: 'img-og', type: 'image', useFor: IMAGE_USE_FOR.social };
    await newSdk().updateVideo('media-1', { shortDescription: 's', longDescription: '<p>l</p>', ogTitle: 'ot', tags: [{ id: 'tag-9', label: 'x' }, 'new'], images: [social] });
    const { body } = calls.find((c) => c.method === 'PUT');
    assert.deepEqual([body.tagline, body.description, body.ogTitle], ['s', '<p>l</p>', 'ot']);
    assert.equal(body.shortDescription, undefined);
    assert.deepEqual(body.termIds.tagRefs, [{ value: 'tag-9', isCreated: true }, { value: 'new', isCreated: false }]);
    assert.deepEqual(body.images.map((i) => [i.id, i.useFor]), [['img-cover', 'display'], ['img-og', 'opengraph-image']]);
  },

  async 'updateVideo with images: [] clears them, with tags: [] clears the tags only'() {
    const calls = fakeCms(updateRoutes());
    await newSdk().updateVideo('media-1', { images: [], tags: [] });
    const { body } = calls.find((c) => c.method === 'PUT');
    assert.deepEqual(body.images, []);
    assert.deepEqual(body.termIds.tagRefs, []);
    assert.deepEqual(body.termIds['video-category'], { value: 'cat-1', isCreated: true });
  },

  async 'uploadImage sends a multipart image and tags the record with its useFor'() {
    const calls = fakeCms({ 'POST /media/files': () => [201, { id: 'img-2', key: 'k' }] });
    const sdk = newSdk();
    assert.equal((await sdk.uploadImage(file('a.png', 'image/png'))).useFor, 'display');
    const og = await sdk.uploadImage(file('b.png', 'image/png'), { useFor: IMAGE_USE_FOR.social });
    assert.equal(og.useFor, 'opengraph-image');
    const form = calls.at(-1).body;
    assert.ok(form instanceof FormData);
    assert.deepEqual([form.get('type'), form.get('teamId'), form.get('file').name], ['image', TEAM, 'b.png']);
    assert.equal(calls.at(-1).headers['x-upload-token'], TOKEN);
  },

  async 'a failed details update keeps the job completed, sets job.error and fires onUploadWarning once'() {
    bytearkUploads('bk-1');
    bytearkUploadCount = 0;
    fakeCms({ ...createRoutes, ...updateRoutes(() => [422, { message: 'term save failed' }]) });
    const seen = [];
    const sdk = newSdk({
      onUploadCompleted: (job) => seen.push('completed:' + Boolean(job.error)),
      onUploadWarning: (job, e) => seen.push('warning:' + e.message.includes('term save failed')),
      onUploadFailed: () => seen.push('failed'),
    });
    sdk.addUploadJobs([{ file: file(), tags: ['x'] }]);
    const [job] = await sdk.start();
    assert.equal(job.status, 'completed');
    assert.equal(job.video.id, 'media-1');
    assert.match(job.error.message, /term save failed/);
    assert.deepEqual(seen, ['completed:true', 'warning:true']);
    assert.equal(bytearkUploadCount, 1);
    assert.equal((await sdk.start()).length, 1);
    assert.equal(bytearkUploadCount, 1);
  },

  async 'upload() resolves with the warning instead of rejecting'() {
    bytearkUploads('bk-1');
    fakeCms({ ...createRoutes, ...updateRoutes(() => [422, { message: 'bad image' }]) });
    const { video, warning } = await newSdk().upload(file(), { images: [COVER] });
    assert.equal(video.id, 'media-1');
    assert.match(warning.message, /bad image/);
  },

  async 'a 401, 403 or 5xx on the details update fails the upload and carries the created video'() {
    for (const status of [401, 403, 500]) {
      bytearkUploads('bk-1');
      fakeCms({ ...createRoutes, ...updateRoutes(() => [status, { message: 'no ' + status }]) });
      await assert.rejects(newSdk().upload(file(), { tags: ['x'] }), (e) => e.status === status && e.video.id === 'media-1');
    }
    bytearkUploads('bk-1');
    fakeCms({ ...createRoutes, ...updateRoutes(() => [503, { message: 'down' }]) });
    const seen = [];
    const sdk = newSdk({ onUploadFailed: () => seen.push('failed'), onUploadWarning: () => seen.push('warning') });
    sdk.addUploadJobs([{ file: file(), images: [COVER] }]);
    const [job] = await sdk.start();
    assert.equal(job.status, 'failed');
    assert.equal(job.video.id, 'media-1');
    assert.deepEqual(seen, ['failed']);
  },

  async 'searchTags sends the token, the tag taxonomy from the spec, and slims the answer'() {
    const calls = fakeCms({
      'GET /settings/custom-fields': () => [200, SPEC],
      'GET /terms/search': () => [200, { data: [{ id: 't1', label: 'ข่าว', slugCode: 'news', images: [], taxonomy: {} }], nextToken: 'n1', hasNextPage: true, hasPrevPage: false }],
    });
    const res = await newSdk().searchTags(' ข่าว ', { limit: 5, nextToken: 'n0' });
    const req = calls.find((c) => c.path === '/terms/search');
    assert.equal(req.headers['x-upload-token'], TOKEN);
    assert.deepEqual(Object.fromEntries(req.query), { taxonomyId: 'tax-tag', limit: '5', q: 'ข่าว', nextToken: 'n0' });
    assert.deepEqual(res, { data: [{ id: 't1', slugCode: 'news', label: 'ข่าว' }], nextToken: 'n1', hasNextPage: true, hasPrevPage: false });
  },

  async 'tags that are not an array fail with a clear error before any request'() {
    const calls = fakeCms({});
    const sdk = newSdk();
    await assert.rejects(sdk.upload(file(), { tags: 'ข่าว,sport' }), /tags must be an array/);
    await assert.rejects(sdk.updateVideo('v1', { tags: 'ข่าว' }), /tags must be an array/);
    assert.throws(() => sdk.addUploadJobs([{ file: file(), tags: 'ข่าว' }]), /tags must be an array/);
    await assert.rejects(sdk.updateVideo('v1', { tags: [{ label: 'x' }] }), /objects with an id/);
    assert.equal(calls.length, 0);
  },
};

for (const [name, fn] of Object.entries(checks)) {
  let timer;
  try {
    // A polling bug shows up as a hang; the time limit turns it into a failure.
    await Promise.race([fn(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out after 5 s')), 5000); })]);
    console.log('ok   ' + name);
  } catch (e) {
    console.log('FAIL ' + name + '\n' + e.stack);
    process.exitCode = 1;
  } finally { clearTimeout(timer); }
}
// A check that timed out may still be polling.
process.exit();
