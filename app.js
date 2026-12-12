/* メモ — GitHub に保存する自分用メモ */

const DEFAULTS = {
  repo: 'AkiAtMonash/PJ_Memo-Notes',
  branch: 'main',
  dir: 'memos'
};

const API = 'https://api.github.com';
const $ = (id) => document.getElementById(id);

const state = {
  cfg: null,
  token: '',
  notes: [],
  query: '',
  editing: null,
  syncing: false,
  lastSync: null,
  lastError: '',
  deferredInstall: null
};

/* ---------- 保存（IndexedDB） ---------- */

let dbPromise = null;

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('memo-db', 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('notes')) {
          const store = d.createObjectStore('notes', { keyPath: 'id' });
          store.createIndex('updated', 'updated');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function store(mode = 'readonly') {
  const d = await db();
  return d.transaction('notes', mode).objectStore('notes');
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function dbAll() {
  const s = await store();
  return wrap(s.getAll());
}

async function dbPut(note) {
  const s = await store('readwrite');
  return wrap(s.put(note));
}

async function dbDelete(id) {
  const s = await store('readwrite');
  return wrap(s.delete(id));
}

/* ---------- メモの形 ---------- */

const pad = (n) => String(n).padStart(2, '0');

function uid() {
  return Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
}

function newPath(date = new Date()) {
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
  return `${state.cfg.dir}/${stamp}-${Math.random().toString(36).slice(2, 6)}.md`;
}

function nowISO() {
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const hh = pad(Math.floor(Math.abs(off) / 60));
  const mm = pad(Math.abs(off) % 60);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + sign + hh + ':' + mm;
}

function makeNote({ title = '', body = '' } = {}) {
  const t = nowISO();
  return {
    id: uid(),
    path: newPath(),
    title,
    body,
    created: t,
    updated: t,
    sha: null,
    dirty: true,
    deleted: false,
    conflict: false
  };
}

function serialize(note) {
  return '---\n' +
    'title: ' + JSON.stringify(note.title || '') + '\n' +
    'created: ' + note.created + '\n' +
    'updated: ' + note.updated + '\n' +
    '---\n\n' +
    (note.body || '') + '\n';
}

function parse(text, fallback) {
  const out = { title: '', created: '', updated: '', body: text };
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (m) {
    out.body = m[2].replace(/^\r?\n/, '');
    for (const line of m[1].split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const key = line.slice(0, i).trim();
      let value = line.slice(i + 1).trim();
      if (value.startsWith('"') && value.endsWith('"')) {
        try { value = JSON.parse(value); } catch (_) { value = value.slice(1, -1); }
      }
      if (key === 'title') out.title = value;
      if (key === 'created') out.created = value;
      if (key === 'updated') out.updated = value;
    }
  }
  if (!out.created) out.created = fallback || nowISO();
  if (!out.updated) out.updated = out.created;
  return out;
}

/* ---------- GitHub ---------- */

function api(path) {
  return API + path;
}

function headers(extra = {}) {
  return {
    Authorization: 'Bearer ' + state.token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra
  };
}

function encPath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

async function ghGetRepo() {
  const res = await fetch(api(`/repos/${state.cfg.repo}`), { headers: headers() });
  if (res.status === 401) throw new Error('token');
  if (res.status === 404) throw new Error('repo');
  if (!res.ok) throw new Error('http ' + res.status);
  return res.json();
}

async function ghList() {
  const url = api(`/repos/${state.cfg.repo}/git/trees/${encodeURIComponent(state.cfg.branch)}?recursive=1`);
  const res = await fetch(url, { headers: headers() });
  if (res.status === 404) return [];
  if (res.status === 409) return [];
  if (!res.ok) throw new Error('list ' + res.status);
  const data = await res.json();
  const prefix = state.cfg.dir + '/';
  return (data.tree || [])
    .filter((t) => t.type === 'blob' && t.path.startsWith(prefix) && t.path.endsWith('.md'))
    .map((t) => ({ path: t.path, sha: t.sha, name: t.path.split('/').pop() }));
}

async function ghGet(path) {
  const url = api(`/repos/${state.cfg.repo}/contents/${encPath(path)}?ref=${encodeURIComponent(state.cfg.branch)}`);
  const res = await fetch(url, { headers: headers() });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('get ' + res.status);
  const data = await res.json();
  const bin = atob((data.content || '').replace(/\n/g, ''));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return { text: new TextDecoder().decode(bytes), sha: data.sha };
}

function b64(text) {
  const bytes = new TextEncoder().encode(text);
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

async function ghPut(path, text, sha) {
  const body = {
    message: 'memo: ' + (text.match(/^title: (.*)$/m)?.[1] || path).slice(0, 60),
    content: b64(text),
    branch: state.cfg.branch
  };
  if (sha) body.sha = sha;
  const res = await fetch(api(`/repos/${state.cfg.repo}/contents/${encPath(path)}`), {
    method: 'PUT',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body)
  });
  if (res.ok) {
    const data = await res.json();
    return { ok: true, sha: data.content && data.content.sha };
  }
  if (res.status === 409 || res.status === 422) return { ok: false, conflict: true };
  if (res.status === 401) throw new Error('token');
  throw new Error('put ' + res.status);
}

async function ghDelete(path, sha) {
  const res = await fetch(api(`/repos/${state.cfg.repo}/contents/${encPath(path)}`), {
    method: 'DELETE',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ message: 'memo: 削除', sha, branch: state.cfg.branch })
  });
  if (res.ok || res.status === 404) return true;
  if (res.status === 409 || res.status === 422) return false;
  if (res.status === 401) throw new Error('token');
  throw new Error('delete ' + res.status);
}

