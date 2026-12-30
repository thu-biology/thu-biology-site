/**
 * 東海大學生命科學系系網：老師編輯頁與系辦管理區（Google Apps Script 網頁應用程式）
 *
 * 運作方式
 * - 老師用學校 Google 帳號登入（部署時設定「網域內的使用者」才能開），只能看到、改到自己的資料。
 * - 老師送出的修改先存在雲端硬碟的暫存資料夾，系辦按「核可」後才寫進 GitHub 的 data/*.json，
 *   GitHub Actions 再自動重建網站。
 * - 系辦管理員可以核可／退回、管理老師名單、發公告、換首頁圖片；管理員名單只有部署者（擁有者）能改。
 *
 * 安裝步驟見 editor/README.md。所有資料檢查都在這裡（伺服器端）做，網頁上的按鈕只是介面。
 */

var CFG_KEYS = ['GITHUB_TOKEN', 'REPO', 'BRANCH', 'SITE_BASE', 'ALLOWED_DOMAINS'];
var TITLES = ['教授', '副教授', '助理教授', '講師', '特聘教授', '終身特聘教授', '講座教授'];
var MAX_IMG_BYTES = 3 * 1024 * 1024;

// ------------------------------------------------------------------ 網頁
function doGet() {
  return HtmlService.createHtmlOutputFromFile('App')
    .setTitle('生命科學系系網｜資料更新')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// ------------------------------------------------------------------ 設定與身分
function props_() { return PropertiesService.getScriptProperties(); }

function cfg_() {
  var p = props_().getProperties();
  return {
    token: p.GITHUB_TOKEN || '',
    repo: p.REPO || '',
    branch: p.BRANCH || 'main',
    siteBase: (p.SITE_BASE || '').replace(/\/?$/, '/'),
    domains: (p.ALLOWED_DOMAINS || 'go.thu.edu.tw,thu.edu.tw').split(',').map(function (s) { return s.trim().toLowerCase(); }).filter(String)
  };
}

function jsonProp_(key, dflt) {
  var v = props_().getProperty(key);
  try { return v ? JSON.parse(v) : dflt; } catch (e) { return dflt; }
}

function setJsonProp_(key, val) { props_().setProperty(key, JSON.stringify(val)); }

function myEmail_() { return String(Session.getActiveUser().getEmail() || '').toLowerCase(); }

function ownerEmail_() { return String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); }

function isOwner_(email) { return !!email && email === ownerEmail_(); }

function isAdmin_(email) {
  if (!email) return false;
  return isOwner_(email) || jsonProp_('ADMINS', []).indexOf(email) >= 0;
}

function domainOk_(email) {
  var d = email.split('@')[1] || '';
  return cfg_().domains.indexOf(d) >= 0;
}

/** 依登入帳號找老師：先看系辦設定的對應，再比對 @ 前面的帳號名稱是否與系網上的 Email 相同 */
function slugFor_(email, people) {
  if (!email) return '';
  var logins = jsonProp_('LOGINS', {});
  for (var s in logins) {
    if ((logins[s] || []).indexOf(email) >= 0) return s;
  }
  if (!domainOk_(email)) return '';
  var local = email.split('@')[0];
  var hit = '';
  (people.faculty || []).forEach(function (f) {
    var fe = String(f.email || '').toLowerCase();
    if (fe === email || (fe.split('@')[0] === local && domainOk_(fe))) hit = f.slug;
  });
  return hit;
}

function requireUser_() {
  var email = myEmail_();
  if (!email) throw new Error('請用學校的 Google 帳號登入後再開啟這個網頁。');
  return email;
}

function requireAdmin_() {
  var email = requireUser_();
  if (!isAdmin_(email)) throw new Error('這個功能只有系辦管理員能用。');
  return email;
}

function requireOwner_() {
  var email = requireUser_();
  if (!isOwner_(email)) throw new Error('只有網站擁有者能做這件事。');
  return email;
}

function ready_() {
  var c = cfg_();
  if (!c.token || !c.repo) throw new Error('系網編輯頁還沒設定完成，請通知系辦。');
  return c;
}

// ------------------------------------------------------------------ GitHub
function gh_(method, path, body, raw) {
  var c = ready_();
  var opt = {
    method: method, muteHttpExceptions: true,
    headers: {
      Authorization: 'Bearer ' + c.token,
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    }
  };
  if (body) { opt.contentType = 'application/json'; opt.payload = JSON.stringify(body); }
  var url = 'https://api.github.com/repos/' + c.repo + path;
  var r = UrlFetchApp.fetch(url, opt);
  var code = r.getResponseCode();
  if (code >= 300) {
    var err = new Error('GitHub 回應 ' + code + '：' + r.getContentText().slice(0, 300));
    err.status = code;
    throw err;
  }
  return raw ? r.getContentText('UTF-8') : (r.getContentText() ? JSON.parse(r.getContentText()) : {});
}

