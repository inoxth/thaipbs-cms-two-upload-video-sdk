// app.js — the demo UI. Integration-wise it does exactly what your app would do:
// construct a CmsTwoSdk, addUploadJobs(), start(), and check getVideoById() until ready.
import { CmsTwoSdk, IMAGE_USE_FOR } from './sdk.js';
import { t, initI18n } from './i18n.js';

// ── tiny DOM helpers ──────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const log = (m) => { $('log').textContent += (typeof m === 'string' ? m : JSON.stringify(m, null, 2)) + '\n'; };
// Replace a <select>'s options below the first `keep` sentinel ones.
const fillSelect = (id, items, keep = 0) => {
  const sel = $(id);
  sel.length = keep;
  for (const [text, value] of items) sel.add(new Option(text, value));
};
// <input type="datetime-local"> gives local "2026-09-21T10:30"; the CMS wants a full ISO stamp.
const isoFrom = (id) => ($(id).value ? new Date($(id).value).toISOString() : '');
const kindOf = (name) => document.querySelector(`input[name="${name}"]:checked`).value;   // 'video' | 'audio'
const tagsFrom = (id) => $(id).value.split(',').map((s) => s.trim()).filter(Boolean);
const SEO_FIELDS = ['seoTitle', 'seoDescription', 'ogTitle', 'ogDescription'];
const setStatus = (text, kind = 'info') => {   // kind: 'info' | 'ok' | 'err'
  $('status').className = 'status ' + kind;
  $('status').textContent = text;
};

// Build the SDK from the current form values (fresh each time, so edits apply immediately).
const uploader = (callbacks = {}) => new CmsTwoSdk({
  byteark: {
    formId: $('formId').value.trim(),
    formSecret: $('formSecret').value.trim(),
    projectKey: $('projectKey').value.trim(),
  },
  bytearkAudio: {
    formId: $('audioFormId').value.trim(),
    formSecret: $('audioFormSecret').value.trim(),
    projectKey: $('audioProjectKey').value.trim(),
  },
  cms: {
    baseUrl: $('cmsBase').value,
    accessId: $('accessId').value.trim(),
    secret: $('secret').value.trim(),
    log,
  },
  ...callbacks,
});

// The Video details card's metadata, shared by the video and audio uploads.
const formMetadata = () => ({
  shortDescription: $('shortDescription').value.trim(),
  longDescription: $('longDescription').value.trim(),
  tags: tagsFrom('tags'),
  ...Object.fromEntries(SEO_FIELDS.map((id) => [id, $(id).value.trim()])),
  programId: $('program').value,
  categoryId: $('category').value,
  firstAiredAt: isoFrom('firstAiredAt'),
  publishStatus: $('publishStatus').value,
  publishedAt: isoFrom('publishedAt'),
});

// Each image is its own media record, so it uploads first and rides along as images.
const formImages = async (sdk) => {
  const cover = $('image').files[0];
  const social = $('socialImage').files[0];
  return [
    ...(cover ? [await sdk.uploadImage(cover)] : []),
    ...(social ? [await sdk.uploadImage(social, { useFor: IMAGE_USE_FOR.social })] : []),
  ];
};