/* ---------- 同期 ---------- */

function noteById(id) {
  return state.notes.find((n) => n.id === id);
}

function byPath(path) {
  return state.notes.find((n) => n.path === path);
}

function dirtyCount() {
  return state.notes.filter((n) => n.dirty || n.deleted).length;
}

async function sync({ silent = false } = {}) {
  if (state.syncing) return;
  if (!state.token) return;
  if (!navigator.onLine) {
    renderStatus();
    return;
  }
  state.syncing = true;
  state.lastError = '';
  renderStatus();
  try {
    const remote = await ghList();
    const remotePaths = new Set(remote.map((f) => f.path));

    // 取ってくる
    for (const file of remote) {
      const local = byPath(file.path);
      if (local && local.deleted) continue;
      if (!local) {
        const got = await ghGet(file.path);
        if (!got) continue;
        const parsed = parse(got.text);
        const added = {
          id: uid(),
          path: file.path,
          title: parsed.title,
          body: parsed.body,
          created: parsed.created,
          updated: parsed.updated,
          sha: got.sha,
          dirty: false,
          deleted: false,
          conflict: false
        };
        await dbPut(added);
        state.notes.push(added);
      } else if (local.sha !== file.sha) {
        if (!local.dirty) {
          const got = await ghGet(file.path);
          if (got) {
            const parsed = parse(got.text, local.created);
            local.title = parsed.title;
            local.body = parsed.body;
            local.created = parsed.created;
            local.updated = parsed.updated;
            local.sha = got.sha;
            local.conflict = false;
            await dbPut(local);
          }
        } else {
          local.conflict = true;
          await dbPut(local);
        }
      }
    }

    // 向こうで消されたもの
    for (const local of [...state.notes]) {
      if (!local.sha || local.deleted) continue;
      if (!remotePaths.has(local.path)) {
        if (local.dirty) {
          local.sha = null;
          await dbPut(local);
        } else {
          state.notes = state.notes.filter((n) => n.id !== local.id);
          await dbDelete(local.id);
        }
      }
    }

    // 送る（新規・更新）
    for (const note of [...state.notes]) {
      if (!note.dirty || note.deleted) continue;
      if (!note.sha && !note.title && !note.body.trim()) {
        state.notes = state.notes.filter((n) => n.id !== note.id);
        await dbDelete(note.id);
        continue;
      }
      let result = await ghPut(note.path, serialize(note), note.sha);
      if (!result.ok && result.conflict) {
        const got = await ghGet(note.path);
        if (got && got.text === serialize(note)) {
          note.sha = got.sha;
          note.dirty = false;
          note.conflict = false;
          await dbPut(note);
          result = { ok: true };
        } else {
          // こちらの内容は別のメモとして残す
          const originalPath = note.path;
          const oldId = note.id;
          note.id = uid();
          note.path = newPath();
          note.sha = null;
          if (note.title) note.title = note.title + '（競合）';
          note.conflict = true;
          note.dirty = true;
          await dbDelete(oldId);
          await dbPut(note);
          result = await ghPut(note.path, serialize(note), null);

          // 向こうの内容を元の場所に戻す
          if (got) {
            const parsed = parse(got.text);
            const existing = byPath(originalPath);
            if (existing) {
              existing.title = parsed.title;
              existing.body = parsed.body;
              existing.created = parsed.created;
              existing.updated = parsed.updated;
              existing.sha = got.sha;
              existing.dirty = false;
              existing.deleted = false;
              existing.conflict = false;
              await dbPut(existing);
            } else {
              const restored = {
                id: uid(),
                path: originalPath,
                title: parsed.title,
                body: parsed.body,
                created: parsed.created,
                updated: parsed.updated,
                sha: got.sha,
                dirty: false,
                deleted: false,
                conflict: false
              };
              state.notes.push(restored);
              await dbPut(restored);
            }
          }
        }
      }
      if (result.ok) {
        note.dirty = false;
        if (result.sha) note.sha = result.sha;
        await dbPut(note);
      }
    }

    // 消す
    for (const note of [...state.notes]) {
      if (!note.deleted) continue;
      if (!note.sha) {
        state.notes = state.notes.filter((n) => n.id !== note.id);
        await dbDelete(note.id);
        continue;
      }
      const ok = await ghDelete(note.path, note.sha);
      if (ok) {
        state.notes = state.notes.filter((n) => n.id !== note.id);
        await dbDelete(note.id);
      }
    }

    state.notes = refresh();
    state.lastSync = new Date();
  } catch (err) {
    state.lastError = err.message === 'token'
      ? 'トークンが無効です。初期設定から入れ直してください。'
      : /fetch|network/i.test(err.message)
        ? 'つながりません。端末に保存しています。'
        : '同期できませんでした（' + err.message + '）';
  } finally {
    state.syncing = false;
    renderAll();
  }
}

