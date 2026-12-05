/**
 * otto — the backend.
 * Every photo or music file sent from the page is saved into one Google Drive folder ("otto").
 * Folders that people upload are recreated inside it, so their structure is kept.
 *
 * Setup (once): paste this into a new Apps Script project, run `setup` and allow access,
 * then Deploy ▸ New deployment ▸ Web app, Execute as: Me, Who has access: Anyone.
 *
 * Viewing: GET ?list=1 returns every file (newest last) so the gallery page can show them.
 * Each file is shared "anyone with the link can view" so the browser can load the picture
 * or the song straight from Drive; files can't be found without the list.
 * To hide something from the gallery, move it to the trash in Drive.
 *
 * Most files arrive in pieces: op 'start' opens a Drive resumable upload. The page sends the
 * pieces straight to Drive (fast); if that is refused it falls back to op 'piece', which
 * forwards each piece from here (slow: this service takes data in at ~0.3 MB/s).
 * op 'status' asks Drive how much it has, and when it has everything it shares the file.
 */

const FOLDER_NAME = 'otto';
const MAX_BYTES = 35 * 1024 * 1024;              // one-request uploads (photos, most music)
const BIG_MAX = 5 * 1024 * 1024 * 1024;            // pieced uploads (videos, big files)
const PIECE = 16 * 1024 * 1024;                    // a multiple of 256 KB, as Drive requires
const MAX_DEPTH = 6;
const ORIGINS = /^(https:\/\/gunnartynes\.com|https:\/\/gunnitynes\.github\.io|http:\/\/127\.0\.0\.1:\d+|http:\/\/localhost:\d+)$/;

function setup() {
  const folder = root_();
  Logger.log('Photos will be saved in: ' + folder.getUrl());
}

// Run once after adding the gallery: shares the files that were uploaded before it existed.
function shareAll() {
  let n = 0;
  walk_(root_(), '', (file) => { share_(file); n++; });
  CacheService.getScriptCache().remove('list');
  Logger.log('Shared ' + n + ' files for viewing.');
}

function doGet(e) {
  const p = (e && e.parameter) || {};
  if (p.list) return json_({ ok: true, files: list_(), albums: albums_() });
  if (p.file) return serve_(p.file);
  return json_({ ok: true, app: 'otto' });
}

// Music is played through here: Drive refuses direct audio requests from other websites.
// Only files inside the otto folder are handed out.
function serve_(id) {
  try {
    const f = DriveApp.getFileById(id);
    if (f.isTrashed() || !inside_(f)) return json_({ ok: false, error: 'not found' });
    const b = f.getBlob();
    return json_({ ok: true, type: b.getContentType(), data: Utilities.base64Encode(b.getBytes()) });
  } catch (err) {
    return json_({ ok: false, error: 'not found' });
  }
}

function inside_(file) {
  const rootId = root_().getId();
  let level = [file.getParents()];
  for (let depth = 0; depth <= MAX_DEPTH + 1 && level.length; depth++) {
    const next = [];
    for (const it of level) {
      while (it.hasNext()) {
        const d = it.next();
        if (d.getId() === rootId) return true;
        next.push(d.getParents());
      }
    }
    level = next;
  }
  return false;
}

function list_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('list');
  if (hit) return JSON.parse(hit);
  const out = [], folders = [];
  walk_(root_(), '', (file, path) => out.push(Object.assign({
    id: file.getId(),
    name: file.getName(),
    type: file.getMimeType(),
    path: path,
    size: file.getSize(),
    t: file.getDateCreated().getTime()
  }, meta_(file))), folders);
  // Picture sizes, so the gallery can hold each tile's space before the picture arrives.
  const dims = dims_(folders);
  for (const f of out) if (dims[f.id]) { f.w = dims[f.id][0]; f.h = dims[f.id][1]; if (dims[f.id][2]) f.taken = dims[f.id][2]; }
  // A file whose upload ended without the last check-in here was never shared; share it now,
  // or the gallery can't show it.
  for (const id of dims.unshared) share_(DriveApp.getFileById(id));
  out.sort((a, b) => a.t - b.t);
  const text = JSON.stringify(out);
  if (text.length < 95000) cache.put('list', text, 60);
  return out;
}

