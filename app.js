/* メモ — knowledge-base に保存する自分用メモ */

const CFG_VERSION = '2';

const DEFAULTS = {
  repo: 'AkiAtMonash/knowledge-base',
  branch: 'main',
  dir: '04_records/メモ',
  trash: '99_trash/メモ'
};

const API = 'https://api.github.com';
const $ = (id) => document.getElementById(id);

const state = {
  cfg: null,
  token: '',
  notes: [],
  trash: [],
  pjs: [],
  query: '',
  pjFilter: '',
  editing: null,
  syncing: false,
  lastSync: null,
  lastError: '',
  remotePaths: new Set()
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

async function dbPut(record) {
  const s = await store('readwrite');
  return wrap(s.put(record));
}

async function dbDelete(id) {
  const s = await store('readwrite');
  return wrap(s.delete(id));
}

/* ---------- メモの形 ---------- */

const pad = (n) => String(n).padStart(2, '0');
const norm = (s) => String(s || '').normalize('NFC');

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
    kind: 'note',
    path: newPath(),
    title,
    body,
    created: t,
    updated: t,
    pj: '',
    sha: null,
    dirty: true,
    deleted: false,
    conflict: false
  };
}

function serialize(item) {
  const lines = ['---'];
  lines.push('title: ' + JSON.stringify(item.title || ''));
  lines.push('created: ' + item.created);
  lines.push('updated: ' + item.updated);
  if (item.pj) lines.push('pj: ' + JSON.stringify(item.pj));
  lines.push('---');
  lines.push('');
  lines.push(item.body || '');
  lines.push('');
  return lines.join('\n');
}