function refresh() {
  state.notes.sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
  return state.notes;
}

let syncTimer = null;
function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => sync(), 1200);
}

/* ---------- 画面 ---------- */

function renderStatus() {
  const el = $('status');
  if (!el) return;
  if (!navigator.onLine) {
    el.textContent = 'オフライン（端末に保存します）';
    return;
  }
  if (state.syncing) {
    el.textContent = '同期中…';
    return;
  }
  if (state.lastError) {
    el.textContent = state.lastError;
    return;
  }
  const d = dirtyCount();
  if (d) {
    el.textContent = '未送信 ' + d + ' 件';
    return;
  }
  if (state.lastSync) {
    const t = state.lastSync;
    el.textContent = '同期済み ' + pad(t.getHours()) + ':' + pad(t.getMinutes());
    return;
  }
  el.textContent = '';
}

function fmtDate(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const now = new Date();
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  return (d.getMonth() + 1) + '/' + d.getDate();
}

function visibleNotes() {
  const q = state.query.trim().toLowerCase();
  const list = state.notes.filter((n) => !n.deleted && !n.hidden);
  if (!q) return list;
  return list.filter((n) => (n.title + ' ' + n.body).toLowerCase().includes(q));
}

function renderList() {
  const list = $('note-list');
  const notes = visibleNotes();
  list.innerHTML = '';
  for (const note of notes) {
    const li = document.createElement('li');
    li.className = 'note-item';
    li.dataset.id = note.id;

    const row = document.createElement('div');
    row.className = 'row';

    const h2 = document.createElement('h2');
    h2.textContent = note.title || '無題';
    row.appendChild(h2);

    if (note.conflict) {
      const b = document.createElement('span');
      b.className = 'badge warn';
      b.textContent = '要確認';
      row.appendChild(b);
    } else if (note.dirty) {
      const b = document.createElement('span');
      b.className = 'badge';
      b.textContent = '未送信';
      row.appendChild(b);
    }

    const time = document.createElement('time');
    time.textContent = fmtDate(note.updated);
    row.appendChild(time);
    li.appendChild(row);

    const p = document.createElement('p');
    p.textContent = (note.body || '').replace(/\n+/g, ' ').slice(0, 140);
    li.appendChild(p);

    list.appendChild(li);
  }
  $('empty').hidden = notes.length > 0;
  if (state.notes.length === 0) {
    $('empty').textContent = 'まだメモがありません。右下の＋から追加できます。';
  } else if (notes.length === 0) {
    $('empty').textContent = '見つかりませんでした。';
  }
}