function walk_(folder, path, fn, ids) {
  if (ids) ids.push(folder.getId());
  const files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    if (!f.isTrashed()) fn(f, path);
  }
  const subs = folder.getFolders();
  while (subs.hasNext()) {
    const d = subs.next();
    if (!d.isTrashed()) walk_(d, path ? path + '/' + d.getName() : d.getName(), fn, ids);
  }
}

function share_(file) {
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
}

function doPost(e) {
  try {
    const req = JSON.parse(e.postData.contents);
    if (req.op === 'code') return json_(sendCode_(req));
    if (req.op === 'verify') return json_(verify_(req));
    if (req.op === 'start') {
      const who = passOf_(req.pass);
      if (!who) return json_({ ok: false, error: 'pass' });
      return json_(start_(req, who));
    }
    if (req.op === 'piece') return json_(piece_(req));
    if (req.op === 'status') return json_(status_(req));
    if (req.op === 'meta') return json_(setMeta_(req));
    if (req.op === 'album') return json_(setAlbum_(req));
    if (req.op === 'cover') return json_(setCover_(req));
    if (!req.name || !req.data) return json_({ ok: false, error: 'missing file' });
    const who = passOf_(req.pass);
    if (!who) return json_({ ok: false, error: 'pass' });

    const bytes = Utilities.base64Decode(req.data);
    if (bytes.length > MAX_BYTES) return json_({ ok: false, error: 'too large' });
    if (!isImage_(bytes)) return json_({ ok: false, error: 'not a photo' });

    const folder = folderFor_(req.path || '');
    const blob = Utilities.newBlob(bytes, req.type || 'application/octet-stream', clean_(req.name));
    const file = folder.createFile(blob);
    share_(file);
    logUpload_(who, req.path, file);
    CacheService.getScriptCache().remove('list');
    return json_({ ok: true, id: file.getId() });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

// ---- band and release year for songs ----------------------------------------
// Kept as a small JSON note in the Drive file's description.
const AUDIO_NAME = /\.(mp3|m4a|wav|aiff?|flac|ogg|oga|opus|aac)$/i;

function meta_(file) {
  const d = file.getDescription();
  if (!d || d.charAt(0) !== '{') return {};
  try {
    const m = JSON.parse(d), out = {};
    if (m.band) out.band = String(m.band);
    if (m.year) out.year = String(m.year);
    return out;
  } catch (e) { return {}; }
}

function setMeta_(req) {
  const band = String(req.band || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  const year = String(req.year || '').trim();
  if (year && !/^(1[89]|20)\d\d$/.test(year)) return { ok: false, error: 'bad year' };
  const ids = Array.isArray(req.ids) ? req.ids.slice(0, 500) : [];
  if (!ids.length) return { ok: false, error: 'no files' };
  const note = band || year ? JSON.stringify({ band: band, year: year }) : '';
  let n = 0;
  for (const id of ids) {
    try {
      const f = DriveApp.getFileById(String(id));
      const audio = /^audio\//.test(f.getMimeType()) || AUDIO_NAME.test(f.getName());
      if (f.isTrashed() || !audio || !inside_(f)) continue;
      f.setDescription(note);
      n++;
    } catch (e) {}
  }
  CacheService.getScriptCache().remove('list');
  return { ok: true, saved: n };
}

// ---- album details: band members and where it was recorded -------------------
// One script property per album, keyed by band (lower case) and year, like the gallery groups them.
const oneLine_ = (v, n) => String(v || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const albumKey_ = (band, year) => 'album:' + oneLine_(band, 120).toLowerCase() + '|' + oneLine_(year, 4);

function albums_() {
  const all = PropertiesService.getScriptProperties().getProperties(), out = {};
  for (const k in all) {
    if (k.indexOf('album:') !== 0) continue;
    try { out[k.slice(6)] = JSON.parse(all[k]); } catch (e) {}
  }
  return out;
}

function setAlbum_(req) {
  const band = oneLine_(req.band, 120), year = oneLine_(req.year, 4);
  if (!band) return { ok: false, error: 'no band' };
  if (year && !/^(1[89]|20)\d\d$/.test(year)) return { ok: false, error: 'bad year' };
  const members = String(req.members || '').split('\n').map(l => oneLine_(l, 160)).filter(Boolean).slice(0, 40);
  const place = oneLine_(req.place, 300);
  const props = PropertiesService.getScriptProperties();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const key = albumKey_(band, year);
    let cover = coverIn_(props.getProperty(key));
    // A renamed album takes its details (and its cover) along.
    if (req.oldBand) {
      const old = albumKey_(req.oldBand, req.oldYear);
      if (old !== key) { cover = cover || coverIn_(props.getProperty(old)); props.deleteProperty(old); }
    }
    const info = { members: members, place: place };
    if (cover) info.cover = cover;
    if (members.length || place || cover) props.setProperty(key, JSON.stringify(info));
    else props.deleteProperty(key);
  } finally {
    lock.releaseLock();
  }
  return { ok: true };
}

function coverIn_(text) {
  try { return (text && JSON.parse(text).cover) || ''; } catch (e) { return ''; }
}

// An album cover, chosen by anyone on the gallery page. Kept in its own Drive folder (beside
// "otto", not inside it, so covers don't show up among the photos). A replaced cover stays in
// that folder; only the album's pointer moves to the new one.
const COVER_MAX = 8 * 1024 * 1024;
function setCover_(req) {
  const band = oneLine_(req.band, 120), year = oneLine_(req.year, 4);
  if (!band) return { ok: false, error: 'no band' };
  if (year && !/^(1[89]|20)\d\d$/.test(year)) return { ok: false, error: 'bad year' };
  const bytes = Utilities.base64Decode(req.data || '');
  if (!bytes.length || bytes.length > COVER_MAX) return { ok: false, error: 'size' };
  const h = i => (bytes[i] + 256) % 256;
  const jpeg = h(0) === 0xFF && h(1) === 0xD8 && h(2) === 0xFF;
  const png = h(0) === 0x89 && h(1) === 0x50 && h(2) === 0x4E && h(3) === 0x47;
  if (!jpeg && !png) return { ok: false, error: 'not a picture' };
  const name = clean_(band + (year ? ' ' + year : '')) + (jpeg ? '.jpg' : '.png');
  const file = coversFolder_().createFile(Utilities.newBlob(bytes, jpeg ? 'image/jpeg' : 'image/png', name));
  share_(file);
  const props = PropertiesService.getScriptProperties();
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const key = albumKey_(band, year);
    let info = {};
    try { info = JSON.parse(props.getProperty(key) || '{}') || {}; } catch (e) {}
    info.members = info.members || [];
    info.place = info.place || '';
    info.cover = file.getId();
    props.setProperty(key, JSON.stringify(info));
  } finally {
    lock.releaseLock();
  }
  return { ok: true, id: file.getId() };
}
function coversFolder_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('COVERS_ID');
  if (id) {
    try {
      const f = DriveApp.getFolderById(id);
      if (!f.isTrashed()) return f;
    } catch (e) {}
  }
  const f = DriveApp.createFolder(FOLDER_NAME + ' – plötuumslög');
  props.setProperty('COVERS_ID', f.getId());
  return f;
}

// ---- big files, in pieces ----------------------------------------------------
// Width and height of every photo and video in these folders (one Drive request per folder).
// Turned the right way up for phone photos; empty if Drive won't say.
function dims_(folderIds) {
  const out = {};
  Object.defineProperty(out, 'unshared', { value: [] });
  try {
    const token = ScriptApp.getOAuthToken();
    for (const id of folderIds) {
      let page = '';
      do {
        const q = encodeURIComponent("'" + id + "' in parents and trashed = false");
        const r = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files?pageSize=1000&q=' + q +
          '&fields=nextPageToken,files(id,shared,imageMediaMetadata(width,height,rotation,time,cameraModel),videoMediaMetadata(width,height))' +
          (page ? '&pageToken=' + encodeURIComponent(page) : ''),
          { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
        if (r.getResponseCode() !== 200) break;
        const j = JSON.parse(r.getContentText());
        for (const f of j.files || []) {
          if (f.shared === false) out.unshared.push(f.id);
          const m = f.imageMediaMetadata || f.videoMediaMetadata;
          if (!m || !(m.width > 0) || !(m.height > 0)) continue;
          out[f.id] = (m.rotation === 1 || m.rotation === 3) ? [m.height, m.width] : [m.width, m.height];
          // When the camera wrote down when the picture was taken ("2004:07:02 14:33:00"), and with what.
          if (m.time) out[f.id].push(m.time + (m.cameraModel ? ' | ' + m.cameraModel : ''));
        }
        page = j.nextPageToken || '';
      } while (page);
    }
  } catch (e) {}
  return out;
}

function start_(req, who) {
  const size = Number(req.size);
  if (!req.name || !(size > 0) || size > BIG_MAX) return { ok: false, error: 'bad size' };
  if (!isImage_(Utilities.base64Decode(req.head || ''))) return { ok: false, error: 'not a photo' };
  const folder = folderFor_(req.path || '');
  const type = req.type || 'application/octet-stream';
  // When the page says where it runs, Drive lets that page send the pieces itself (much faster
  // than through here). The upload address only allows filling this one new file.
  const origin = ORIGINS.test(req.origin || '') ? req.origin : '';
  const r = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id', {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: Object.assign({
      Authorization: 'Bearer ' + ScriptApp.getOAuthToken(),
      'X-Upload-Content-Type': type,
      'X-Upload-Content-Length': String(size)
    }, origin ? { Origin: origin } : {}),
    payload: JSON.stringify({ name: clean_(req.name), parents: [folder.getId()] }),
    muteHttpExceptions: true
  });
  if (r.getResponseCode() !== 200) return { ok: false, error: 'start ' + r.getResponseCode() };
  const h = r.getHeaders();
  const loc = h.Location || h.location;
  if (!loc) return { ok: false, error: 'no session' };
  const key = Utilities.getUuid();
  CacheService.getScriptCache().put('up_' + key, JSON.stringify({ loc: loc, size: size, who: who, path: req.path || '' }), 21600);
  return origin ? { ok: true, key: key, piece: PIECE, url: loc } : { ok: true, key: key, piece: PIECE };
}