// ── main flow: ONE call to the SDK does upload → create media → create video ─────────
let busy = false;
let lastVideoId = null;    // the most recent upload's video id, so "Refresh player" can re-check it
async function handleUpload() {
  if (busy) return;
  const file = $('file').files[0];
  if (!file) return alert(t('alert.pickFile'));

  busy = true;
  $('go').disabled = true;
  $('bar').hidden = false; $('bar').value = 0;
  $('log').textContent = '';
  showPreview('empty');

  try {
    // ByteArk-style queue: construct with callbacks, queue the file(s), then start().
    const uploadManager = uploader({
      onUploadProgress: (_job, progress) => {
        $('bar').value = Math.round(progress.percent);
        setStatus(t('status.uploadingPct', Math.round(progress.percent)));
      },
      onStatus: (_job, phase) => {
        if (phase === 'uploading') setStatus(t('status.uploading'));
        if (phase === 'creating-media') { $('bar').value = 100; setStatus(t('status.creatingMedia')); }
        if (phase === 'creating-video') setStatus(t('status.creatingVideo'));
        if (phase === 'attaching-images') setStatus(t('status.attaching'));
      },
      onUploadCompleted: () => setStatus(t('status.done'), 'ok'),
      onUploadWarning: (_job, error) => { setStatus(t('status.warning'), 'err'); log(String(error)); },
      onUploadFailed: (_job, error) => { setStatus(t('status.error'), 'err'); log(String(error)); },
    });

    const images = await formImages(uploadManager);

    uploadManager.addUploadJobs([{
      file,
      title: $('title').value.trim() || file.name,
      ...formMetadata(),
      images: images.length ? images : undefined,
    }]);
    const [job] = await uploadManager.start();   // resolves when the queue is drained
    if (job.status !== 'completed') return;      // failure already shown by onUploadFailed

    log('video id: ' + job.video.id);
    lastVideoId = job.video.id; $('refresh').disabled = false;   // enable manual refresh
    saveHistory();                // creds worked — remember them for next time

    // Poll Thai PBS Video CMS until the video is ready, then show the player from the API response.
    if ($('auto').checked) whenReadyShowPlayer(job.video.id);
  } catch (err) {
    setStatus(t('status.error'), 'err'); log(String(err));
  } finally {
    $('go').disabled = false; busy = false;
  }
}
$('go').addEventListener('click', handleUpload);

// ── preview box: placeholder ('empty'/'processing'), or the Thai PBS Video CMS player ('embed') ──
function showPreview(state, url) {
  const frame = $('previewFrame'), empty = $('previewEmpty');
  if (state === 'embed') {          // <iframe> player from the Thai PBS Video CMS embeddedUrl
    frame.src = url; frame.style.display = 'block'; empty.style.display = 'none';
  } else {                          // 'empty' | 'processing' — show the placeholder box
    frame.src = ''; frame.style.display = 'none'; empty.style.display = 'flex';
    empty.textContent = t(state === 'processing' ? 'preview.processing' : 'preview.empty');
  }
}