function renderEditor() {
  const note = state.editing;
  if (!note) return;
  $('note-title').value = note.title || '';
  $('note-body').value = note.body || '';
  $('editor-heading').textContent = note.title || '無題';
  $('conflict').hidden = !note.conflict;
  renderEditorStatus();
}

function renderEditorStatus() {
  const note = state.editing;
  if (!note) return;
  const el = $('editor-status');
  if (!note.dirty) {
    el.textContent = 'GitHub に保存済み';
  } else if (!navigator.onLine || state.lastError) {
    el.textContent = '端末に保存しました（送信待ち）';
  } else {
    el.textContent = '送信中…';
  }
  $('saved').textContent = fmtDate(note.updated) + ' に更新';
}

function renderAll() {
  renderStatus();
  if (state.editing) renderEditorStatus();
  if (!$('list').hidden) renderList();
}

function show(screen) {
  for (const id of ['setup', 'list', 'editor']) $(id).hidden = id !== screen;
}

function openSetup() {
  $('token-input').value = '';
  $('repo-input').value = state.cfg.repo;
  $('branch-input').value = state.cfg.branch;
  $('setup-repo').textContent = state.cfg.repo;
  $('setup-error').hidden = true;
  $('setup-back').hidden = !state.token;
  show('setup');
}

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), 3200);
}

/* ---------- 操作 ---------- */

function saveCfg() {
  localStorage.setItem('memo.cfg', JSON.stringify(state.cfg));
}

function loadCfg() {
  let cfg = { ...DEFAULTS };
  try {
    const saved = JSON.parse(localStorage.getItem('memo.cfg') || 'null');
    if (saved) cfg = { ...cfg, ...saved };
  } catch (_) {}
  return cfg;
}

async function openNote(id) {
  const note = noteById(id);
  if (!note) return;
  state.editing = note;
  renderEditor();
  show('editor');
  $('note-body').focus();
}

function backToList() {
  const note = state.editing;
  if (note && !note.sha && !note.title && !note.body.trim()) {
    state.notes = state.notes.filter((n) => n.id !== note.id);
    dbDelete(note.id);
  }
  state.editing = null;
  renderList();
  renderStatus();
  show('list');
}

function touch(note) {
  note.updated = nowISO();
  note.dirty = true;
  dbPut(note);
  scheduleSync();
  renderEditorStatus();
}

async function addNote(text = '') {
  const note = makeNote();
  if (text) {
    const lines = text.split('\n');
    note.title = (lines[0] || '').slice(0, 60);
    note.body = text;
  }
  state.notes.unshift(note);
  await dbPut(note);
  return note;
}

async function removeNote(note) {
  if (!confirm('このメモを消しますか？')) return;
  if (!note.sha) {
    state.notes = state.notes.filter((n) => n.id !== note.id);
    await dbDelete(note.id);
  } else {
    note.deleted = true;
    note.dirty = true;
    await dbPut(note);
  }
  if (state.editing && state.editing.id === note.id) backToList();
  renderList();
  renderStatus();
  sync();
}

/* 共有メニューから来たとき（1タップ追加） */
async function handleShareTarget() {
  const params = new URLSearchParams(location.search);
  const text = params.get('text') || '';
  const title = params.get('title') || '';
  const url = params.get('url') || '';
  const wantsNew = params.get('new');
  if (!text && !title && !url && !wantsNew) return false;

  history.replaceState(null, '', location.pathname);

  if (wantsNew && !text && !title && !url) {
    const note = await addNote('');
    await openNote(note.id);
    setTimeout(() => $('note-title').focus(), 60);
    return true;
  }

  const parts = [];
  if (title) parts.push(title);
  if (text) parts.push(text);
  if (url && !text.includes(url)) parts.push(url);
  const body = parts.join('\n').trim();

  const note = await addNote(body);
  note.title = (title || body.split('\n')[0] || '共有メモ').trim().slice(0, 60);
  await dbPut(note);
  state.editing = note;
  renderEditor();
  show('editor');
  toast('追加しました');
  sync();
  return true;
}