function piece_(req) {
  const s = session_(req.key);
  if (!s) return { ok: false, error: 'expired' };
  const bytes = Utilities.base64Decode(req.data || '');
  const from = Number(req.offset);
  if (!bytes.length || from < 0 || from + bytes.length > s.size) return { ok: false, error: 'bad piece' };
  const r = UrlFetchApp.fetch(s.loc, {
    method: 'put',
    contentType: 'application/octet-stream',
    headers: { 'Content-Range': 'bytes ' + from + '-' + (from + bytes.length - 1) + '/' + s.size },
    payload: bytes,
    muteHttpExceptions: true
  });
  return answer_(r, req.key);
}

function status_(req) {
  const s = session_(req.key);
  if (!s) return { ok: false, error: 'expired' };
  const r = UrlFetchApp.fetch(s.loc, {
    method: 'put',
    headers: { 'Content-Range': 'bytes */' + s.size },
    payload: '',
    muteHttpExceptions: true
  });
  return answer_(r, req.key);
}

function session_(key) {
  const v = key && CacheService.getScriptCache().get('up_' + key);
  return v ? JSON.parse(v) : null;
}

function answer_(r, key) {
  const code = r.getResponseCode();
  if (code === 200 || code === 201) {
    const id = JSON.parse(r.getContentText()).id;
    const file = DriveApp.getFileById(id);
    share_(file);
    const s = session_(key);
    if (s && s.who) logUpload_(s.who, s.path, file);
    const cache = CacheService.getScriptCache();
    cache.remove('list');
    cache.remove('up_' + key);
    return { ok: true, done: true, id: id };
  }
  if (code === 308) {
    const h = r.getHeaders();
    const range = h.Range || h.range;            // e.g. "bytes=0-16777215"
    return { ok: true, next: range ? Number(String(range).split('-')[1]) + 1 : 0 };
  }
  return { ok: false, error: 'upload ' + code };
}