// Check the video every 5s; show "processing" until mediaVideoStatus is completed, then play
// the Thai PBS Video CMS player using the embeddedUrl from that same GET response.
async function whenReadyShowPlayer(videoId) {
  const sdk = uploader();   // one instance, so its token is reused across polls
  let misses = 0;
  while (true) {
    let video;
    // Same rule as whenReady(): a 4xx stops, a server error or dropped connection is retried up to 3 times in a row.
    try { video = await sdk.getVideoById(videoId); misses = 0; }
    catch (e) {
      log(String(e));
      if ((e.status < 500 && e.status !== 408 && e.status !== 429) || ++misses >= 3) { setStatus(t('status.error'), 'err'); return; }
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    const status = video?.mediaVideo?.mediaVideoStatus;
    if (status === 'completed') {
      showPreview('embed', video.mediaVideo.embeddedUrl);
      setStatus(t('status.ready'), 'ok');
      return;
    }
    if (status === 'failed') { setStatus(t('status.failed'), 'err'); return; }
    showPreview('processing');                            // box shows "Video is processing…"
    setStatus(t('status.processing', status), 'info');   // pending/processing — keep waiting
    // ponytail: unbounded poll until completed/failed, per request. Close the tab to stop.
    await new Promise((r) => setTimeout(r, 5000));        // check again in 5s
  }
}

// Refresh player: re-fetch the latest video from Thai PBS Video CMS and show the player if it's ready.
$('refresh').addEventListener('click', async () => {
  if (!lastVideoId) return;
  const btn = $('refresh'); btn.disabled = true;
  try {
    const video = await uploader().getVideoById(lastVideoId);
    const status = video?.mediaVideo?.mediaVideoStatus;
    if (status === 'completed') {
      showPreview('embed', video.mediaVideo.embeddedUrl);
      setStatus(t('status.ready'), 'ok');
    } else {
      showPreview('processing');
      setStatus(t('status.processing', status), 'info');
    }
  } catch (e) { setStatus(t('status.error'), 'err'); log(String(e)); }
  finally { btn.disabled = false; }
});

// ── program dropdown ────────────────────────────────────────────────────────────────
const programOption = (p) => [p.title + (p.slugCode ? ' (' + p.slugCode + ')' : ''), p.id];

$('loadPrograms').addEventListener('click', async () => {
  if (!$('accessId').value.trim() || !$('secret').value.trim()) return alert(t('alert.enterCreds'));
  const btn = $('loadPrograms'); btn.disabled = true; btn.textContent = t('btn.loading');
  try {
    const data = await uploader().listPrograms();
    fillSelect('program', [[t('opt.none'), '']].concat(data.map(programOption)));
    log(t('log.loadedPrograms', data.length));
  } catch (e) { alert(t('alert.loadFailed', e.message)); }
  finally { btn.disabled = false; btn.textContent = t('btn.loadPrograms'); }
});

// ── update a video or audio ──────────────────────────────────────────────────────
// Load programs into the update card's dropdown (keeps the two sentinel options on top).
$('updLoadPrograms').addEventListener('click', async () => {
  if (!$('accessId').value.trim() || !$('secret').value.trim()) return alert(t('alert.enterCreds'));
  const btn = $('updLoadPrograms'); btn.disabled = true; btn.textContent = t('btn.loading');
  try {
    const data = await uploader().listPrograms();
    fillSelect('updProgram', data.map(programOption), 2);   // keep the two sentinel options
  } catch (e) { alert(t('alert.loadFailed', e.message)); }
  finally { btn.disabled = false; btn.textContent = t('btn.loadPrograms'); }
});

// Only sends the fields the user actually set:
// blank title → keep; program "— keep current —" → keep; "— none (unlink) —" → clear.
$('updateBtn').addEventListener('click', async () => {
  const id = $('updId').value.trim();
  if (!id) return alert(t('alert.enterId'));
  const kind = kindOf('updKind');
  if (!$('accessId').value.trim() || !$('secret').value.trim()) return alert(t('alert.enterCreds'));

  const patch = {};
  const newTitle = $('updTitle').value.trim();
  if (newTitle) patch.title = newTitle;
  const short = $('updShortDescription').value.trim();
  if (short) patch.shortDescription = short;
  const long = $('updLongDescription').value.trim();
  if (long) patch.longDescription = long;
  const tags = tagsFrom('updTags');
  if (tags.length) patch.tags = tags;
  const prog = $('updProgram').value;
  if (prog !== '__keep__') patch.programId = prog;   // '' → unlink, id → set
  const cat = $('updCategory').value;
  if (cat !== '__keep__') patch.categoryId = cat;    // '' → clear, termId → set
  const aired = isoFrom('updFirstAiredAt');
  if (aired) patch.firstAiredAt = aired;
  const pub = $('updPublishStatus').value;
  if (pub !== '__keep__') patch.publishStatus = pub;
  const publishAt = isoFrom('updPublishedAt');
  if (publishAt) patch.publishedAt = publishAt;
  const cover = $('updImage').files[0];
  const social = $('updSocialImage').files[0];

  if (!cover && !social && Object.keys(patch).length === 0) return alert('Nothing to change — fill in a field.');

  const btn = $('updateBtn'); btn.disabled = true;
  $('updStatus').className = 'status'; $('updStatus').textContent = 'Updating…';
  try {
    const sdk = uploader();                          // one instance, so the token is minted once
    // A wrong id or type must fail before the upload, or the image is left orphaned in the media library.
    if (cover || social) await (kind === 'audio' ? sdk.getAudioById(id) : sdk.getVideoById(id));
    // Only the slots passed are replaced, so a new social image keeps the current cover.
    const images = [
      ...(cover ? [await sdk.uploadImage(cover)] : []),
      ...(social ? [await sdk.uploadImage(social, { useFor: IMAGE_USE_FOR.social })] : []),
    ];
    if (images.length) patch.images = images;
    const updated = await (kind === 'audio' ? sdk.updateAudio(id, patch) : sdk.updateVideo(id, patch));
    $('updStatus').className = 'status ok';
    $('updStatus').textContent = 'Updated ✓  title: ' + (updated.title ?? '—') + '  ·  programId: ' + (updated.programId ?? 'none');
    log(`updated ${kind}:`);
    log({ id: updated.id, title: updated.title, programId: updated.programId, slugCode: updated.slugCode });
  } catch (e) {
    $('updStatus').className = 'status err';
    $('updStatus').textContent = String(e.message || e);
    log(String(e));
  } finally { btn.disabled = false; }
});

document.querySelectorAll('input[name="updKind"]').forEach((r) => r.addEventListener('change', () => { $('updStatus').className = 'status'; $('updStatus').textContent = ''; }));

// ── list videos or audio ─────────────────────────────────────────────────────────
// Same credentials as the upload demo — both lists use the CMS's Atlas Search routes, which are
// cursor-paginated: prev/next re-fetch using the tokens from the previous response.
async function fetchRecords(cursor = {}) {
  if (!$('accessId').value.trim() || !$('secret').value.trim()) return alert(t('alert.enterCreds'));
  const kind = kindOf('listKind');
  const btn = $('listBtn'); btn.disabled = true; btn.textContent = t('btn.loading');
  const out = $('listResult');
  // Skeleton: one placeholder row per expected item, so the list keeps its height and the UI
  // doesn't jump when paging. A header skeleton keeps the Prev/Next bar from shifting too.
  const rows = Math.max(1, Number($('listLimit').value) || 20);
  out.innerHTML =
    '<div class="video-list-head"><span class="sk sk-label"></span></div>' +
    '<div class="video-row skeleton"><span class="sk sk-title"></span><span class="sk sk-meta"></span></div>'.repeat(rows);
  try {
    const sdk = uploader();
    const options = {
      q: $('listQuery').value.trim() || undefined,
      limit: rows,
      sortBy: 'mode:createdAt,order:desc',
      nextToken: cursor.nextToken,
      prevToken: cursor.prevToken,
    };
    const res = await (kind === 'audio' ? sdk.listAudios(options) : sdk.listVideos(options));
    if (kindOf('listKind') !== kind) return;   // switched while loading: the other list's rows don't belong here
    out.innerHTML = '';

    const head = document.createElement('div');
    head.className = 'video-list-head';
    const label = document.createElement('span');
    label.textContent = t('list.count', res.data.length);
    const prev = document.createElement('button');
    prev.type = 'button'; prev.className = 'btn-ghost'; prev.textContent = t('btn.prev');
    prev.disabled = !res.hasPrevPage;
    prev.addEventListener('click', () => fetchRecords({ prevToken: res.prevToken }));
    const next = document.createElement('button');
    next.type = 'button'; next.className = 'btn-ghost'; next.textContent = t('btn.next');
    next.disabled = !res.hasNextPage;
    next.addEventListener('click', () => fetchRecords({ nextToken: res.nextToken }));
    head.append(label, prev, next);
    out.appendChild(head);

    for (const v of res.data) {
      const row = document.createElement('div'); row.className = 'video-row';
      const status = (v.mediaVideo ?? v.mediaAudio)?.mediaVideoStatus ?? '—';
      row.innerHTML = `<span class="video-title"></span><span class="video-meta">${status}</span>`;
      row.querySelector('.video-title').textContent = v.title || v.id;
      out.appendChild(row);
    }
    log(t('log.loadedRecords', res.data.length));
  } catch (e) { out.innerHTML = ''; alert(t('alert.loadFailed', e.message)); }
  finally { btn.disabled = false; btn.textContent = t('btn.list'); }
}
$('listBtn').addEventListener('click', () => fetchRecords());
document.querySelectorAll('input[name="listKind"]').forEach((r) => r.addEventListener('change', () => { $('listResult').innerHTML = ''; }));

// ── publish-at field: only meaningful for scheduled (required) and published (optional) ────
for (const [select, wrap] of [['publishStatus', 'publishAtWrap'], ['updPublishStatus', 'updPublishAtWrap']]) {
  const sync = () => {
    $(wrap).hidden = !['scheduled', 'published'].includes($(select).value);
    if ($(wrap).hidden) $(wrap).querySelector('input').value = '';   // don't send what's not shown
  };
  $(select).addEventListener('change', sync);
  sync();
}

// ── categories ──────────────────────────────────────────────────────────────────
// Public endpoint — needs only the CMS base URL, no credentials. Fetched once per base URL and
// shared by the two dropdowns and the term-ids card (uploader() builds a fresh SDK each call, so
// the SDK's own per-context cache can't help here).
let categories = { base: null, terms: null };
function loadCategories() {
  const base = $('cmsBase').value;
  if (categories.base !== base) {
    // drop the memo on failure, so a fixed base URL / proxy can be retried
    const terms = uploader().listVideoTerms('video-category').catch((e) => { categories.base = null; throw e; });
    categories = { base, terms };
  }
  return categories.terms;
}

async function loadCategoryOptions() {
  try {
    const options = (await loadCategories()).map((t) => [t.label + ' (' + t.slugCode + ')', t.id]);
    fillSelect('category', options, 1);            // keep "— none —"
    fillSelect('updCategory', options, 2);         // keep "— keep current —" / "— none (clear) —"
  } catch (e) { log('could not load categories: ' + e.message); }
}
loadCategoryOptions();
$('cmsBase').addEventListener('change', loadCategoryOptions);

// ── term ids demo ────────────────────────────────────────────────────────────────
$('loadCategories').addEventListener('click', async () => {
  const btn = $('loadCategories'); btn.disabled = true; btn.textContent = t('btn.loading');
  const out = $('termResult');
  out.innerHTML = '<div class="video-row skeleton"><span class="sk sk-title"></span><span class="sk sk-meta"></span></div>'.repeat(5);
  try {
    const terms = await loadCategories();
    out.innerHTML = '';
    for (const term of terms) {
      const row = document.createElement('div'); row.className = 'video-row';
      row.innerHTML = '<span class="video-title"></span><span class="video-meta"></span>';
      row.querySelector('.video-title').textContent = term.label + ' — ' + term.slugCode;
      row.querySelector('.video-meta').textContent = term.id;
      out.appendChild(row);
    }
    log(t('log.loadedTerms', terms.length));
  } catch (e) { out.innerHTML = ''; alert(t('alert.loadFailed', e.message)); }
  finally { btn.disabled = false; btn.textContent = t('btn.loadCategories'); }
});

// ── audio upload: the podcast ByteArk project, then the audio record + RSS source copy ──
$('uploadAudioBtn').addEventListener('click', async () => {
  const file = $('audioFile').files[0];
  if (!file) return alert(t('alert.pickAudio'));
  if (!$('accessId').value.trim() || !$('secret').value.trim()) return alert(t('alert.enterCreds'));
  const btn = $('uploadAudioBtn'); btn.disabled = true;
  const status = (text, kind = 'info') => { $('audioStatus').className = 'status ' + kind; $('audioStatus').textContent = text; };
  $('audioBar').hidden = false; $('audioBar').value = 0;
  try {
    const sdk = uploader();
    const images = await formImages(sdk);
    const { audio, warning } = await sdk.uploadAudio(file, { title: $('title').value.trim() || undefined, ...formMetadata(), images: images.length ? images : undefined })
      .onProgress((pct) => { $('audioBar').value = Math.round(pct); status(t('status.uploadingPct', Math.round(pct))); })
      .onStatus((phase) => {
        const key = { 'creating-audio': 'status.creatingAudio', 'attaching-source': 'status.attachingSource', 'attaching-images': 'status.attaching' }[phase];
        if (key) status(t(key));
      });
    log('audio id: ' + audio.id);
    if (warning) { status(t('status.audioWarning'), 'err'); log(String(warning)); }
    else status(t('status.audioDone'), 'ok');
  } catch (e) { status(t('status.error'), 'err'); log(String(e)); }
  finally { btn.disabled = false; }
});

// ── tag search: click a result to add its label to the upload's Tags field ───────────
$('searchTagsBtn').addEventListener('click', async () => {
  if (!$('accessId').value.trim() || !$('secret').value.trim()) return alert(t('alert.enterCreds'));
  const btn = $('searchTagsBtn'); btn.disabled = true; btn.textContent = t('btn.loading');
  const out = $('tagResult');
  try {
    const { data } = await uploader().searchTags($('tagQuery').value);
    out.innerHTML = '';
    for (const tag of data) {
      const row = document.createElement('button');
      row.type = 'button'; row.className = 'video-row';
      row.innerHTML = '<span class="video-title"></span><span class="video-meta"></span>';
      row.querySelector('.video-title').textContent = tag.label;
      row.querySelector('.video-meta').textContent = tag.id;
      row.addEventListener('click', () => {
        if (!tagsFrom('tags').includes(tag.label)) $('tags').value = [...tagsFrom('tags'), tag.label].join(', ');
        renderLiveCode();
      });
      out.appendChild(row);
    }
    log(t('log.loadedTags', data.length));
  } catch (e) { out.innerHTML = ''; alert(t('alert.loadFailed', e.message)); }
  finally { btn.disabled = false; btn.textContent = t('btn.searchTags'); }
});

// ── show/hide the masked API secret (CSS class swaps which eye icon shows) ───────────
$('toggleSecret').addEventListener('click', () => {
  const reveal = $('secret').type === 'password';
  $('secret').type = reveal ? 'text' : 'password';
  $('toggleSecret').classList.toggle('reveal', reveal);
});

// ── input history: remember past entries and offer them as a native <datalist> dropdown ──
// Saved to localStorage after a successful upload, so repeat uploads are quicker.
const REMEMBER = ['formId', 'formSecret', 'projectKey', 'accessId', 'title'];
function loadHistory() {
  for (const id of REMEMBER) {
    const el = $(id); if (!el) continue;
    const listId = id + '-history';
    let dl = document.getElementById(listId);
    if (!dl) { dl = document.createElement('datalist'); dl.id = listId; el.setAttribute('list', listId); el.after(dl); }
    dl.replaceChildren();
    for (const v of JSON.parse(localStorage.getItem('hist:' + id) || '[]')) {
      const opt = document.createElement('option'); opt.value = v; dl.appendChild(opt);
    }
  }
}
function saveHistory() {
  for (const id of REMEMBER) {
    const v = $(id)?.value.trim(); if (!v) continue;
    const prev = JSON.parse(localStorage.getItem('hist:' + id) || '[]');
    localStorage.setItem('hist:' + id, JSON.stringify([v, ...prev.filter((x) => x !== v)].slice(0, 8)));
  }
  loadHistory();
}
loadHistory();

// render the initial language + wire the EN/TH switcher
initI18n();

// ── docs chrome: copy buttons on code blocks + active-section highlight in the sidebar ──
for (const pre of document.querySelectorAll('pre.code')) {
  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'copy-btn'; btn.textContent = 'Copy';
  btn.addEventListener('click', async () => {
    await navigator.clipboard.writeText(pre.querySelector('code').textContent);
    btn.textContent = 'Copied'; setTimeout(() => (btn.textContent = 'Copy'), 1200);
  });
  pre.appendChild(btn);
}

// ── live code: mirror the form as a real CmsTwoSdk call, updating as the user types ──
function renderLiveCode() {
  const v = (id) => $(id).value.trim();
  const str = (s) => "'" + String(s).replace(/'/g, "\\'") + "'";
  const orPh = (id, ph) => str(v(id) || ph);          // value, else a <placeholder>
  const secret = (id, ph) => (v(id) ? "'•••••'" : str(ph)); // never print the real secret
  const base = $('cmsBase').value || 'https://console-program-new.thaipbsbeta.com';
  const file = $('file').files[0];
  const cover = $('image').files[0];
  const social = $('socialImage').files[0];
  const tags = tagsFrom('tags');
  const optional = [
    ['longDescription', v('longDescription')],
    ...SEO_FIELDS.map((id) => [id, v(id)]),
    ['programId', $('program').value],
    ['categoryId', $('category').value],
    ['firstAiredAt', isoFrom('firstAiredAt')],
    ['publishStatus', $('publishStatus').value],
    ['publishedAt', isoFrom('publishedAt')],
  ].filter(([, value]) => value).map(([key, value]) => `\n  ${key}: ${str(value)},`).join('');

  $('liveCode').querySelector('code').textContent =
`import { CmsTwoSdk, IMAGE_USE_FOR } from './sdk.js';

const uploadManager = new CmsTwoSdk({
  byteark: {
    formId: ${orPh('formId', '<form id>')},
    formSecret: ${orPh('formSecret', '<form secret>')},
    projectKey: ${orPh('projectKey', '<project key>')},
  },
  cms: {
    baseUrl: ${str(base)},
    accessId: ${orPh('accessId', '<accessId>')},
    secret: ${secret('secret', '<secret>')},   // signs appTokens locally; never sent
  },                                            // no teamId — derived from the key
  onUploadProgress: (job, progress) => console.log(progress.percent + '%'),
  onUploadCompleted: (job) => console.log('created:', job.video.id),
  onUploadWarning: (job, error) => console.warn('images/tags not saved:', error),
});

uploadManager.addUploadJobs([{
  file,${file ? '   // ' + file.name : '   // choose a video file below'}
  title: ${orPh('title', '<title>')},
  shortDescription: ${orPh('shortDescription', '')},${optional}${tags.length ? '\n  tags: [' + tags.map(str).join(', ') + '],' : ''}${
  cover || social ? '\n  images: [' + [
    cover && 'await uploadManager.uploadImage(coverFile)',
    social && 'await uploadManager.uploadImage(socialFile, { useFor: IMAGE_USE_FOR.social })',
  ].filter(Boolean).join(',\n           ') + '],' : ''}
}]);

await uploadManager.start();`;
}
document.addEventListener('input', renderLiveCode);
document.addEventListener('change', renderLiveCode);
renderLiveCode();

const selectTab = (attr, value) => document.querySelectorAll(`[${attr}]`).forEach((b) => b.setAttribute('aria-selected', String(b.getAttribute(attr) === value)));
const showView = (view) => {
  document.body.classList.toggle('view-play', view === 'play');
  $('playView').hidden = view !== 'play';
  $('docsView').hidden = view !== 'docs';
  selectTab('data-view', view);
};
const showTask = (task) => {
  document.querySelectorAll('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== task; });
  // Video and audio uploads both read the details card; update and browse don't.
  $('detailsCard').hidden = task !== 'video' && task !== 'audio';
  selectTab('data-task', task);
};
// A link to a docs section (#upload, #uploadAudio…) opens the docs; anything else, the playground.
const viewForHash = () => {
  const target = location.hash.length > 1 ? document.getElementById(location.hash.slice(1)) : null;
  showView(target && $('docsView').contains(target) ? 'docs' : 'play');
  target?.scrollIntoView();
};
document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
  history.replaceState(null, '', location.pathname + location.search);
  showView(b.dataset.view);
  scrollTo(0, 0);
}));
document.querySelectorAll('[data-task]').forEach((b) => b.addEventListener('click', () => showTask(b.dataset.task)));
addEventListener('hashchange', viewForHash);
showTask('video');
viewForHash();

const navLinks = [...document.querySelectorAll('.sidebar nav a')];
const spy = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) {
    navLinks.forEach((a) => a.classList.toggle('active', a.getAttribute('href') === '#' + e.target.id));
  }
}, { rootMargin: '0px 0px -70% 0px' });
for (const sec of document.querySelectorAll('[id]')) {
  if (navLinks.some((a) => a.getAttribute('href') === '#' + sec.id)) spy.observe(sec);
}