/* ---------- 起動 ---------- */

async function start() {
  state.cfg = loadCfg();
  $('repo-input').value = state.cfg.repo;
  $('branch-input').value = state.cfg.branch;
  $('setup-repo').textContent = state.cfg.repo;

  state.notes = await dbAll();
  state.notes.sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));

  state.token = localStorage.getItem('memo.token') || '';

  const shared = await handleShareTarget();

  if (!state.token) {
    openSetup();
    return;
  }
  if (!shared) show('list');
  renderList();
  renderStatus();
  sync({ silent: true });
}

function wire() {
  $('settings').addEventListener('click', openSetup);
  $('setup-back').addEventListener('click', () => {
    show('list');
    renderList();
    renderStatus();
  });

  $('connect').addEventListener('click', async () => {
    const token = $('token-input').value.trim();
    const repo = $('repo-input').value.trim() || DEFAULTS.repo;
    const branch = $('branch-input').value.trim() || DEFAULTS.branch;
    const err = $('setup-error');
    const previousRepo = state.cfg.repo;
    const previousToken = localStorage.getItem('memo.token') || '';
    err.hidden = true;
    if (!token) {
      err.textContent = 'トークンを入れてください。';
      err.hidden = false;
      return;
    }
    state.token = token;
    state.cfg = { ...state.cfg, repo, branch };
    try {
      await ghGetRepo();
      localStorage.setItem('memo.token', token);
      saveCfg();
      if (repo !== previousRepo) {
        for (const note of state.notes) await dbDelete(note.id);
        state.notes = [];
      }
      show('list');
      renderList();
      renderStatus();
      sync();
    } catch (e) {
      state.token = previousToken;
      err.textContent = e.message === 'repo'
        ? 'リポジトリ ' + repo + ' が見つかりません。名前と権限を確かめてください。'
        : e.message === 'token'
          ? 'トークンが違うか、期限が切れています。'
          : '接続できませんでした（' + e.message + '）。';
      err.hidden = false;
    }
  });

  $('search').addEventListener('input', (e) => {
    state.query = e.target.value;
    renderList();
  });

  $('add').addEventListener('click', async () => {
    const note = await addNote('');
    await openNote(note.id);
    setTimeout(() => $('note-body').focus(), 60);
  });

  $('note-list').addEventListener('click', (e) => {
    const li = e.target.closest('.note-item');
    if (li) openNote(li.dataset.id);
  });

  $('back').addEventListener('click', async () => {
    backToList();
  });

  $('delete').addEventListener('click', () => {
    if (state.editing) removeNote(state.editing);
  });

  $('note-title').addEventListener('input', (e) => {
    if (!state.editing) return;
    state.editing.title = e.target.value;
    $('editor-heading').textContent = e.target.value || '無題';
    touch(state.editing);
  });

  $('note-body').addEventListener('input', (e) => {
    if (!state.editing) return;
    state.editing.body = e.target.value;
    touch(state.editing);
  });

  $('sync').addEventListener('click', () => sync());
  $('status').addEventListener('click', () => {
    if (state.lastError) openSetup();
  });

  window.addEventListener('online', () => { renderStatus(); sync(); });
  window.addEventListener('offline', renderStatus);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') sync({ silent: true });
  });
  setInterval(() => {
    if (document.visibilityState === 'visible' && dirtyCount() && navigator.onLine) sync();
  }, 30000);

  // ホーム画面に追加
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstall = e;
    $('install').hidden = false;
  });
  $('install-button').addEventListener('click', async () => {
    $('install').hidden = true;
    if (state.deferredInstall) {
      state.deferredInstall.prompt();
      state.deferredInstall = null;
    }
  });
}

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

wire();
start();