function parse(text, fallback) {
  const out = { title: '', created: '', updated: '', pj: '', body: text };
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (m) {
    out.body = m[2].replace(/^\r?\n/, '').replace(/\n+$/, '');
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
      if (key === 'pj') out.pj = norm(value);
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

async function ghTree() {
  const url = api(`/repos/${state.cfg.repo}/git/trees/${encodeURIComponent(state.cfg.branch)}?recursive=1`);
  const res = await fetch(url, { headers: headers() });
  if (res.status === 404 || res.status === 409) return { memos: [], trash: [], pjs: [] };
  if (res.status === 401) throw new Error('token');
  if (!res.ok) throw new Error('list ' + res.status);
  const data = await res.json();
  const dirPrefix = state.cfg.dir + '/';
  const trashPrefix = state.cfg.trash + '/';
  const memos = [];
  const trash = [];
  const pjs = [];
  for (const t of data.tree || []) {
    if (t.type === 'tree' && /^PJ_[^/]+$/.test(t.path)) pjs.push(norm(t.path));
    if (t.type !== 'blob' || !t.path.endsWith('.md')) continue;
    if (t.path.startsWith(dirPrefix)) memos.push({ path: t.path, sha: t.sha });
    else if (t.path.startsWith(trashPrefix)) trash.push({ path: t.path, sha: t.sha });
  }
  pjs.sort((a, b) => a.localeCompare(b, 'ja'));
  return { memos, trash, pjs };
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

async function ghPut(path, text, sha, label) {
  const body = {
    message: 'memo: ' + String(label || '更新').slice(0, 60),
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

async function ghDelete(path, sha, label) {
  const res = await fetch(api(`/repos/${state.cfg.repo}/contents/${encPath(path)}`), {
    method: 'DELETE',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ message: 'memo: ' + (label || '削除'), sha, branch: state.cfg.branch })
  });
  if (res.ok || res.status === 404) return true;
  if (res.status === 409 || res.status === 422) return false;
  if (res.status === 401) throw new Error('token');
  throw new Error('delete ' + res.status);
}

/* ---------- 名前の重複よけ ---------- */

function taken(path) {
  return state.remotePaths.has(path) ||
    state.notes.some((n) => n.path === path) ||
    state.trash.some((t) => t.path === path);
}

function uniquePath(dir, name) {
  const first = `${dir}/${name}`;
  if (!taken(first)) return first;
  const stem = name.replace(/\.md$/, '');
  for (let i = 2; i < 200; i++) {
    const candidate = `${dir}/${stem}-${i}.md`;
    if (!taken(candidate)) return candidate;
  }
  return `${dir}/${stem}-${uid()}.md`;
}

function baseName(path) {
  return path.split('/').pop();
}

/* ---------- 同期 ---------- */

function noteById(id) {
  return state.notes.find((n) => n.id === id);
}

function byPath(path) {
  return state.notes.find((n) => n.path === path);
}

function trashByPath(path) {
  return state.trash.find((t) => t.path === path);
}

function dirtyCount() {
  return state.notes.filter((n) => (n.dirty || n.deleted) && (n.sha || n.title)).length +
    state.trash.filter((t) => t.restoring).length;
}

async function sync() {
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
    const tree = await ghTree();
    state.pjs = tree.pjs;
    state.remotePaths = new Set([...tree.memos, ...tree.trash].map((f) => f.path));

    // メモを取ってくる
    for (const file of tree.memos) {
      const local = byPath(file.path);
      if (local && local.deleted) continue;
      if (!local) {
        const got = await ghGet(file.path);
        if (!got) continue;
        const parsed = parse(got.text);
        const added = {
          id: uid(),
          kind: 'note',
          path: file.path,
          title: parsed.title,
          body: parsed.body,
          created: parsed.created,
          updated: parsed.updated,
          pj: parsed.pj,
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
            local.pj = parsed.pj;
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

    // ゴミ箱を取ってくる
    for (const file of tree.trash) {
      const local = trashByPath(file.path);
      if (!local) {
        const got = await ghGet(file.path);
        if (!got) continue;
        const parsed = parse(got.text);
        const rec = {
          id: uid(),
          kind: 'trash',
          path: file.path,
          title: parsed.title,
          body: parsed.body,
          created: parsed.created,
          updated: parsed.updated,
          pj: parsed.pj,
          sha: got.sha,
          restoring: false
        };
        await dbPut(rec);
        state.trash.push(rec);
      } else if (!local.restoring && local.sha !== file.sha) {
        const got = await ghGet(file.path);
        if (got) {
          const parsed = parse(got.text, local.created);
          local.title = parsed.title;
          local.body = parsed.body;
          local.created = parsed.created;
          local.updated = parsed.updated;
          local.pj = parsed.pj;
          local.sha = got.sha;
          await dbPut(local);
        }
      }
    }

    // 一覧に無いものは、本当に消えたか1件ずつ確かめる（一覧が少し古いことがある）
    for (const local of [...state.notes]) {
      if (!local.sha || local.deleted) continue;
      if (state.remotePaths.has(local.path)) continue;
      const got = await ghGet(local.path);
      if (got) {
        if (!local.dirty) {
          const parsed = parse(got.text, local.created);
          local.title = parsed.title;
          local.body = parsed.body;
          local.created = parsed.created;
          local.updated = parsed.updated;
          local.pj = parsed.pj;
        }
        local.sha = got.sha;
        await dbPut(local);
        continue;
      }
      if (local.dirty) {
        local.sha = null;
        await dbPut(local);
      } else {
        state.notes = state.notes.filter((n) => n.id !== local.id);
        await dbDelete(local.id);
      }
    }

    // ゴミ箱も同じ
    for (const local of [...state.trash]) {
      if (local.restoring) continue;
      if (state.remotePaths.has(local.path)) continue;
      const got = await ghGet(local.path);
      if (got) {
        local.sha = got.sha;
        await dbPut(local);
        continue;
      }
      state.trash = state.trash.filter((t) => t.id !== local.id);
      await dbDelete(local.id);
    }

    // メモを送る
    for (const note of [...state.notes]) {
      if (!note.dirty || note.deleted) continue;
      if (!note.sha && !note.title) continue;
      let result = await ghPut(note.path, serialize(note), note.sha, note.title || '新しいメモ');
      if (!result.ok && result.conflict) {
        const got = await ghGet(note.path);
        if (got && got.text === serialize(note)) {
          note.sha = got.sha;
          note.dirty = false;
          note.conflict = false;
          await dbPut(note);
          result = { ok: true };
        } else {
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
          result = await ghPut(note.path, serialize(note), null, note.title || '競合');

          if (got) {
            const parsed = parse(got.text);
            const existing = byPath(originalPath);
            if (existing) {
              existing.title = parsed.title;
              existing.body = parsed.body;
              existing.created = parsed.created;
              existing.updated = parsed.updated;
              existing.pj = parsed.pj;
              existing.sha = got.sha;
              existing.dirty = false;
              existing.deleted = false;
              existing.conflict = false;
              await dbPut(existing);
            } else {
              const restored = {
                id: uid(),
                kind: 'note',
                path: originalPath,
                title: parsed.title,
                body: parsed.body,
                created: parsed.created,
                updated: parsed.updated,
                pj: parsed.pj,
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

    // 削除をゴミ箱へ
    for (const note of [...state.notes]) {
      if (!note.deleted) continue;
      await moveToTrash(note);
    }

    // ゴミ箱から戻す
    for (const item of [...state.trash]) {
      if (!item.restoring) continue;
      await restoreFromTrash(item);
    }

    refresh();
    state.lastSync = new Date();
  } catch (err) {
    state.lastError = err.message === 'token'
      ? 'トークンが無効です。設定から入れ直してください。'
      : /fetch|network/i.test(err.message)
        ? 'つながりません。端末に保存しています。'
        : '同期できませんでした（' + err.message + '）';
  } finally {
    state.syncing = false;
    renderAll();
  }
}

async function putTrash(text, name) {
  let path = uniquePath(state.cfg.trash, name);
  let res = await ghPut(path, text, null, 'ゴミ箱へ');
  if (!res.ok) {
    path = uniquePath(state.cfg.trash, name.replace(/\.md$/, '-' + uid().slice(0, 4) + '.md'));
    res = await ghPut(path, text, null, 'ゴミ箱へ');
  }
  if (!res.ok) throw new Error('trash');
  const parsed = parse(text);
  const rec = {
    id: uid(),
    kind: 'trash',
    path,
    title: parsed.title,
    body: parsed.body,
    created: parsed.created,
    updated: parsed.updated,
    pj: parsed.pj,
    sha: res.sha,
    restoring: false
  };
  state.trash.unshift(rec);
  await dbPut(rec);
  return rec;
}

async function moveToTrash(note) {
  const localText = serialize(note);
  let remote = null;
  if (note.sha) remote = await ghGet(note.path);

  if (!remote && !note.title && !note.body.trim()) {
    state.notes = state.notes.filter((n) => n.id !== note.id);
    await dbDelete(note.id);
    return;
  }

  if (remote && remote.text !== localText) {
    await putTrash(remote.text, baseName(note.path).replace(/\.md$/, '-別端末.md'));
  }
  await putTrash(localText, baseName(note.path));

  if (remote) await ghDelete(note.path, remote.sha, 'ゴミ箱へ');
  state.notes = state.notes.filter((n) => n.id !== note.id);
  await dbDelete(note.id);
}

async function restoreFromTrash(item) {
  const target = uniquePath(state.cfg.dir, baseName(item.path));
  const res = await ghPut(target, serialize(item), null, item.title || '戻す');
  if (!res.ok) throw new Error('restore');
  if (item.sha) await ghDelete(item.path, item.sha, '戻す');

  const note = {
    id: uid(),
    kind: 'note',
    path: target,
    title: item.title,
    body: item.body,
    created: item.created,
    updated: item.updated,
    pj: item.pj,
    sha: res.sha,
    dirty: false,
    deleted: false,
    conflict: false
  };
  state.notes.push(note);
  await dbPut(note);
  state.trash = state.trash.filter((t) => t.id !== item.id);
  await dbDelete(item.id);
}

function refresh() {
  state.notes.sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
  state.trash.sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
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
  let list = state.notes.filter((n) => !n.deleted);
  if (state.pjFilter === '__none') list = list.filter((n) => !n.pj);
  else if (state.pjFilter) list = list.filter((n) => n.pj === state.pjFilter);
  if (!q) return list;
  return list.filter((n) => (n.title + ' ' + n.body).toLowerCase().includes(q));
}

function renderFilters() {
  if (state.pjFilter && state.pjFilter !== '__none' && !state.pjs.includes(state.pjFilter)) {
    state.pjFilter = '';
  }
  const box = $('filters');
  const chips = [{ value: '', label: 'すべて' }, { value: '__none', label: 'PJ なし' }]
    .concat(state.pjs.map((p) => ({ value: p, label: p })));
  box.innerHTML = '';
  for (const c of chips) {
    const b = document.createElement('button');
    b.className = 'chip' + (state.pjFilter === c.value ? ' on' : '');
    b.textContent = c.label;
    b.dataset.value = c.value;
    box.appendChild(b);
  }
}

function renderList() {
  renderFilters();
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

    const badge = document.createElement('span');
    if (note.conflict) {
      badge.className = 'badge warn';
      badge.textContent = '要確認';
      row.appendChild(badge);
    } else if (note.dirty) {
      badge.className = 'badge';
      badge.textContent = '未送信';
      row.appendChild(badge);
    }

    if (note.pj) {
      const pjBadge = document.createElement('span');
      pjBadge.className = 'badge pj';
      pjBadge.textContent = note.pj;
      row.appendChild(pjBadge);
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

function renderTrash() {
  const list = $('trash-list');
  list.innerHTML = '';
  for (const item of state.trash) {
    const li = document.createElement('li');
    li.className = 'trash-item';
    li.dataset.id = item.id;

    const info = document.createElement('div');
    info.className = 'info';
    const h2 = document.createElement('h2');
    h2.textContent = item.title || '無題';
    const p = document.createElement('p');
    p.textContent = fmtDate(item.updated) + (item.pj ? ' ・ ' + item.pj : '');
    info.appendChild(h2);
    info.appendChild(p);
    li.appendChild(info);

    const b = document.createElement('button');
    b.className = 'restore';
    b.textContent = item.restoring ? '戻す予定' : '戻す';
    b.disabled = !!item.restoring;
    b.dataset.action = 'restore';
    li.appendChild(b);

    list.appendChild(li);
  }
  $('trash-empty').hidden = state.trash.length > 0;
  $('trash-status').textContent = state.syncing ? '同期中…' : state.trash.length + ' 件';
}

function renderEditor() {
  const note = state.editing;
  if (!note) return;
  $('note-title').value = note.title || '';
  $('note-body').value = note.body || '';
  $('editor-heading').textContent = note.title || '無題';
  $('conflict').hidden = !note.conflict;
  renderPjChip();
  renderEditorStatus();
}

function renderPjChip() {
  const note = state.editing;
  if (!note) return;
  const chip = $('pj-chip');
  chip.textContent = (note.pj ? 'PJ: ' + note.pj : 'PJ なし') + ' ▾';
  chip.classList.toggle('set', !!note.pj);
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
  if (!$('trash').hidden) renderTrash();
}

function show(screen) {
  for (const id of ['setup', 'list', 'editor', 'trash']) $(id).hidden = id !== screen;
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

/* ---------- PJ を選ぶ ---------- */

function openPjSheet() {
  if (!state.editing) return;
  const box = $('pj-options');
  box.innerHTML = '';
  const current = state.editing.pj || '';
  const options = [{ value: '', label: 'PJ なし（あとで付ける）' }]
    .concat(state.pjs.map((p) => ({ value: p, label: p })));
  for (const opt of options) {
    const b = document.createElement('button');
    b.className = 'opt' + (opt.value === current ? ' on' : '') + (opt.value ? '' : ' none');
    b.dataset.value = opt.value;
    const mark = document.createElement('span');
    mark.className = 'dotmark';
    const label = document.createElement('span');
    label.textContent = opt.label;
    b.appendChild(mark);
    b.appendChild(label);
    box.appendChild(b);
  }
  $('pj-sheet').hidden = false;
}

function closePjSheet() {
  $('pj-sheet').hidden = true;
}

function setPj(value) {
  const note = state.editing;
  if (!note) return;
  note.pj = value;
  touch(note);
  renderPjChip();
  closePjSheet();
}

/* ---------- 操作 ---------- */

function saveCfg() {
  localStorage.setItem('memo.cfg', JSON.stringify(state.cfg));
  localStorage.setItem('memo.cfg.v', CFG_VERSION);
}

function loadCfg() {
  let cfg = { ...DEFAULTS };
  try {
    if (localStorage.getItem('memo.cfg.v') === CFG_VERSION) {
      const saved = JSON.parse(localStorage.getItem('memo.cfg') || 'null');
      if (saved) cfg = { ...cfg, ...saved };
    }
  } catch (_) {}
  return cfg;
}

async function openNote(id) {
  const note = noteById(id);
  if (!note) return;
  state.editing = note;
  renderEditor();
  show('editor');
  if (!note.title) $('note-title').focus();
}

function backToList() {
  const note = state.editing;
  if (note && !note.sha && !note.title) {
    state.notes = state.notes.filter((n) => n.id !== note.id);
    dbDelete(note.id);
    toast('題名がないので保存しませんでした');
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
  if (!confirm('このメモをゴミ箱に移しますか？\n（あとで戻せます）')) return;
  note.deleted = true;
  note.dirty = true;
  await dbPut(note);
  if (state.editing && state.editing.id === note.id) backToList();
  renderList();
  renderStatus();
  sync();
}

async function restoreTrash(item) {
  if (item.restoring) return;
  item.restoring = true;
  await dbPut(item);
  renderTrash();
  toast('戻します');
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
  const firstRun = localStorage.getItem('memo.cfg.v') !== CFG_VERSION;
  state.cfg = loadCfg();

  if (firstRun) {
    for (const rec of await dbAll()) await dbDelete(rec.id);
    localStorage.removeItem('memo.token');
    saveCfg();
  }

  $('repo-input').value = state.cfg.repo;
  $('branch-input').value = state.cfg.branch;
  $('setup-repo').textContent = state.cfg.repo;

  const all = await dbAll();
  state.notes = all.filter((r) => r.kind !== 'trash');
  state.trash = all.filter((r) => r.kind === 'trash');
  refresh();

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
        for (const rec of [...state.notes, ...state.trash]) await dbDelete(rec.id);
        state.notes = [];
        state.trash = [];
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

  $('filters').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    state.pjFilter = chip.dataset.value || '';
    renderList();
  });

  $('add').addEventListener('click', async () => {
    const note = await addNote('');
    await openNote(note.id);
  });

  $('note-list').addEventListener('click', (e) => {
    const li = e.target.closest('.note-item');
    if (li) openNote(li.dataset.id);
  });

  $('back').addEventListener('click', backToList);

  $('delete').addEventListener('click', () => {
    if (state.editing) removeNote(state.editing);
  });

  $('pj-chip').addEventListener('click', openPjSheet);
  $('pj-sheet').addEventListener('click', (e) => {
    if (e.target === $('pj-sheet')) closePjSheet();
    const opt = e.target.closest('.opt');
    if (opt) setPj(opt.dataset.value || '');
  });

  $('note-title').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    $('note-body').focus();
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

  $('trash-open').addEventListener('click', () => {
    renderTrash();
    show('trash');
    sync();
  });

  $('trash-back').addEventListener('click', () => {
    renderList();
    renderStatus();
    show('list');
  });

  $('trash-list').addEventListener('click', (e) => {
    const btn = e.target.closest('.restore');
    if (!btn) return;
    const li = e.target.closest('.trash-item');
    const item = state.trash.find((t) => t.id === li.dataset.id);
    if (item) restoreTrash(item);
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
}

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

wire();
start();
