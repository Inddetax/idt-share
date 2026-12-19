/* IndDeTax Share app
   Receives files shared from WhatsApp (or any app), checks them, and sends them to the client's
   own General Chat through the Apps Script web app (doPost). */
(function (root) {
  'use strict';

  /* ---- rules: identical to the General Chat rules on the server (the server is the authority) ---- */
  var ALLOWED = { pdf: 1, xls: 1, xlsx: 1, xlsm: 1, csv: 1, txt: 1, zip: 1 };
  var IMAGE_EXT = { jpg: 1, jpeg: 1, png: 1, webp: 1, gif: 1, bmp: 1 };
  var MAX_FILES = 30, MAX_BYTES = 5 * 1024 * 1024;
  var INBOX = 'idt-share-inbox', K_TOKEN = 'idt_share_token', K_NAME = 'idt_share_name', K_PAN = 'idt_share_pan';

  function extOf(name) { var m = /\.([A-Za-z0-9]+)$/.exec(String(name || '')); return m ? m[1].toLowerCase() : ''; }
  function baseName(name) { return String(name || 'document').replace(/\.[A-Za-z0-9]+$/, '') || 'document'; }
  function isImage(f) { return /^image\//.test(f.type || '') || IMAGE_EXT[extOf(f.name)] === 1; }
  function classify(f) {
    var e = extOf(f.name);
    if (ALLOWED[e] === 1) return { kind: 'ok', ext: e };
    if (isImage(f)) return { kind: 'image', ext: e };
    return { kind: 'bad', ext: e };
  }
  function fmtSize(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }

  /* ---- photo -> PDF (WhatsApp photos are JPEG/PNG; General Chat accepts PDF, not images) ---- */
  function buildPdfFromJpegs(pages) {
    var enc = new TextEncoder(), parts = [], offsets = [], len = 0, i, n;
    function push(x) { if (typeof x === 'string') x = enc.encode(x); parts.push(x); len += x.length; }
    function num(v) { return (Math.round(v * 100) / 100).toString(); }
    push(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34, 0x0A, 0x25, 0xE2, 0xE3, 0xCF, 0xD3, 0x0A]));   // %PDF-1.4 + binary marker
    var kids = [];
    for (i = 0; i < pages.length; i++) kids.push((3 + i * 3) + ' 0 R');
    offsets[1] = len; push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
    offsets[2] = len; push('2 0 obj\n<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + pages.length + ' >>\nendobj\n');
    for (i = 0; i < pages.length; i++) {
      var p = pages[i], land = p.w > p.h * 1.15, PW = land ? 842 : 595, PH = land ? 595 : 842, M = 18;
      var s = Math.min((PW - 2 * M) / p.w, (PH - 2 * M) / p.h), iw = p.w * s, ih = p.h * s, x = (PW - iw) / 2, y = (PH - ih) / 2;
      var content = 'q ' + num(iw) + ' 0 0 ' + num(ih) + ' ' + num(x) + ' ' + num(y) + ' cm /Im0 Do Q';
      var po = 3 + i * 3, co = po + 1, io = po + 2;
      offsets[po] = len; push(po + ' 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + PW + ' ' + PH + '] /Resources << /XObject << /Im0 ' + io + ' 0 R >> >> /Contents ' + co + ' 0 R >>\nendobj\n');
      offsets[co] = len; push(co + ' 0 obj\n<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream\nendobj\n');
      offsets[io] = len; push(io + ' 0 obj\n<< /Type /XObject /Subtype /Image /Width ' + p.w + ' /Height ' + p.h + ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + p.bytes.length + ' >>\nstream\n');
      push(p.bytes); push('\nendstream\nendobj\n');
    }
    n = 3 + pages.length * 3;
    var xref = len;
    push('xref\n0 ' + n + '\n0000000000 65535 f \n');
    for (i = 1; i < n; i++) push(('0000000000' + offsets[i]).slice(-10) + ' 00000 n \n');
    push('trailer\n<< /Size ' + n + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
    var out = new Uint8Array(len), at = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], at); at += parts[i].length; }
    return out;
  }

  async function imageToJpeg(file) {
    var bmp = await createImageBitmap(file);                       // applies the photo's rotation (EXIF)
    var s = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    var w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
    var c = document.createElement('canvas'); c.width = w; c.height = h;
    var g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    var blob = await new Promise(function (r) { c.toBlob(r, 'image/jpeg', 0.82); });
    if (!blob) throw new Error('This photo could not be read.');
    return { bytes: new Uint8Array(await blob.arrayBuffer()), w: w, h: h };
  }
  async function imageToPdfFile(file) {
    var j = await imageToJpeg(file);
    return new File([buildPdfFromJpegs([j])], baseName(file.name) + '.pdf', { type: 'application/pdf' });
  }

  /* ---- server calls ---- */
  function cfg() { return root.IDT_CONFIG || {}; }
  async function api(action, payload) {
    var url = cfg().API_URL || '';
    if (!/^https:\/\/script\.google\.com\//.test(url)) throw new Error('This app is not set up yet (config.js needs the Apps Script URL).');
    var res;
    try { res = await fetch(url, { method: 'POST', body: JSON.stringify(Object.assign({ action: action }, payload || {})), redirect: 'follow' }); }
    catch (e) { throw new Error('Could not reach IndDeTax. Check your internet connection and try again.'); }
    try { return await res.json(); } catch (e) { throw new Error('Unexpected reply from IndDeTax. Please try again.'); }
  }
  function toDataUrl(file) {
    return new Promise(function (ok, no) {
      var r = new FileReader(); r.onload = function () { ok(String(r.result)); }; r.onerror = function () { no(new Error('Could not read ' + file.name)); };
      r.readAsDataURL(file);
    });
  }

  /* ---- shared-file inbox (filled by the service worker) ---- */
  async function loadInbox() {
    if (!root.caches) return { files: [], text: '' };
    var cache = await caches.open(INBOX), files = [], text = '', i;
    var metaRes = await cache.match(new Request(location.origin + new URL('./__inbox/meta', location.href).pathname));
    if (!metaRes) return { files: [], text: '' };
    var meta = await metaRes.json();
    if (Date.now() - (meta.at || 0) > 24 * 3600 * 1000) { await clearInbox(); return { files: [], text: '' }; }   // stale, unsent
    text = meta.text || '';
    for (i = 0; i < (meta.count || 0); i++) {
      var r = await cache.match(new Request(location.origin + new URL('./__inbox/' + i, location.href).pathname));
      if (!r) continue;
      var name = decodeURIComponent(r.headers.get('X-File-Name') || ('file-' + (i + 1)));
      files.push(new File([await r.arrayBuffer()], name, { type: r.headers.get('Content-Type') || '' }));
    }
    return { files: files, text: text };
  }
  async function clearInbox() {
    if (!root.caches) return;
    var cache = await caches.open(INBOX), keys = await cache.keys(), i;
    for (i = 0; i < keys.length; i++) await cache.delete(keys[i]);
  }

  /* =================================================================== UI */
  var S = { items: [], token: '', name: '', pan: '', step: 1, busy: false, doneCount: 0, uid: 0, timer: 0, text: '' };
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function ls(k, v) { try { if (v === undefined) return localStorage.getItem(k) || ''; if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { } return ''; }
  function msg(id, text, kind) { var e = $(id); if (!e) return; e.textContent = text || ''; e.className = 'msg ' + (kind || ''); e.style.display = text ? 'block' : 'none'; }

  function readyItems() { return S.items.filter(function (x) { return x.status === 'ready'; }); }
  function totals() { var r = readyItems(), t = 0; r.forEach(function (x) { t += x.file.size; }); return { n: r.length, bytes: t }; }
  function canSend() {
    var t = totals();
    return !S.busy && t.n > 0 && t.n <= MAX_FILES && t.bytes <= MAX_BYTES && !S.items.some(function (x) { return x.status === 'converting'; });
  }

  function render() {
    var has = S.items.length > 0, view = !S.token && has ? 'login' : (has ? 'files' : (S.doneCount ? 'done' : (!S.token ? 'login' : 'empty')));
    ['login', 'files', 'empty', 'done'].forEach(function (v) { $('view-' + v).style.display = v === view ? 'block' : 'none'; });
    $('who').textContent = S.token ? (S.name || 'Signed in') + (S.pan ? '  \u00B7  ' + S.pan : '') : '';
    $('signout').style.display = S.token ? 'inline-block' : 'none';
    var ok = /^https:\/\/script\.google\.com\//.test(cfg().API_URL || '');
    $('setup').style.display = ok ? 'none' : 'block';
    if (view === 'login') {
      $('login-wait').style.display = has ? 'block' : 'none';
      $('login-wait').textContent = has ? S.items.length + ' file(s) are waiting. Sign in once and they will be sent.' : '';
      $('step1').style.display = S.step === 1 ? 'block' : 'none';
      $('step2').style.display = S.step === 2 ? 'block' : 'none';
    }
    if (view === 'files') {
      var t = totals(), h = '';
      S.items.forEach(function (it) {
        var st = it.status === 'ready' ? '<span class="tag ok">' + (it.converted ? 'Photo \u2192 PDF' : 'Ready') + '</span>'
          : it.status === 'converting' ? '<span class="tag">Converting\u2026</span>' : '<span class="tag bad">Not sent</span>';
        h += '<li><div class="fn">' + esc(it.file.name) + '</div><div class="fs">' + fmtSize(it.file.size) + ' ' + st + '</div>' +
          (it.note ? '<div class="fnote">' + esc(it.note) + '</div>' : '') + '<button class="x" data-rm="' + it.id + '" aria-label="Remove">\u2715</button></li>';
      });
      $('list').innerHTML = h;
      var over = t.bytes > MAX_BYTES ? ' \u2013 over the 5 MB limit, remove some files' : (t.n > MAX_FILES ? ' \u2013 too many files (max 30)' : '');
      $('sum').textContent = t.n + ' file(s) \u00B7 ' + fmtSize(t.bytes) + ' of 5 MB' + over;
      $('sum').className = over ? 'sum warn' : 'sum';
      $('send').disabled = !canSend();
      $('send').textContent = S.busy ? 'Sending\u2026' : 'Send to IndDeTax';
    }
    if (view === 'done') $('done-n').textContent = S.doneCount + ' file(s) sent to your IndDeTax chat.';
  }

  function makeItem(f) {
    var c = classify(f), it = { id: ++S.uid, file: f, status: 'ready', note: '', converted: false };
    if (c.kind === 'image') { it.status = 'converting'; it.note = 'Turning the photo into a PDF\u2026'; }
    else if (c.kind === 'bad') { it.status = 'error'; it.note = (c.ext ? '.' + c.ext + ' files' : 'This file') + ' cannot be sent here. Allowed: PDF, Excel, CSV, TXT, ZIP and photos.'; }
    return it;
  }
  async function addFiles(files) {
    var fresh = files.map(makeItem);
    S.items = S.items.concat(fresh); render();
    for (var i = 0; i < fresh.length; i++) {
      var it = fresh[i]; if (it.status !== 'converting') continue;
      try { it.file = await imageToPdfFile(it.file); it.status = 'ready'; it.converted = true; it.note = ''; }
      catch (e) { it.status = 'error'; it.note = 'This photo could not be read. Try sending it as a PDF.'; }
      render();
    }
  }

  async function send() {
    if (!canSend()) return;
    S.busy = true; msg('files-msg', '', ''); render();
    try {
      var files = [], r = readyItems();
      for (var i = 0; i < r.length; i++) files.push({ name: r[i].file.name, data: await toDataUrl(r[i].file) });
      var res = await api('shareUpload', { token: S.token, message: $('note').value.trim(), files: files });
      if (res && res.ok) {
        await clearInbox(); S.items = []; S.doneCount = res.uploadedCount || files.length; $('note').value = '';
      } else if (res && res.authExpired) {
        S.token = ''; ls(K_TOKEN, null); S.step = 1; msg('login-msg', 'Please sign in again to send your files.', 'err');
      } else msg('files-msg', (res && res.error) || 'Could not send. Please try again.', 'err');
    } catch (e) { msg('files-msg', e.message || String(e), 'err'); }
    S.busy = false; render();
  }

  function startResend(sec) {
    clearInterval(S.timer); var b = $('resend');
    b.disabled = true; b.textContent = 'Resend code in ' + sec + 's';
    S.timer = setInterval(function () {
      sec--; if (sec <= 0) { clearInterval(S.timer); b.disabled = false; b.textContent = 'Resend code'; } else b.textContent = 'Resend code in ' + sec + 's';
    }, 1000);
  }
  async function sendCode() {
    var pan = $('pan').value.trim().toUpperCase();
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(pan)) { msg('login-msg', 'Enter a valid 10-character PAN.', 'err'); return; }
    msg('login-msg', '', ''); $('getcode').disabled = true;
    try {
      var r = await api('requestOtp', { pan: pan });
      if (r && r.ok) { S.step = 2; S.pan = ''; $('otp').value = ''; msg('login-msg', r.message || 'A code was sent to your registered email.', 'ok'); startResend(60); render(); $('otp').focus(); }
      else msg('login-msg', (r && r.error) || 'Could not send the code.', 'err');
    } catch (e) { msg('login-msg', e.message, 'err'); }
    $('getcode').disabled = false;
  }
  async function verify() {
    var pan = $('pan').value.trim().toUpperCase(), otp = $('otp').value.trim();
    if (!/^[0-9]{6}$/.test(otp)) { msg('login-msg', 'Enter the 6-digit code.', 'err'); return; }
    msg('login-msg', '', ''); $('verify').disabled = true;
    try {
      var r = await api('verifyShareOtp', { pan: pan, otp: otp });
      if (r && r.ok && r.token) {
        S.token = r.token; S.name = r.clientName || ''; S.pan = r.pan || ''; ls(K_TOKEN, S.token); ls(K_NAME, S.name); ls(K_PAN, S.pan);
        S.step = 1; msg('login-msg', '', ''); render();
      } else msg('login-msg', (r && r.error) || 'Could not verify the code.', 'err');
    } catch (e) { msg('login-msg', e.message, 'err'); }
    $('verify').disabled = false;
  }
  async function signOut() {
    var t = S.token; S.token = ''; S.name = ''; S.pan = ''; ls(K_TOKEN, null); ls(K_NAME, null); ls(K_PAN, null);
    try { if (t) await api('shareLogout', { token: t }); } catch (e) { }
    render();
  }

  async function init() {
    S.token = ls(K_TOKEN); S.name = ls(K_NAME); S.pan = ls(K_PAN);
    $('getcode').onclick = sendCode; $('verify').onclick = verify; $('resend').onclick = sendCode;
    $('back').onclick = function () { S.step = 1; msg('login-msg', '', ''); render(); };
    $('send').onclick = send; $('signout').onclick = signOut;
    $('discard').onclick = async function () { await clearInbox(); S.items = []; render(); };
    $('again').onclick = function () { S.doneCount = 0; render(); };
    $('list').onclick = function (e) { var id = e.target && e.target.getAttribute && e.target.getAttribute('data-rm'); if (!id) return; S.items = S.items.filter(function (x) { return String(x.id) !== id; }); render(); };
    var portal = cfg().PORTAL_URL || cfg().API_URL || '#';
    ['open-portal', 'open-portal2'].forEach(function (i) { if ($(i)) $(i).href = portal; });
    var deferred = null;
    window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); deferred = e; $('install').style.display = 'inline-block'; });
    $('install').onclick = async function () { if (!deferred) return; deferred.prompt(); try { await deferred.userChoice; } catch (e) { } deferred = null; $('install').style.display = 'none'; };
    if ('serviceWorker' in navigator) { try { await navigator.serviceWorker.register('./sw.js'); } catch (e) { } }
    try {
      var inbox = await loadInbox(); S.text = inbox.text;
      if (inbox.files.length) await addFiles(inbox.files);
      else if (/[?&]shared=1/.test(location.search)) msg('empty-msg', 'No file was received. Please share a document (PDF, Excel, CSV, TXT, ZIP or a photo).', 'err');
    } catch (e) { }
    if (history.replaceState && /[?&]shared=1/.test(location.search)) history.replaceState(null, '', location.pathname);
    if (S.token) {                                   // quietly confirm the link is still valid
      try { var st = await api('shareStatus', { token: S.token }); if (st && st.authExpired) { S.token = ''; ls(K_TOKEN, null); } else if (st && st.ok) { S.name = st.clientName || S.name; S.pan = st.pan || S.pan; } } catch (e) { }
    }
    render();
  }

  var api_ = { ALLOWED: ALLOWED, classify: classify, extOf: extOf, fmtSize: fmtSize, buildPdfFromJpegs: buildPdfFromJpegs, baseName: baseName, MAX_BYTES: MAX_BYTES, MAX_FILES: MAX_FILES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api_;
  root.IDT_SHARE = api_;
  if (root.document && !root.__IDT_NO_INIT__) {
    if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', init); else init();
  }
})(typeof window !== 'undefined' ? window : globalThis);