// The "otto" folder in My Drive, created on first use.
function root_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('ROOT_ID');
  if (id) {
    try {
      const f = DriveApp.getFolderById(id);
      if (!f.isTrashed()) return f;
    } catch (e) {}
  }
  const f = DriveApp.createFolder(FOLDER_NAME);
  props.setProperty('ROOT_ID', f.getId());
  return f;
}

// "Holiday/Day 1" -> otto/Holiday/Day 1. A lock stops two parallel uploads
// from creating the same subfolder twice.
function folderFor_(path) {
  const parts = String(path).split('/').map(clean_).filter(p => p && p !== '.' && p !== '..').slice(0, MAX_DEPTH);
  if (!parts.length) return root_();
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    let folder = root_();
    for (const name of parts) {
      const it = folder.getFoldersByName(name);
      folder = it.hasNext() ? it.next() : folder.createFolder(name);
    }
    return folder;
  } finally {
    lock.releaseLock();
  }
}

// Checks the file's first bytes, not its name (photos, music and video): JPEG, PNG, GIF, WebP, BMP,
// HEIC/HEIF/AVIF/CR3 (ISO "ftyp"), TIFF and the TIFF-based raws (DNG, CR2, NEF, ARW), ORF, RW2, RAF.
function isImage_(b) {
  const h = (i) => (b[i] + 256) % 256;
  const s = (i, n) => String.fromCharCode.apply(null, Array.from({ length: n }, (_, k) => h(i + k)));
  if (b.length < 12) return false;
  if (h(0) === 0xFF && h(1) === 0xD8 && h(2) === 0xFF) return true;
  if (h(0) === 0x89 && s(1, 3) === 'PNG') return true;
  if (s(0, 4) === 'GIF8') return true;
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'WEBP') return true;
  if (s(0, 2) === 'BM') return true;
  if (s(4, 4) === 'ftyp') return true;
  if (s(0, 4) === 'II*\u0000' || s(0, 4) === 'MM\u0000*') return true;
  if (s(0, 4) === 'IIRO' || s(0, 4) === 'IIRS' || s(0, 4) === 'IIU\u0000') return true;
  if (s(0, 8) === 'FUJIFILM') return true;
  // Music: MP3 (ID3 tag or frame sync, also AAC/ADTS), WAV, AIFF, FLAC, Ogg. M4A is caught by "ftyp" above.
  if (s(0, 3) === 'ID3') return true;
  if (h(0) === 0xFF && (h(1) & 0xE0) === 0xE0) return true;
  if (s(0, 4) === 'RIFF' && s(8, 4) === 'WAVE') return true;
  if (s(0, 4) === 'FORM' && (s(8, 4) === 'AIFF' || s(8, 4) === 'AIFC')) return true;
  if (s(0, 4) === 'fLaC' || s(0, 4) === 'OggS') return true;
  // Video: MP4/MOV/M4V/3GP are caught by "ftyp" above; older QuickTime, AVI, MKV/WebM, MPEG.
  if (['moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].indexOf(s(4, 4)) >= 0) return true;
  if (s(0, 4) === 'RIFF' && s(8, 3) === 'AVI') return true;
  if (h(0) === 0x1A && h(1) === 0x45 && h(2) === 0xDF && h(3) === 0xA3) return true;
  if (h(0) === 0x00 && h(1) === 0x00 && h(2) === 0x01 && (h(3) === 0xBA || h(3) === 0xB3)) return true;
  // MPEG transport stream: a sync byte every 188 bytes (.ts), or every 192 after a 4-byte stamp (.mts/.m2ts).
  if (b.length > 380 && h(0) === 0x47 && h(188) === 0x47 && h(376) === 0x47) return true;
  if (b.length > 390 && h(4) === 0x47 && h(196) === 0x47 && h(388) === 0x47) return true;
  return false;
}

function clean_(s) {
  return String(s).replace(/[\\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 200);
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// ---- who may upload: an email address, confirmed with a code ---------------------
// op 'code' emails a six-digit code; op 'verify' checks it and returns a pass, which the
// upload page keeps for 30 days and sends with each upload. The pass is the address, an
// expiry time and a signature made with a key only this script knows, so nothing needs storing.
const PASS_DAYS = 30;
const MAIL_PER_DAY = 90;                      // Gmail lets this account send 100 a day
const EMAIL_RE = /^[^\s@<>(),;:"\[\]]+@[^\s@<>(),;:"\[\]]+\.[a-z]{2,}$/i;
const emailIn_ = v => String(v || '').trim().toLowerCase().slice(0, 200);
const hex_ = bytes => bytes.map(b => ((b + 256) % 256).toString(16).padStart(2, '0')).join('');

// Run once from the editor after this part was added: Google then asks to allow sending email.
function allowEmail() {
  Logger.log('Emails left today: ' + MailApp.getRemainingDailyQuota());
}

function passKey_() {
  const props = PropertiesService.getScriptProperties();
  let k = props.getProperty('PASS_KEY');
  if (!k) { k = Utilities.getUuid() + Utilities.getUuid(); props.setProperty('PASS_KEY', k); }
  return k;
}
function sign_(text) { return hex_(Utilities.computeHmacSha256Signature(text, passKey_())); }
function passFor_(email) {
  const body = email + '|' + (Date.now() + PASS_DAYS * 864e5);
  return Utilities.base64EncodeWebSafe(body, Utilities.Charset.UTF_8) + '.' + sign_(body);
}
// The confirmed address, or '' if the pass is missing, altered or out of date.
function passOf_(pass) {
  try {
    const [b, sig] = String(pass || '').split('.');
    if (!b || !sig) return '';
    const body = Utilities.newBlob(Utilities.base64DecodeWebSafe(b)).getDataAsString('UTF-8');
    if (sign_(body) !== sig) return '';
    const i = body.lastIndexOf('|');
    if (!(Number(body.slice(i + 1)) > Date.now())) return '';
    return body.slice(0, i);
  } catch (e) { return ''; }
}

function sendCode_(req) {
  const email = emailIn_(req.email);
  if (!EMAIL_RE.test(email)) return { ok: false, error: 'email' };
  const cache = CacheService.getScriptCache();
  if (cache.get('cw_' + email)) return { ok: false, error: 'wait' };          // one a minute
  const sent = Number(cache.get('cn_' + email) || 0);
  if (sent >= 5) return { ok: false, error: 'many' };                       // five an hour
  const props = PropertiesService.getScriptProperties();
  const day = 'mail:' + Utilities.formatDate(new Date(), 'GMT', 'yyyy-MM-dd');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const today = Number(props.getProperty(day) || 0);
    if (today >= MAIL_PER_DAY || MailApp.getRemainingDailyQuota() < 2) return { ok: false, error: 'busy' };
    props.setProperty(day, String(today + 1));
  } finally { lock.releaseLock(); }
  const code = String(Math.floor(100000 + Math.random() * 900000));
  cache.put('cd_' + email, JSON.stringify({ h: sign_('code|' + email + '|' + code), tries: 0 }), 900);
  cache.put('cw_' + email, '1', 60);
  cache.put('cn_' + email, String(sent + 1), 3600);
  MailApp.sendEmail({
    to: email,
    name: 'Myndir Ottós',
    subject: 'Kóðinn þinn: ' + code,
    body: 'Kóðinn til að senda inn myndir, myndbönd og tónlist tengd Ottó Tynes er:\n\n    ' + code +
      '\n\nHann gildir í 15 mínútur. Ef þú baðst ekki um hann má hunsa þennan póst.\n'
  });
  return { ok: true };
}

function verify_(req) {
  const email = emailIn_(req.email), code = String(req.code || '').replace(/\D/g, '');
  const cache = CacheService.getScriptCache();
  const v = cache.get('cd_' + email);
  if (!v) return { ok: false, error: 'expired' };
  const c = JSON.parse(v);
  if (c.tries >= 5) { cache.remove('cd_' + email); return { ok: false, error: 'expired' }; }
  if (sign_('code|' + email + '|' + code) !== c.h) {
    c.tries++; cache.put('cd_' + email, JSON.stringify(c), 900);
    return { ok: false, error: 'code' };
  }
  cache.remove('cd_' + email);
  return { ok: true, pass: passFor_(email), email: email };
}

// Who sent what: one line per file in "otto – innsendingar", a text file beside the otto
// folder (not inside it, so it never shows in the gallery). Only the account owner sees it.
function logUpload_(who, path, file) {
  try {
    const props = PropertiesService.getScriptProperties();
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      let log = null;
      const id = props.getProperty('LOG_ID');
      if (id) { try { log = DriveApp.getFileById(id); if (log.isTrashed()) log = null; } catch (e) { log = null; } }
      if (!log) {
        log = DriveApp.createFile(FOLDER_NAME + ' – innsendingar.txt', 'Tími (GMT)\tNetfang\tSkrá\tDrive-auðkenni\n', 'text/plain');
        props.setProperty('LOG_ID', log.getId());
      }
      const when = Utilities.formatDate(new Date(), 'GMT', 'yyyy-MM-dd HH:mm');
      const name = (path ? clean_(path) + '/' : '') + file.getName();
      log.setContent(log.getBlob().getDataAsString('UTF-8') + [when, who, name, file.getId()].join('\t') + '\n');
    } finally { lock.releaseLock(); }
  } catch (e) {}
}