function readText_(path) {
  return gh_('get', '/contents/' + encodeURI(path) + '?ref=' + encodeURIComponent(cfg_().branch), null, true);
}

function readJson_(path) {
  var t = readText_(path);
  return { data: JSON.parse(t), nl: /\n$/.test(t) };
}

function dumpJson_(obj, nl) { return JSON.stringify(obj, null, 2) + (nl ? '\n' : ''); }

function listImg_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('imglist');
  if (hit) return JSON.parse(hit);
  var names = [];
  try {
    names = gh_('get', '/contents/assets/img?ref=' + encodeURIComponent(cfg_().branch))
      .filter(function (x) { return x.type === 'file'; }).map(function (x) { return x.name; });
  } catch (e) { names = []; }
  cache.put('imglist', JSON.stringify(names), 300);
  return names;
}

/**
 * 一次提交多個檔案（同一個 commit）。files：[{path, text}|{path, b64}|{path, copyFrom}|{path, remove:true}]
 * build(fresh) 每次都從最新的 main 重新讀資料再套用修改；有人同時更新造成衝突時自動重試。
 */
function commit_(message, build) {
  var c = ready_();
  for (var attempt = 0; attempt < 3; attempt++) {
    var ref = gh_('get', '/git/ref/heads/' + c.branch);
    var head = ref.object.sha;
    var base = gh_('get', '/git/commits/' + head);
    var files = build();
    var tree = files.map(function (f) {
      if (f.remove) return { path: f.path, mode: '100644', type: 'blob', sha: null };
      if (f.copyFrom) {
        var info = gh_('get', '/contents/' + encodeURI(f.copyFrom) + '?ref=' + head);
        return { path: f.path, mode: '100644', type: 'blob', sha: info.sha };
      }
      var blob = f.b64 !== undefined
        ? gh_('post', '/git/blobs', { content: f.b64, encoding: 'base64' })
        : gh_('post', '/git/blobs', { content: Utilities.base64Encode(f.text, Utilities.Charset.UTF_8), encoding: 'base64' });
      return { path: f.path, mode: '100644', type: 'blob', sha: blob.sha };
    });
    var t = gh_('post', '/git/trees', { base_tree: base.tree.sha, tree: tree });
    var cm = gh_('post', '/git/commits', { message: message, tree: t.sha, parents: [head] });
    try {
      gh_('patch', '/git/refs/heads/' + c.branch, { sha: cm.sha, force: false });
      CacheService.getScriptCache().remove('imglist');
      return cm.sha;
    } catch (e) {
      if (e.status !== 422 || attempt === 2) throw e;
      Utilities.sleep(1500);
    }
  }
}

// ------------------------------------------------------------------ 共用小工具
function clip_(s, n) { return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n); }

function okUrl_(u) {
  u = clip_(u, 300);
  if (!u) return '';
  if (!/^https?:\/\/[^\s"'<>]+$/i.test(u)) throw new Error('網址要以 http:// 或 https:// 開頭：' + u);
  return u;
}

function normDoi_(d) {
  return clip_(d, 200).toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '').replace(/^doi:\s*/, '');
}

function today_() { return Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd'); }

/** 網頁縮好的 JPEG（data:image/jpeg;base64,...）→ base64 */
function imgB64_(dataUrl) {
  var m = /^data:image\/jpeg;base64,([A-Za-z0-9+\/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('照片格式不對，請重新選一張照片。');
  if (m[1].length * 0.75 > MAX_IMG_BYTES) throw new Error('照片太大，請換一張。');
  return m[1];
}

function photoUrl_(key, source, imgs, siteBase) {
  var exts = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
  for (var i = 0; i < exts.length; i++) {
    if (imgs.indexOf(key + exts[i]) >= 0) return siteBase + 'assets/img/' + key + exts[i];
  }
  return /^https?:\/\//.test(source || '') ? source : '';
}

function splitTitle_(t) {
  t = String(t || '');
  var i = t.indexOf('兼');
  return i > 0 ? { base: t.slice(0, i), extra: t.slice(i + 1) } : { base: t, extra: '' };
}

function findFaculty_(people, slug) {
  for (var i = 0; i < people.faculty.length; i++) if (people.faculty[i].slug === slug) return people.faculty[i];
  return null;
}

function notify_(to, subject, body) {
  try {
    to = (to || []).filter(function (x) { return /^[^@\s]+@[^@\s]+$/.test(x); });
    if (to.length) MailApp.sendEmail({ to: to.join(','), subject: subject, body: body, name: '生命科學系系網' });
  } catch (e) { console.warn('寄信失敗：' + e); }
}

function adminEmails_() {
  var a = jsonProp_('ADMINS', []).slice();
  if (a.indexOf(ownerEmail_()) < 0) a.push(ownerEmail_());
  return a;
}

function appUrl_() { try { return ScriptApp.getService().getUrl(); } catch (e) { return ''; } }

// ------------------------------------------------------------------ 給網頁用：我是誰
function getMe() {
  var email = myEmail_();
  var c = cfg_();
  var res = { email: email, owner: isOwner_(email), admin: isAdmin_(email), slug: '', name: '', configured: !!(c.token && c.repo) };
  if (!email) return res;
  if (!res.configured) return res;
  var people = readJson_('data/people.json').data;
  res.slug = slugFor_(email, people);
  var f = res.slug && findFaculty_(people, res.slug);
  res.name = f ? f.name : '';
  return res;
}

/** 擁有者第一次打開時的設定畫面 */
function saveSetup(form) {
  requireOwner_();
  var repo = clip_(form.repo, 100);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('GitHub 專案要寫成「帳號/專案名稱」。');
  var p = { REPO: repo, BRANCH: clip_(form.branch, 50) || 'main', SITE_BASE: okUrl_(form.siteBase) };
  if (form.token) p.GITHUB_TOKEN = clip_(form.token, 300);
  if (form.domains) p.ALLOWED_DOMAINS = clip_(form.domains, 200);
  props_().setProperties(p);
  gh_('get', '');  // 試連一次，金鑰或專案名稱錯會在這裡報錯
  pendingFolder_();
  return getSetup();
}

function getSetup() {
  requireOwner_();
  var c = cfg_();
  return { repo: c.repo, branch: c.branch, siteBase: c.siteBase, domains: c.domains.join(','), hasToken: !!c.token };
}

// ------------------------------------------------------------------ 老師資料
function teacherView_(f, pubs, imgs, siteBase) {
  var sch = f.scholar || {};
  var t = splitTitle_(f.title);
  var excl = (sch.exclude_doi || []).map(normDoi_);
  var list = (pubs || []).filter(function (p) { return !p.doi || excl.indexOf(normDoi_(p.doi)) < 0; });
  (sch.extra || []).forEach(function (x) {
    if (!list.some(function (p) { return p.doi && x.doi && normDoi_(p.doi) === normDoi_(x.doi); })) list.push(x);
  });
  list.sort(function (a, b) { return String(b.date || b.year || '') < String(a.date || a.year || '') ? -1 : 1; });
  return {
    slug: f.slug, name: f.name, name_en: f.name_en, group: f.group,
    title: f.title, titleBase: t.base, titleExtra: t.extra, titles: TITLES,
    expertise: f.expertise || [], ext: f.ext || '', website: f.website || '', email: f.email || '',
    orcid: sch.orcid || '', google_scholar: sch.google_scholar || '', confirmed: sch.confirmed || '',
    photo: photoUrl_(f.slug, f.photo || f.photo_source, imgs, siteBase),
    lab_photos: (f.lab_photos || []).map(function (x) {
      return { file: x.file, caption: x.caption, credit: x.credit || '', year: x.year || '', url: siteBase + 'assets/img/lab/' + x.file };
    }),
    pubs: list.slice(0, 30).map(function (p) { return { year: p.year, title: p.title, journal: p.journal || '', doi: p.doi || '' }; })
  };
}

function getTeacher(slug) {
  var email = requireUser_();
  ready_();
  var people = readJson_('data/people.json').data;
  var mine = slugFor_(email, people);
  if (!slug) slug = mine;
  if (slug !== mine && !isAdmin_(email)) throw new Error('只能修改自己的資料。');
  var f = findFaculty_(people, slug);
  if (!f) throw new Error('系網上找不到您的資料。若您的學校帳號和系網上的 Email 不同，請請系辦在「老師名單」幫您設定登入帳號。');
  var pubs = readJson_('data/publications.json').data.by_teacher[slug] || [];
  return teacherView_(f, pubs, listImg_(), cfg_().siteBase);
}

/** 補論文：貼 DOI，從 Crossref 帶出標題與期刊 */
function lookupDoi(doi) {
  requireUser_();
  doi = normDoi_(doi);
  if (!/^10\.\d{4,9}\/\S+$/.test(doi)) throw new Error('DOI 看起來不對，應該像 10.1038/s41467-022-30165-2。');
  var r = UrlFetchApp.fetch('https://api.crossref.org/works/' + encodeURIComponent(doi), { muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('查不到這個 DOI，請確認後再試。');
  var m = JSON.parse(r.getContentText()).message || {};
  var parts = ((m['published-print'] || m['published-online'] || m.issued || {})['date-parts'] || [[]])[0];
  var y = parts[0] || '';
  var pad = function (n) { return ('0' + n).slice(-2); };
  return {
    doi: doi,
    title: clip_(String((m.title || [''])[0]).replace(/<[^>]+>/g, ''), 400),
    journal: clip_((m['container-title'] || [''])[0], 200),
    year: y ? Number(y) : '',
    date: y && parts[1] ? y + '-' + pad(parts[1]) + '-' + pad(parts[2] || 1) : ''
  };
}

/** 整理老師送出的修改，只留允許改的欄位 */
function cleanEdit_(e) {
  var out = {};
  if (e.titleBase !== undefined) {
    if (TITLES.indexOf(e.titleBase) < 0) throw new Error('職稱請從選單選。');
    var ex = clip_(e.titleExtra, 40).replace(/^兼/, '');
    out.title = e.titleBase + (ex ? '兼' + ex : '');
  }
  if (e.expertise !== undefined) {
    out.expertise = (e.expertise || []).map(function (x) { return clip_(x, 40); }).filter(String).slice(0, 12);
  }
  if (e.ext !== undefined) out.ext = clip_(e.ext, 80);
  if (e.website !== undefined) out.website = okUrl_(e.website);
  if (e.google_scholar !== undefined) out.google_scholar = okUrl_(e.google_scholar);
  if (e.orcid !== undefined) {
    var o = clip_(e.orcid, 40).replace(/^https?:\/\/orcid\.org\//, '');
    if (o && !/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(o)) throw new Error('ORCID 應該像 0000-0002-1825-0097。');
    out.orcid = o;
  }
  if (e.confirm) out.confirm = true;
  out.exclude = (e.exclude || []).map(normDoi_).filter(function (d) { return /^10\./.test(d); }).slice(0, 50);
  out.extra = (e.extra || []).map(function (x) {
    var d = normDoi_(x.doi);
    if (!/^10\./.test(d)) return null;
    return { year: Number(x.year) || '', date: /^\d{4}-\d{2}-\d{2}$/.test(x.date || '') ? x.date : '', title: clip_(x.title, 400), journal: clip_(x.journal, 200), doi: d };
  }).filter(function (x) { return x && x.title; }).slice(0, 20);
  out.labRemove = (e.labRemove || []).map(function (x) { return clip_(x, 120); }).slice(0, 20);
  out.photo = e.photo ? imgB64_(e.photo) : '';
  out.labAdd = (e.labAdd || []).slice(0, 6).map(function (x) {
    return { b64: imgB64_(x.image), caption: clip_(x.caption, 200), credit: clip_(x.credit, 80), year: clip_(x.year, 10) };
  });
  out.labAdd.forEach(function (x) { if (!x.caption) throw new Error('實驗室照片請寫一句說明。'); });
  return out;
}

/** 把修改套到最新的 people.json；回傳要提交的檔案 */
function applyEdit_(slug, ed) {
  var pj = readJson_('data/people.json');
  var f = findFaculty_(pj.data, slug);
  if (!f) throw new Error('找不到這位老師：' + slug);
  var sch = f.scholar = f.scholar || {};
  var files = [];
  ['title', 'expertise', 'ext', 'website'].forEach(function (k) { if (ed[k] !== undefined) f[k] = ed[k]; });
  if (ed.orcid !== undefined) sch.orcid = ed.orcid;
  if (ed.google_scholar !== undefined) { if (ed.google_scholar) sch.google_scholar = ed.google_scholar; else delete sch.google_scholar; }
  if (ed.confirm && sch.orcid) sch.confirmed = today_();
  sch.exclude_doi = sch.exclude_doi || [];
  ed.exclude.forEach(function (d) {
    if (sch.exclude_doi.map(normDoi_).indexOf(d) < 0) sch.exclude_doi.push(d);
    sch.extra = (sch.extra || []).filter(function (x) { return normDoi_(x.doi) !== d; });
  });
  if (ed.extra.length) {
    sch.extra = sch.extra || [];
    ed.extra.forEach(function (x) {
      if (!sch.extra.some(function (y) { return normDoi_(y.doi) === x.doi; })) sch.extra.push(x);
      sch.exclude_doi = sch.exclude_doi.filter(function (d) { return normDoi_(d) !== x.doi; });
    });
  }
  if (ed.photo) {
    var imgs = listImg_();
    ['.jpeg', '.png', '.webp', '.gif'].forEach(function (x) { if (imgs.indexOf(slug + x) >= 0) files.push({ path: 'assets/img/' + slug + x, remove: true }); });
    files.push({ path: 'assets/img/' + slug + '.jpg', b64: ed.photo });
    delete f.photo;
  }
  if (ed.labRemove.length) f.lab_photos = (f.lab_photos || []).filter(function (x) { return ed.labRemove.indexOf(x.file) < 0; });
  if (ed.labAdd.length) {
    f.lab_photos = f.lab_photos || [];
    var n = 0;
    f.lab_photos.forEach(function (x) { var m = new RegExp('^' + slug + '-(\\d+)\\.').exec(x.file); if (m) n = Math.max(n, Number(m[1])); });
    var stamp = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyyMMddHHmm');
    ed.labAdd.forEach(function (x) {
      n += 1;
      var file = slug + '-' + n + '-' + stamp + '.jpg';
      files.push({ path: 'assets/img/lab/' + file, b64: x.b64 });
      f.lab_photos.push({ file: file, caption: x.caption, credit: x.credit, year: x.year });
    });
  }
  files.push({ path: 'data/people.json', text: dumpJson_(pj.data, pj.nl) });
  return { files: files, name: f.name };
}

function summary_(ed, before) {
  var s = [];
  if (ed.title !== undefined && ed.title !== before.title) s.push('職稱：' + before.title + ' → ' + ed.title);
  if (ed.expertise !== undefined && ed.expertise.join('、') !== before.expertise.join('、')) s.push('專長：' + before.expertise.join('、') + ' → ' + ed.expertise.join('、'));
  if (ed.ext !== undefined && ed.ext !== before.ext) s.push('分機：' + (before.ext || '（空白）') + ' → ' + (ed.ext || '（空白）'));
  if (ed.website !== undefined && ed.website !== before.website) s.push('實驗室網站：' + (before.website || '（空白）') + ' → ' + (ed.website || '（空白）'));
  if (ed.orcid !== undefined && ed.orcid !== before.orcid) s.push('ORCID：' + (before.orcid || '（空白）') + ' → ' + (ed.orcid || '（空白）'));
  if (ed.google_scholar !== undefined && ed.google_scholar !== before.google_scholar) s.push('Google Scholar：' + (ed.google_scholar || '（移除）'));
  if (ed.confirm) s.push('確認 ORCID 與論文清單正確');
  ed.exclude.forEach(function (d) {
    var p = before.pubs.filter(function (x) { return normDoi_(x.doi) === d; })[0];
    s.push('移除不是自己的論文：' + (p ? p.year + ' ' + p.title : d));
  });
  ed.extra.forEach(function (x) { s.push('補上論文：' + x.year + ' ' + x.title + '（' + x.journal + '）'); });
  if (ed.photo) s.push('換大頭照');
  ed.labRemove.forEach(function (x) { s.push('刪除實驗室照片：' + x); });
  ed.labAdd.forEach(function (x) { s.push('新增實驗室照片：' + x.caption); });
  return s;
}

// ------------------------------------------------------------------ 待核可（存在雲端硬碟）
function pendingFolder_() {
  var id = props_().getProperty('PENDING_FOLDER');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { } }
  var f = DriveApp.createFolder('生科系系網｜老師送出的修改（請勿分享）');
  props_().setProperty('PENDING_FOLDER', f.getId());
  return f;
}

function subFolder_(name) {
  var root = pendingFolder_();
  var it = root.getFoldersByName(name);
  return it.hasNext() ? it.next() : root.createFolder(name);
}

function submitTeacherEdit(slug, edit) {
  var email = requireUser_();
  ready_();
  var people = readJson_('data/people.json').data;
  var mine = slugFor_(email, people);
  var admin = isAdmin_(email);
  if (slug !== mine && !admin) throw new Error('只能修改自己的資料。');
  var f = findFaculty_(people, slug);
  if (!f) throw new Error('找不到這位老師。');
  var ed = cleanEdit_(edit || {});
  var before = teacherView_(f, readJson_('data/publications.json').data.by_teacher[slug] || [], [], '');
  var sum = summary_(ed, before);
  if (!sum.length) throw new Error('沒有偵測到任何修改。');
  if (admin) {  // 系辦管理員代為修改：直接上線
    commit_('系網編輯頁：' + f.name + ' 資料更新（' + email + '）', function () { return applyEdit_(slug, ed).files; });
    return { done: true, summary: sum };
  }
  var id = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyyMMdd-HHmmss') + '-' + slug;
  subFolder_('待核可').createFile(id + '.json', JSON.stringify({ id: id, at: new Date().toISOString(), by: email, slug: slug, name: f.name, edit: ed, summary: sum }), 'application/json');
  notify_(adminEmails_(), '系網：' + f.name + ' 老師送出資料修改',
    f.name + ' 老師送出了系網資料修改：\n\n- ' + sum.join('\n- ') + '\n\n請到系網編輯頁的「待核可」按核可或退回：\n' + appUrl_());
  return { done: false, summary: sum };
}

function listPending() {
  requireAdmin_();
  var out = [];
  var it = subFolder_('待核可').getFiles();
  while (it.hasNext()) {
    var file = it.next();
    try {
      var x = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
      out.push({ id: x.id, at: x.at, by: x.by, name: x.name, slug: x.slug, summary: x.summary, photo: x.edit.photo ? 'data:image/jpeg;base64,' + x.edit.photo : '' });
    } catch (e) { }
  }
  return out.sort(function (a, b) { return a.at < b.at ? -1 : 1; });
}

function takePending_(id) {
  var it = subFolder_('待核可').getFilesByName(String(id).replace(/[^\w-]/g, '') + '.json');
  if (!it.hasNext()) throw new Error('這筆修改已經處理過了。');
  var file = it.next();
  return { file: file, x: JSON.parse(file.getBlob().getDataAsString('UTF-8')) };
}

function approve(id) {
  var me = requireAdmin_();
  var p = takePending_(id);
  commit_('系網編輯頁：' + p.x.name + ' 資料更新（' + p.x.by + ' 送出，' + me + ' 核可）', function () { return applyEdit_(p.x.slug, p.x.edit).files; });
  p.file.moveTo(subFolder_('已核可'));
  notify_([p.x.by], '系網：您的資料修改已核可', '您送出的系網資料修改已經核可，幾分鐘後會出現在網站上：\n\n- ' + p.x.summary.join('\n- '));
  return listPending();
}

function reject(id, reason) {
  var me = requireAdmin_();
  var p = takePending_(id);
  reason = clip_(reason, 300);
  p.file.moveTo(subFolder_('已退回'));
  notify_([p.x.by], '系網：您的資料修改需要調整',
    '您送出的系網資料修改，系辦請您再看一下' + (reason ? '：\n' + reason : '。') + '\n\n您送出的內容：\n- ' + p.x.summary.join('\n- ') +
    '\n\n可以再從這裡修改送出：\n' + appUrl_());
  return listPending();
}

// ------------------------------------------------------------------ 老師名單
function listTeachers() {
  requireAdmin_();
  var people = readJson_('data/people.json').data;
  var logins = jsonProp_('LOGINS', {});
  var imgs = listImg_(), base = cfg_().siteBase;
  return {
    groups: people.groups,
    titles: TITLES,
    faculty: people.faculty.map(function (f) {
      return { slug: f.slug, name: f.name, title: f.title, group: f.group, email: f.email || '', logins: logins[f.slug] || [], photo: photoUrl_(f.slug, f.photo || f.photo_source, imgs, base) };
    }),
    retired: (people.retired || []).map(function (r) { return { id: r.id, name: r.name, title: r.title }; })
  };
}

function slugify_(en) {
  return String(en || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
}

function addTeacher(form) {
  var me = requireAdmin_();
  var name = clip_(form.name, 20), en = clip_(form.name_en, 60);
  if (!name || !en) throw new Error('請填中文和英文姓名。');
  if (TITLES.indexOf(form.title) < 0) throw new Error('職稱請從選單選。');
  var email = clip_(form.email, 80).toLowerCase();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Email 格式不對。');
  var slug = slugify_(en);
  if (!slug) throw new Error('英文姓名請用英文字母。');
  commit_('系網編輯頁：新增老師 ' + name + '（' + me + '）', function () {
    var pj = readJson_('data/people.json');
    if (findFaculty_(pj.data, slug)) throw new Error('已經有這位老師了。');
    if (!pj.data.groups.some(function (g) { return g.id === form.group; })) throw new Error('請選組別。');
    var rec = {
      name: name, name_en: en, slug: slug, title: form.title, group: form.group,
      expertise: (form.expertise || []).map(function (x) { return clip_(x, 40); }).filter(String),
      email: email, ext: clip_(form.ext, 80), website: '',
      scholar: { orcid: '', openalex: [], tunghai_only: true, exclude_doi: [], extra: [] },
      photo_source: ''
    };
    var fac = pj.data.faculty, at = fac.length;
    for (var i = fac.length - 1; i >= 0; i--) { if (fac[i].group === rec.group) { at = i + 1; break; } }
    fac.splice(at, 0, rec);
    return [{ path: 'data/people.json', text: dumpJson_(pj.data, pj.nl) }];
  });
  return listTeachers();
}

function nextId_(list, prefix) {
  var n = 0;
  (list || []).forEach(function (x) { var m = new RegExp('^' + prefix + '-(\\d+)$').exec(x.id || ''); if (m) n = Math.max(n, Number(m[1])); });
  return prefix + '-' + ('0' + (n + 1)).slice(-2);
}

function localPhoto_(key) {
  var imgs = listImg_();
  var ex = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].filter(function (x) { return imgs.indexOf(key + x) >= 0; })[0];
  return ex ? 'assets/img/' + key + ex : '';
}

function retireTeacher(slug) {
  var me = requireAdmin_();
  commit_('系網編輯頁：' + slug + ' 改列退休教師（' + me + '）', function () {
    var pj = readJson_('data/people.json');
    var f = findFaculty_(pj.data, slug);
    if (!f) throw new Error('找不到這位老師。');
    var id = nextId_(pj.data.retired, 'retired');
    pj.data.faculty = pj.data.faculty.filter(function (x) { return x.slug !== slug; });
    pj.data.retired = pj.data.retired || [];
    pj.data.retired.push({ id: id, name: f.name, title: splitTitle_(f.title).base, affiliation: '', expertise: f.expertise || [], photo_source: f.photo_source || '' });
    var files = [{ path: 'data/people.json', text: dumpJson_(pj.data, pj.nl) }];
    var ph = localPhoto_(slug);
    if (ph) files.push({ path: 'assets/img/' + id + ph.slice(ph.lastIndexOf('.')), copyFrom: ph });
    return files;
  });
  return listTeachers();
}

function memorialize(id, years, tribute) {
  var me = requireAdmin_();
  commit_('系網編輯頁：' + id + ' 移到懷念師長（' + me + '）', function () {
    var pj = readJson_('data/people.json');
    var r = (pj.data.retired || []).filter(function (x) { return x.id === id; })[0];
    if (!r) throw new Error('找不到這位退休老師。');
    var nid = nextId_(pj.data.memorial, 'memorial');
    pj.data.retired = pj.data.retired.filter(function (x) { return x.id !== id; });
    pj.data.memorial = pj.data.memorial || [];
    var rec = JSON.parse(JSON.stringify(r));
    rec.id = nid; rec.years = clip_(years, 20); rec.tribute = clip_(tribute, 600);
    pj.data.memorial.push(rec);
    var files = [{ path: 'data/people.json', text: dumpJson_(pj.data, pj.nl) }];
    var ph = localPhoto_(id);
    if (ph) files.push({ path: 'assets/img/' + nid + ph.slice(ph.lastIndexOf('.')), copyFrom: ph });
    return files;
  });
  return listTeachers();
}

function setLogin(slug, emails) {
  requireAdmin_();
  var list = String(emails || '').split(/[,\s，、]+/).map(function (x) { return x.trim().toLowerCase(); }).filter(function (x) { return /^[^@\s]+@[^@\s]+$/.test(x); });
  var logins = jsonProp_('LOGINS', {});
  if (list.length) logins[slug] = list; else delete logins[slug];
  setJsonProp_('LOGINS', logins);
  return listTeachers();
}

function sendLoginLink(slug) {
  requireAdmin_();
  var people = readJson_('data/people.json').data;
  var f = findFaculty_(people, slug);
  if (!f) throw new Error('找不到這位老師。');
  var to = (jsonProp_('LOGINS', {})[slug] || [])[0] || f.email;
  if (!to) throw new Error('這位老師沒有 Email，請先設定登入帳號。');
  MailApp.sendEmail({
    to: to, name: '生命科學系系網', subject: '系網資料更新：請點連結確認您的個人頁',
    body: f.name + ' 老師您好：\n\n系網新增了老師自己更新資料的網頁，點下面的連結、用學校的 Google 帳號登入，就能換照片、改專長、整理論文清單。送出後由系辦核可上線。\n\n' +
      appUrl_() + '\n\n東海大學生命科學系 系辦'
  });
  return '已寄給 ' + to;
}

// ------------------------------------------------------------------ 公告
function newsCategories() {
  requireAdmin_();
  return readJson_('data/news.json').data.categories;
}

function postNews(form) {
  var me = requireAdmin_();
  var title = clip_(form.title, 120);
  if (!title) throw new Error('請填公告標題。');
  var body = String(form.body || '').split(/\n+/).map(function (x) { return clip_(x, 2000); }).filter(String).slice(0, 30);
  if (!body.length) throw new Error('請填公告內文。');
  var dt = function (d) { return /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d : ''; };
  var imgs = (form.images || []).slice(0, 4).map(function (x) { return { b64: imgB64_(x.image), alt: clip_(x.alt, 120) || title }; });
  var link = clip_(form.linkUrl, 300) ? { label: clip_(form.linkLabel, 60) || '相關連結', url: okUrl_(form.linkUrl) } : null;
  var newId = '';
  commit_('系網編輯頁：新增消息「' + title + '」（' + me + '）', function () {
    var nj = readJson_('data/news.json');
    var cats = nj.data.categories.map(function (c) { return c.id; });
    if (cats.indexOf(form.category) < 0) throw new Error('請選公告類別。');
    var date = dt(form.date) || today_();
    var base = date.replace(/-/g, ''), k = 1;
    var ids = nj.data.items.map(function (x) { return x.id; });
    while (ids.indexOf(base + '-' + k) >= 0) k++;
    newId = base + '-' + k;
    var it = { id: newId, category: form.category, date: date, title: title };
    if (dt(form.deadline)) it.deadline = dt(form.deadline);
    if (dt(form.event_date)) it.event_date = dt(form.event_date);
    if (clip_(form.speaker, 80)) it.speaker = clip_(form.speaker, 80);
    if (form.pinned) it.pinned = true;
    it.body = body;
    var files = [];
    if (imgs.length) {
      it.images = imgs.map(function (x, i) {
        var iid = 'news-' + newId + '-' + (i + 1);
        files.push({ path: 'assets/img/' + iid + '.jpg', b64: x.b64 });
        return { id: iid, alt: x.alt };
      });
    }
    if (link) it.links = [link];
    it._核對 = '系網編輯頁由 ' + me + ' 於 ' + today_() + ' 發布。';
    var at = 0;
    for (var i = 0; i < nj.data.items.length; i++) { if (nj.data.items[i].category === form.category) { at = i; break; } }
    nj.data.items.splice(at, 0, it);
    files.push({ path: 'data/news.json', text: dumpJson_(nj.data, nj.nl) });
    return files;
  });
  return { id: newId, url: cfg_().siteBase + 'news-' + newId + '.html' };
}

// ------------------------------------------------------------------ 首頁圖片
function listHomeImages() {
  requireAdmin_();
  var site = readJson_('data/site.json').data;
  var imgs = listImg_(), base = cfg_().siteBase;
  var row = function (x, kind) { return { id: x.id, kind: kind, label: x.caption || x.label || x.id, url: photoUrl_(x.id, x.image_source, imgs, base) }; };
  return (site.hero_slides || []).map(function (x) { return row(x, '首頁輪播'); })
    .concat((site.quick_links || []).map(function (x) { return row(x, '快捷入口'); }));
}

function replaceHomeImage(id, dataUrl) {
  var me = requireAdmin_();
  var site = readJson_('data/site.json').data;
  var known = (site.hero_slides || []).concat(site.quick_links || []).some(function (x) { return x.id === id; });
  if (!known) throw new Error('找不到這張圖。');
  var b64 = imgB64_(dataUrl);
  commit_('系網編輯頁：更換首頁圖片 ' + id + '（' + me + '）', function () {
    var imgs = listImg_();
    var files = ['.jpeg', '.png', '.webp', '.gif'].filter(function (x) { return imgs.indexOf(id + x) >= 0; }).map(function (x) { return { path: 'assets/img/' + id + x, remove: true }; });
    files.push({ path: 'assets/img/' + id + '.jpg', b64: b64 });
    return files;
  });
  return listHomeImages();
}

// ------------------------------------------------------------------ 管理員（只有擁有者能改）
function listAdmins() {
  requireAdmin_();
  return { owner: ownerEmail_(), admins: jsonProp_('ADMINS', []), canEdit: isOwner_(myEmail_()) };
}

function addAdmin(email) {
  requireOwner_();
  email = clip_(email, 80).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Email 格式不對。');
  var a = jsonProp_('ADMINS', []);
  if (a.indexOf(email) < 0) a.push(email);
  setJsonProp_('ADMINS', a);
  return listAdmins();
}

function removeAdmin(email) {
  requireOwner_();
  setJsonProp_('ADMINS', jsonProp_('ADMINS', []).filter(function (x) { return x !== email; }));
  return listAdmins();
}
