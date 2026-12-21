import { openZip, FolderSource } from './zip.js';
import { Archive } from './archive.js';
import { MessageList } from './list.js';
import { messageHTML, mdContext, avatarHTML, snippet, authorOf } from './render.js';
import { markdown, plainText, emojiImg } from './markdown.js';
import { esc, fmt, count, num, fileSize, debounce } from './util.js';

const $ = (sel, root = document) => root.querySelector(sel);

// ------------------------------------------------------------------ icons

const ICONS = {
  text: '<path d="M10 3 8 21M16 3l-2 18M4 8.5h17M3 15.5h17"/>',
  announcement: '<path d="M3 10.5v3a1 1 0 0 0 1 1h2.5L12 19V5L6.5 9.5H4a1 1 0 0 0-1 1Z"/><path d="M16 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12"/>',
  forum: '<path d="M4 4h11a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9l-4 3v-3H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"/><path d="M20 9a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-1v3l-4-3h-3"/>',
  media: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m3 17 5-5 4 4 3-3 6 6"/>',
  voice: '<path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M16.5 9.5a3.5 3.5 0 0 1 0 5M19 7a7 7 0 0 1 0 10"/>',
  stage: '<path d="M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  thread: '<path d="M6 3v9a5 5 0 0 0 5 5h8"/><path d="m15 13 4 4-4 4"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  pin: '<path d="M12 17v5M9 3h6l-1 6 4 4H6l4-4-1-6Z"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m3 17 5-5 4 4 3-3 6 6"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
  top: '<path d="M5 4h14M12 20V9m-5 5 5-5 5 5"/>',
  bottom: '<path d="M5 20h14M12 4v11m-5-5 5 5 5-5"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  home: '<path d="M3 11 12 4l9 7M5 10v10h14V10"/>',
  theme: '<circle cx="12" cy="12" r="8"/><path d="M12 4v16a8 8 0 0 0 0-16Z" fill="currentColor"/>',
  download: '<path d="M12 4v12m-5-5 5 5 5-5M5 20h14"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  'plus-circle': '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
  museum: '<path d="M3 21h18M5 21V10M19 21V10M9 21V10M15 21V10M2 10l10-7 10 7Z"/>',
  threads: '<path d="M5 4h11a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H9l-4 3v-3a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z"/><path d="M8 8h6M8 10.5h4"/><path d="M21 11v6a2 2 0 0 1-2 2h-1v2l-3-2h-3"/>',
  chat: '<path d="M4 5h16v11H9l-5 4V5Z"/>',
  warning: '<path d="M12 3 2 20h20L12 3Z"/><path d="M12 10v4M12 17v.5"/>',
};

function icon(name, cls = '') {
  return `<svg class="i ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
}

const CHANNEL_ICON = {
  text: 'text', announcement: 'announcement', forum: 'forum', media: 'media',
  voice: 'voice', stage: 'stage', thread: 'thread', forum_post: 'chat',
};

const TYPE_LABEL = {
  text: 'Текстовый канал', announcement: 'Канал объявлений', forum: 'Форум', media: 'Медиаканал',
  voice: 'Голосовой канал', stage: 'Трибуна', thread: 'Ветка', forum_post: 'Пост на форуме',
};

// ------------------------------------------------------------------ state

const state = {
  archive: null,
  ctx: null,
  current: null, // channel record being shown, or null for home
  list: null, // MessageList
  panel: null, // 'pins' | 'media' | 'search'
  gallery: [], // images of current channel for the lightbox
  search: null, // { entries, building }
};

// --------------------------------------------------------------- hydration

// Media inside the archive is attached lazily, when it scrolls near view.
const observer = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    observer.unobserve(entry.target);
    loadMedia(entry.target);
  }
}, { rootMargin: '600px 0px' });

async function loadMedia(el) {
  const path = el.dataset.media;
  const archive = state.archive;
  if (!archive) return;
  let url = null;
  try {
    url = await archive.mediaUrl(path, { download: el.dataset.download === '1' });
  } catch (e) {
    console.warn('media failed', path, e);
  }
  if (!url) {
    markMissing(el);
    return;
  }
  if (el.tagName === 'A') el.href = url;
  else el.src = url;
  if (el.tagName === 'IMG') {
    el.addEventListener('load', () => el.classList.add('loaded'), { once: true });
    el.addEventListener('error', () => markMissing(el), { once: true });
  }
}

function markMissing(el) {
  if (el.classList.contains('emoji') && el.dataset.fallback) {
    el.replaceWith(document.createTextNode(el.dataset.fallback));
  } else if (el.closest('.avatar')) {
    el.remove();
  } else if (el.tagName === 'A') {
    el.removeAttribute('href');
    el.classList.add('missing');
  } else {
    el.closest('figure')?.classList.add('missing');
    el.classList.add('missing');
  }
}

function hydrate(root) {
  root.querySelectorAll('[data-media]').forEach((el) => {
    if (el.dataset.observed) return;
    el.dataset.observed = '1';
    observer.observe(el);
  });
}

// ----------------------------------------------------------------- landing

const landing = $('#landing');
const app = $('#app');
const statusEl = $('#landing-status');

function setStatus(text, kind = 'info') {
  statusEl.hidden = !text;
  statusEl.className = `landing-status ${kind}`;
  statusEl.textContent = text || '';
}

async function openFrom(makeSource) {
  setStatus('Открываю архив…');
  try {
    const source = await makeSource();
    const archive = await Archive.open(source);
    start(archive);
    setStatus('');
  } catch (e) {
    console.error(e);
    setStatus(e.message || String(e), 'error');
  }
}

function openFile(file) {
  if (!file) return;
  openFrom(() => openZip(file));
}

async function fetchArchive(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Не удалось скачать архив (${res.status}).`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || !total) return new File([await res.blob()], url.split('/').pop() || 'archive.zip');
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    setStatus(`Скачиваю архив: ${fileSize(got)} из ${fileSize(total)}`);
  }
  return new File(chunks, url.split('/').pop() || 'archive.zip');
}

function setupLanding() {
  const input = $('#file-input');
  const drop = $('#drop');
  input.addEventListener('change', () => openFile(input.files[0]));
  drop.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      input.click();
    }
  });
  $('#folder-input').addEventListener('change', (e) => {
    const files = [...e.target.files];
    if (files.length) openFrom(async () => new FolderSource(files));
  });

  window.addEventListener('dragover', (e) => {
    if (!state.archive) {
      e.preventDefault();
      drop.classList.add('over');
    }
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) drop.classList.remove('over');
  });
  window.addEventListener('drop', (e) => {
    if (state.archive) return;
    e.preventDefault();
    drop.classList.remove('over');
    const file = e.dataTransfer?.files?.[0];
    if (file) openFile(file);
  });

  const params = new URLSearchParams(location.search);
  const remote = params.get('archive');
  if (remote) openFrom(async () => openZip(await fetchArchive(remote)));
}

// ------------------------------------------------------------------- start

function start(archive) {
  state.archive = archive;
  state.ctx = mdContext(archive);
  document.title = `${archive.guild.name} · Архив`;
  landing.hidden = true;
  app.hidden = false;
  renderSidebar();
  route();
}

function renderSidebar() {
  const a = state.archive;
  const g = a.guild;
  $('#guild-header').innerHTML = `<span class="guild-name">${esc(g.name)}</span>${icon('chevron', 'guild-chev')}`;
  $('#guild-header').title = `Архив от ${fmt.day(a.manifest.exported_at)}`;
  $('#up-sub').textContent = `от ${fmt.day(a.manifest.exported_at)}`;
  $('#search-input').placeholder = `Искать «${g.name}»`;
  $('#rail-home').innerHTML = `<span class="rail-pill"></span>${avatarHTML(g.id || 'guild', g.name, g.icon, 'guild-icon')}`;
  $('#rail-home').title = g.name;
  hydrate($('#rail-home'));

  const parts = [
    `<div class="nav-top"><a class="ch nav-row" href="#" data-id="">${icon('home')}<span class="ch-name">Об архиве</span></a></div>`,
  ];
  for (const group of a.groups) {
    const items = group.channels.map((c) => channelItem(c)).join('');
    if (group.category) {
      parts.push(`<div class="cat"><button class="cat-head" aria-expanded="true"><span>${esc(group.category.name)}</span>${icon('chevron', 'chev')}</button><div class="cat-items">${items}</div></div>`);
    } else {
      parts.push(`<div class="cat"><div class="cat-items">${items}</div></div>`);
    }
  }
  $('#nav').innerHTML = parts.join('');
  hydrate($('#guild-header'));
}

function channelItem(c) {
  if (c.skipped) {
    return `<span class="ch disabled" title="${esc(c.skipped)}: канал не сохранён">${icon('lock')}<span class="ch-name">${esc(c.name)}</span></span>`;
  }
  const threads = state.archive.threadsOf(c.id);
  const isForum = c.type === 'forum' || c.type === 'media';
  const countLabel = isForum
    ? count(threads.length, 'пост', 'поста', 'постов')
    : count(c.message_count || 0, 'сообщение', 'сообщения', 'сообщений');
  let html = `<a class="ch" href="#c=${esc(c.id)}" data-id="${esc(c.id)}" title="${esc(`${TYPE_LABEL[c.type] || 'Канал'} · ${countLabel}`)}">${icon(CHANNEL_ICON[c.type] || 'text')}<span class="ch-name">${esc(c.name)}</span></a>`;
  if (!isForum && threads.length) {
    html += `<div class="threads">${threads
      .map((t) => `<a class="ch thread" href="#c=${esc(t.id)}" data-id="${esc(t.id)}">${icon('thread')}<span class="ch-name">${esc(t.name)}</span></a>`)
      .join('')}</div>`;
  }
  return html;
}

function markActive() {
  const id = state.current?.id ?? '';
  const parent = state.current?.parent_id;
  document.querySelectorAll('#nav .ch').forEach((el) => {
    el.classList.toggle('active', el.dataset.id === id || (!!parent && el.dataset.id === parent));
  });
  const active = document.querySelector(`#nav .ch[data-id="${CSS.escape(id || '')}"]`);
  active?.scrollIntoView({ block: 'nearest' });
}

// ------------------------------------------------------------------ router

function parseHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  return { c: p.get('c'), m: p.get('m') };
}

function go(channelId, messageId) {
  const hash = `#c=${channelId}${messageId ? `&m=${messageId}` : ''}`;
  if (location.hash === hash) route();
  else location.hash = hash;
}

async function route() {
  if (!state.archive) return;
  const { c, m } = parseHash();
  closeSidebar();
  const ch = c && state.archive.channel(c);
  if (!ch || ch.type === 'category' || ch.skipped) {
    showHome();
    return;
  }
  if (state.current?.id === ch.id && state.list && m) {
    focusMessage(m);
    return;
  }
  if (ch.type === 'forum' || ch.type === 'media') await showForum(ch);
  else await showChannel(ch, m);
}

// ------------------------------------------------------------------- views

const viewEl = $('#view');

function setCurrent(ch) {
  state.list?.destroy();
  state.list = null;
  state.current = ch;
  state.gallery = [];
  markActive();
  viewEl.scrollTop = 0;
}

function setTopbar(titleHTML, { messages = false, pins = 0, threads = false } = {}) {
  $('#topbar-title').innerHTML = titleHTML;
  for (const id of ['btn-pins', 'btn-media', 'date-jump', 'btn-top']) {
    $(`#${id}`).hidden = !messages;
  }
  $('#btn-threads').hidden = !threads;
  $('#composer').hidden = !messages;
  $('#jumpbar').hidden = true;
  if (messages && state.current) {
    const ch = state.current;
    $('#composer-text').textContent = ch.parent_id
      ? `Это архив: в «${ch.name}» больше нельзя писать`
      : `Это архив: в #${ch.name} больше нельзя писать`;
  }
  $('#pins-count').textContent = pins ? String(pins) : '';
  if (state.panel && state.panel !== 'search') closePanel();
}

function showHome() {
  setCurrent(null);
  const a = state.archive;
  const m = a.manifest;
  const stats = m.stats || {};
  setTopbar(`${icon('home')}<span class="tb-name">Об архиве</span>`);

  const rows = a.groups
    .map((g) => {
      const items = g.channels
        .map((c) => {
          const threads = a.threadsOf(c.id);
          const msgs = (c.message_count || 0) + threads.reduce((s, t) => s + (t.message_count || 0), 0);
          if (c.skipped) {
            return `<li class="ov-ch disabled">${icon('lock')}<span>${esc(c.name)}</span><span class="ov-meta">не сохранён: ${esc(c.skipped.toLowerCase())}</span></li>`;
          }
          const meta = [];
          if (c.type === 'forum' || c.type === 'media') meta.push(count(threads.length, 'пост', 'поста', 'постов'));
          else if (threads.length) meta.push(count(threads.length, 'ветка', 'ветки', 'веток'));
          meta.push(count(msgs, 'сообщение', 'сообщения', 'сообщений'));
          return `<li><a class="ov-ch" href="#c=${esc(c.id)}">${icon(CHANNEL_ICON[c.type] || 'text')}<span>${esc(c.name)}</span><span class="ov-meta">${meta.join(' · ')}</span></a></li>`;
        })
        .join('');
      return `${g.category ? `<h3 class="ov-cat">${esc(g.category.name)}</h3>` : ''}<ul class="ov-list">${items}</ul>`;
    })
    .join('');

  const warnings = m.warnings || [];
  const failed = m.failed_downloads || [];
  const notes = [];
  if (warnings.length) {
    notes.push(`<details class="ov-note"><summary>${icon('warning')} Замечания при сохранении: ${warnings.length}</summary><ul>${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></details>`);
  }
  if (failed.length) {
    notes.push(`<details class="ov-note"><summary>${icon('warning')} ${count(failed.length, 'файл не удалось', 'файла не удалось', 'файлов не удалось')} скачать</summary><ul>${failed.slice(0, 200).map((f) => `<li><code>${esc(f.path)}</code> ${esc(f.error || '')}</li>`).join('')}${failed.length > 200 ? `<li>…и ещё ${failed.length - 200}</li>` : ''}</ul></details>`);
  }

  viewEl.innerHTML = `<div class="overview">
    <div class="ov-hero">${avatarHTML(a.guild.id || 'g', a.guild.name, a.guild.icon, 'hero-icon')}<div>
      <h1>${esc(a.guild.name)}</h1>
      <p>Архив создан ${esc(fmt.full(m.exported_at))}</p></div></div>
    <div class="ov-stats">
      <div class="stat"><b>${num(stats.channels ?? a.topChannels.length)}</b><span>${plainPlural(stats.channels, 'канал и ветка', 'канала и ветки', 'каналов и веток')}</span></div>
      <div class="stat"><b>${num(stats.messages)}</b><span>${plainPlural(stats.messages, 'сообщение', 'сообщения', 'сообщений')}</span></div>
      <div class="stat"><b>${num(stats.files)}</b><span>${plainPlural(stats.files, 'файл', 'файла', 'файлов')} · ${fileSize(stats.bytes)}</span></div>
      <div class="stat"><b>${num(Object.keys(a.users).length)}</b><span>${plainPlural(Object.keys(a.users).length, 'участник', 'участника', 'участников')}</span></div>
    </div>
    ${notes.join('')}
    <h2>Что сохранено</h2>
    ${rows}
    <p class="ov-foot">Выберите канал слева, чтобы начать читать. Поиск в правом верхнем углу ищет сразу по всему архиву.</p>
  </div>`;
  hydrate(viewEl);
}

function plainPlural(n, one, few, many) {
  return count(n || 0, one, few, many).replace(/^[\d\s\u00a0]+/, '');
}

function channelTitle(ch) {
  const a = state.archive;
  if (ch.parent_id) {
    const parent = a.channel(ch.parent_id);
    const parentIcon = icon(CHANNEL_ICON[parent?.type] || 'text');
    return `<a class="tb-parent" href="#c=${esc(ch.parent_id)}">${icon('back', 'back')}${parentIcon}<span>${esc(parent?.name || 'канал')}</span></a><span class="tb-sep">›</span>${icon(CHANNEL_ICON[ch.type] || 'thread')}<span class="tb-name">${esc(ch.name)}</span>`;
  }
  return `${icon(CHANNEL_ICON[ch.type] || 'text')}<span class="tb-name">${esc(ch.name)}</span>${ch.topic ? `<span class="tb-topic" title="${esc(plainText(ch.topic, state.ctx))}">${markdown(ch.topic, state.ctx, { inlineOnly: true })}</span>` : ''}`;
}

function tagsHTML(ch, post) {
  const parent = state.archive.channel(post.parent_id);
  const tags = (post.applied_tags || [])
    .map((id) => parent?.tags?.find((t) => t.id === id))
    .filter(Boolean);
  return tags.map((t) => `<span class="tag">${tagEmoji(t.emoji)}${esc(t.name)}</span>`).join('');
}

function tagEmoji(e) {
  if (!e) return '';
  return e.id ? emojiImg(e.id, e.name, e.animated) : `<span class="tag-emoji">${esc(e.name)}</span>`;
}

function introHTML(ch) {
  const a = state.archive;
  if (ch.type === 'thread' || ch.type === 'forum_post') {
    const owner = ch.owner_id ? a.displayName(ch.owner_id) : null;
    return `<div class="intro">
      <div class="intro-icon">${icon(CHANNEL_ICON[ch.type])}</div>
      <h2>${esc(ch.name)}</h2>
      ${ch.type === 'forum_post' ? `<div class="post-tags">${tagsHTML(null, ch)}</div>` : ''}
      <p>${owner ? `Автор: <strong>${esc(owner)}</strong> · ` : ''}${ch.type === 'forum_post' ? 'пост создан' : 'ветка создана'} ${esc(fmt.day(ch.created_at))}${ch.locked ? ' · закрыта' : ''}</p>
    </div>`;
  }
  return `<div class="intro">
    <div class="intro-icon">${icon(CHANNEL_ICON[ch.type] || 'text')}</div>
    <h2>Начало канала #${esc(ch.name)}</h2>
    <p>${esc(TYPE_LABEL[ch.type] || 'Канал')}, создан ${esc(fmt.day(ch.created_at))}.</p>
    ${ch.topic ? `<div class="intro-topic md">${markdown(ch.topic, state.ctx)}</div>` : ''}
  </div>`;
}

async function showChannel(ch, focusId) {
  setCurrent(ch);
  const hasThreads = ch.type !== 'forum_post' && state.archive.threadsOf(ch.parent_id || ch.id).length > 0;
  setTopbar(channelTitle(ch), { messages: true, pins: ch.pinned_count || 0, threads: hasThreads });
  viewEl.innerHTML = '<div class="loading">Загружаю сообщения…</div>';
  hydrate($('#topbar-title'));
  let msgs;
  try {
    msgs = await state.archive.messages(ch.id);
  } catch (e) {
    viewEl.innerHTML = `<div class="loading error">Не удалось прочитать канал: ${esc(e.message)}</div>`;
    return;
  }
  if (state.current !== ch) return; // user navigated away while loading
  state.list = new MessageList(viewEl, msgs, {
    archive: state.archive,
    ctx: state.ctx,
    channel: ch,
    introHTML: introHTML(ch),
    hydrate,
  });
  hydrate(state.list.intro);
  if (!msgs.length) {
    state.list.renderAround(0);
    state.list.outro.innerHTML = '<div class="list-end">В этом канале нет сообщений.</div>';
    state.list.outro.hidden = false;
    return;
  }
  if (focusId) focusMessage(focusId);
  else if (ch.type === 'forum_post') state.list.showStart();
  else state.list.showEnd();
  updateJumpbar();
  state.archive.imagesOf(ch.id).then((imgs) => {
    if (state.current === ch) state.gallery = imgs;
  });
}

function focusMessage(id) {
  const list = state.list;
  if (!list) return;
  const i = list.indexOf(id);
  if (i < 0) {
    toast('Это сообщение не найдено в архиве.');
    if (!list.body.children.length) list.showStart();
    return;
  }
  list.showIndex(i);
}

// ------------------------------------------------------------------- forum

async function showForum(ch) {
  setCurrent(ch);
  setTopbar(`${icon(CHANNEL_ICON[ch.type])}<span class="tb-name">${esc(ch.name)}</span>${ch.topic ? `<span class="tb-topic">${markdown(ch.topic, state.ctx, { inlineOnly: true })}</span>` : ''}`);
  const posts = state.archive.threadsOf(ch.id);
  const tags = ch.tags || [];
  const filter = { tags: new Set(), sort: 'new' };

  viewEl.innerHTML = `<div class="forum">
    <div class="forum-head">
      <h1>${icon(CHANNEL_ICON[ch.type])} ${esc(ch.name)}</h1>
      ${ch.topic ? `<div class="forum-topic md">${markdown(ch.topic, state.ctx)}</div>` : ''}
      <div class="forum-controls">
        <div class="tag-filter">${tags.map((t) => `<button class="tag toggle" data-tag="${esc(t.id)}">${tagEmoji(t.emoji)}${esc(t.name)}</button>`).join('')}</div>
        <label class="sort">Сортировка
          <select id="forum-sort">
            <option value="new">Сначала новые</option>
            <option value="old">Сначала старые</option>
            <option value="active">Больше всего сообщений</option>
          </select>
        </label>
      </div>
    </div>
    <div class="post-count"></div>
    <div class="posts"></div>
  </div>`;
  hydrate(viewEl);

  const postsEl = $('.posts', viewEl);
  const render = () => {
    let list = posts.filter((p) => !filter.tags.size || (p.applied_tags || []).some((t) => filter.tags.has(t)));
    const byDate = (p) => p.created_at || '';
    if (filter.sort === 'new') list = [...list].sort((x, y) => byDate(y).localeCompare(byDate(x)));
    if (filter.sort === 'old') list = [...list].sort((x, y) => byDate(x).localeCompare(byDate(y)));
    if (filter.sort === 'active') list = [...list].sort((x, y) => (y.message_count || 0) - (x.message_count || 0));
    $('.post-count', viewEl).textContent = count(list.length, 'пост', 'поста', 'постов');
    postsEl.innerHTML = list.length
      ? list.map(postCardHTML).join('')
      : '<div class="empty">Нет постов с такими тегами.</div>';
    hydrate(postsEl);
    postsEl.querySelectorAll('.post-card').forEach((el) => cardObserver.observe(el));
  };

  $('.tag-filter', viewEl).addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tag]');
    if (!btn) return;
    const id = btn.dataset.tag;
    if (filter.tags.has(id)) filter.tags.delete(id);
    else filter.tags.add(id);
    btn.classList.toggle('on', filter.tags.has(id));
    render();
  });
  $('#forum-sort').addEventListener('change', (e) => {
    filter.sort = e.target.value;
    render();
  });
  render();
}

function postCardHTML(p) {
  const a = state.archive;
  const owner = p.owner_id ? a.user(p.owner_id) : null;
  const ownerName = owner ? (owner.display_name || owner.global_name || owner.name) : '';
  return `<a class="post-card" href="#c=${esc(p.id)}" data-post="${esc(p.id)}">
    <div class="post-main">
      <div class="post-tags">${tagsHTML(null, p)}</div>
      <h3 class="post-title">${esc(p.name)}</h3>
      <div class="post-snippet"></div>
      <div class="post-meta">
        ${owner ? `${avatarHTML(p.owner_id, ownerName, owner.avatar, 'tiny')}<span class="post-author">${esc(ownerName)}</span><span class="dot">•</span>` : ''}
        <span>${esc(fmt.shortDate(p.created_at))}</span><span class="dot">•</span>
        <span class="post-msgs">${icon('chat')} ${num(p.message_count || 0)}</span>
        <span class="post-reacts"></span>
      </div>
    </div>
    <div class="post-thumb" hidden></div>
  </a>`;
}

// Fill forum cards (first message text, first image) when they scroll into view.
const cardObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    cardObserver.unobserve(entry.target);
    fillCard(entry.target);
  }
}, { rootMargin: '400px 0px' });

async function fillCard(el) {
  const a = state.archive;
  const msgs = await a.messages(el.dataset.post);
  const first = msgs[0];
  if (!first) return;
  $('.post-snippet', el).textContent = snippet(first, state.ctx, 220);
  const image = (first.attachments || []).find((x) => (x.content_type || '').startsWith('image/') && a.hasMedia(x.path))
    || (first.embeds || []).map((e) => ({ path: e._local?.image || e._local?.thumbnail })).find((x) => a.hasMedia(x.path));
  if (image) {
    const thumb = $('.post-thumb', el);
    thumb.hidden = false;
    thumb.innerHTML = `<img data-media="${esc(image.path)}" alt="">`;
    hydrate(thumb);
  }
  if (first.reactions?.length) {
    const top = [...first.reactions].sort((x, y) => y.count - x.count)[0];
    const e = top.emoji || {};
    $('.post-reacts', el).innerHTML = `<span class="dot">•</span>${e.id ? emojiImg(e.id, e.name, e.animated) : esc(e.name)} ${num(top.count)}`;
    hydrate($('.post-reacts', el));
  }
}

// ------------------------------------------------------------------ panels

const panel = $('#panel');

function openPanel(kind, title) {
  state.panel = kind;
  panel.hidden = false;
  $('#panel-title').textContent = title;
  document.querySelectorAll('[data-panel]').forEach((b) => b.classList.toggle('on', b.dataset.panel === kind));
  return $('#panel-body');
}

function closePanel() {
  state.panel = null;
  panel.hidden = true;
  document.querySelectorAll('[data-panel]').forEach((b) => b.classList.remove('on'));
}

async function showPins() {
  const ch = state.current;
  if (!ch) return;
  const body = openPanel('pins', 'Закреплённые сообщения');
  const msgs = await state.archive.messages(ch.id);
  const pinned = msgs.filter((m) => m.pinned);
  if (!pinned.length) {
    body.innerHTML = `<div class="empty">${icon('pin', 'big')}<p>В этом канале нет закреплённых сообщений.</p></div>`;
    return;
  }
  body.innerHTML = pinned
    .reverse()
    .map((m) => `<div class="panel-item">${messageHTML(m, { archive: state.archive, ctx: state.ctx, compact: true, channel: ch })}<button class="jump-btn" data-jump="${esc(m.id)}">Перейти</button></div>`)
    .join('');
  hydrate(body);
}

async function showMedia() {
  const ch = state.current;
  if (!ch) return;
  const body = openPanel('media', 'Медиафайлы');
  const images = await state.archive.imagesOf(ch.id);
  state.gallery = images;
  if (!images.length) {
    body.innerHTML = `<div class="empty">${icon('image', 'big')}<p>В этом канале нет картинок.</p></div>`;
    return;
  }
  body.innerHTML = `<div class="gallery">${images
    .map((img, i) => `<button class="g-item${img.spoiler ? ' spoiler-media' : ''}" data-index="${i}" title="${esc(img.name)}"><img data-media="${esc(img.path)}" alt=""></button>`)
    .join('')}</div>`;
  hydrate(body);
}

// "Вы просматриваете старые сообщения" bar, like Discord's
function updateJumpbar() {
  const list = state.list;
  if (!list || !list.length) {
    $('#jumpbar').hidden = true;
    return;
  }
  const nearBottom = viewEl.scrollHeight - viewEl.scrollTop - viewEl.clientHeight < 400;
  $('#jumpbar').hidden = list.end >= list.length && nearBottom;
}

function showThreads() {
  const ch = state.current;
  if (!ch) return;
  const parentId = ch.parent_id || ch.id;
  const threads = state.archive.threadsOf(parentId);
  const body = openPanel('threads', 'Ветки');
  if (!threads.length) {
    body.innerHTML = `<div class="empty">${icon('threads', 'big')}<p>В этом канале нет веток.</p></div>`;
    return;
  }
  body.innerHTML = threads
    .map((t) => {
      const owner = t.owner_id ? state.archive.user(t.owner_id) : null;
      const ownerName = owner ? (owner.display_name || owner.global_name || owner.name) : '';
      return `<a class="thread-row${t.id === ch.id ? ' current' : ''}" href="#c=${esc(t.id)}">
        <div class="thread-row-name">${esc(t.name)}</div>
        <div class="thread-row-meta">${owner ? `${avatarHTML(t.owner_id, ownerName, owner.avatar, 'tiny')}<span>${esc(ownerName)}</span><span class="dot">•</span>` : ''}<span>${count(t.message_count || 0, 'сообщение', 'сообщения', 'сообщений')}</span><span class="dot">•</span><span>${esc(fmt.shortDate(t.created_at))}</span></div>
      </a>`;
    })
    .join('');
  hydrate(body);
}

// ------------------------------------------------------------------ search

async function buildSearchIndex(onProgress) {
  const a = state.archive;
  const channels = [...a.channels.values()].filter((c) => c.messages_file);
  const entries = [];
  let done = 0;
  for (const c of channels) {
    const msgs = await a.messages(c.id);
    for (const m of msgs) {
      const parts = [m.content];
      for (const e of m.embeds || []) parts.push(e.title, e.description, ...(e.fields || []).flatMap((f) => [f.name, f.value]));
      for (const x of m.attachments || []) parts.push(x.filename);
      for (const f of m.forwarded || []) parts.push(f.content);
      if (m.poll) parts.push(m.poll.question, ...m.poll.answers.map((x) => x.text));
      if (c.type === 'forum_post' && msgs[0] === m) parts.push(c.name);
      const text = parts.filter(Boolean).join(' \n ').toLowerCase().replace(/ё/g, 'е');
      entries.push({ c, m, text });
    }
    done++;
    onProgress(done, channels.length);
  }
  return entries;
}

async function runSearch() {
  const query = $('#search-input').value.trim();
  if (!query) {
    if (state.panel === 'search') closePanel();
    return;
  }
  const body = openPanel('search', 'Поиск');
  if (!state.search) {
    state.search = { entries: null, building: null };
  }
  if (!state.search.entries) {
    if (!state.search.building) {
      state.search.building = buildSearchIndex((d, t) => {
        if (state.panel === 'search') $('#panel-body').innerHTML = `<div class="loading">Готовлю поиск: ${d} из ${t} каналов…</div>`;
      });
    }
    state.search.entries = await state.search.building;
  }
  renderSearch(body, query);
}

function searchFiltersHTML() {
  const a = state.archive;
  const channelOptions = a.topChannels
    .filter((c) => !c.skipped)
    .map((c) => `<option value="${esc(c.id)}">${c.type === 'forum' || c.type === 'media' ? '💬' : '#'} ${esc(c.name)}</option>`)
    .join('');
  const authors = Object.entries(a.users)
    .map(([id, u]) => [id, u.display_name || u.global_name || u.name])
    .sort((x, y) => x[1].localeCompare(y[1], 'ru'));
  return `<div class="search-filters">
    <select id="sf-channel"><option value="">Все каналы</option>${channelOptions}</select>
    <select id="sf-author"><option value="">Все авторы</option>${authors.map(([id, n]) => `<option value="${esc(id)}">${esc(n)}</option>`).join('')}</select>
    <select id="sf-sort"><option value="new">Сначала новые</option><option value="old">Сначала старые</option></select>
  </div><div id="search-results"></div>`;
}

function renderSearch(body, query) {
  if (!$('#search-results', body)) {
    body.innerHTML = searchFiltersHTML();
    body.querySelectorAll('select').forEach((s) => s.addEventListener('change', () => renderSearch(body, $('#search-input').value.trim())));
  }
  const channelFilter = $('#sf-channel', body).value;
  const authorFilter = $('#sf-author', body).value;
  const sort = $('#sf-sort', body).value;
  const terms = query.toLowerCase().replace(/ё/g, 'е').split(/\s+/).filter(Boolean);

  let hits = state.search.entries.filter(({ c, m, text }) => {
    if (authorFilter && m.author !== authorFilter) return false;
    if (channelFilter && c.id !== channelFilter && c.parent_id !== channelFilter) return false;
    return terms.every((t) => text.includes(t));
  });
  hits.sort((x, y) => (sort === 'old' ? 1 : -1) * x.m.created_at.localeCompare(y.m.created_at));
  const total = hits.length;
  hits = hits.slice(0, 300);

  const out = $('#search-results', body);
  if (!total) {
    out.innerHTML = `<div class="empty">${icon('search', 'big')}<p>Ничего не найдено.</p></div>`;
    return;
  }
  out.innerHTML = `<div class="search-count">${count(total, 'результат', 'результата', 'результатов')}${total > 300 ? ', показаны первые 300' : ''}</div>${hits
    .map(({ c, m }) => {
      const author = authorOf(m, state.archive);
      const where = c.parent_id ? `${esc(state.archive.channelName(c.parent_id) || '')} › ${esc(c.name)}` : `#${esc(c.name)}`;
      return `<a class="result" href="#c=${esc(c.id)}&m=${esc(m.id)}">
        <div class="result-where">${where}</div>
        <div class="result-head">${avatarHTML(author.id, author.name, author.avatar, 'tiny')}<span class="name"${author.color ? ` style="color:${esc(author.color)}"` : ''}>${esc(author.name)}</span><time>${esc(fmt.dateTime(m.created_at))}</time></div>
        <div class="result-text">${highlight(snippetAround(m, terms), terms)}</div>
      </a>`;
    })
    .join('')}`;
  hydrate(out);
}

function snippetAround(m, terms) {
  const text = plainText(m.content, state.ctx).replace(/\s+/g, ' ').trim() || snippet(m, state.ctx, 400);
  const lower = text.toLowerCase().replace(/ё/g, 'е');
  const pos = terms.length ? lower.indexOf(terms[0]) : -1;
  if (pos < 0 || text.length <= 220) return text.slice(0, 220);
  const from = Math.max(0, pos - 80);
  return `${from > 0 ? '…' : ''}${text.slice(from, from + 220)}…`;
}

function highlight(text, terms) {
  let html = esc(text);
  for (const t of terms) {
    if (t.length < 2) continue;
    const pattern = esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/е/g, '[её]');
    html = html.replace(new RegExp(`(${pattern})`, 'gi'), '<mark>$1</mark>');
  }
  return html;
}

// ---------------------------------------------------------------- lightbox

const lightbox = $('#lightbox');
const lb = { items: [], index: 0 };

function openLightbox(items, index) {
  lb.items = items;
  lb.index = index;
  lightbox.hidden = false;
  document.body.classList.add('no-scroll');
  showLightboxItem();
  $('.lb-close', lightbox).focus();
}

async function showLightboxItem() {
  const item = lb.items[lb.index];
  if (!item) return;
  const img = $('#lb-img');
  img.removeAttribute('src');
  const url = await state.archive.mediaUrl(item.path);
  if (lb.items[lb.index] !== item) return;
  if (url) img.src = url;
  const author = item.author ? state.archive.displayName(item.author) : '';
  $('#lb-caption').textContent = [item.name, author, item.date ? fmt.dateTime(item.date) : ''].filter(Boolean).join(' · ');
  $('#lb-counter').textContent = lb.items.length > 1 ? `${lb.index + 1} / ${lb.items.length}` : '';
  const dl = $('#lb-download');
  dl.download = item.name || 'image';
  state.archive.mediaUrl(item.path, { download: true }).then((u) => { dl.href = u || '#'; });
  $('#lb-goto').hidden = !item.messageId || !state.current;
  $('.lb-prev', lightbox).hidden = lb.items.length < 2;
  $('.lb-next', lightbox).hidden = lb.items.length < 2;
}

function closeLightbox() {
  lightbox.hidden = true;
  document.body.classList.remove('no-scroll');
}

function stepLightbox(d) {
  if (lb.items.length < 2) return;
  lb.index = (lb.index + d + lb.items.length) % lb.items.length;
  showLightboxItem();
}

// ------------------------------------------------------------------- misc

function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.hidden = true; }, 3500);
}

function openSidebar() {
  app.classList.add('nav-open');
  $('#scrim').hidden = false;
}

function closeSidebar() {
  app.classList.remove('nav-open');
  $('#scrim').hidden = true;
}

const THEMES = ['midnight', 'dark', 'light'];
const THEME_NAMES = { midnight: 'Полночь', dark: 'Тёмная', light: 'Светлая' };

function applyTheme(theme) {
  $('#btn-theme').title = `Тема: ${THEME_NAMES[theme]} (нажмите, чтобы сменить)`;
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('archive-theme', theme); } catch { /* private mode */ }
}

function handleJump(target) {
  const [a, b] = target.includes(':') ? target.split(':') : [state.current?.id, target];
  if (!a) return;
  const ch = state.archive.channel(a);
  if (!ch || !ch.messages_file) {
    toast('Этот канал не входит в архив.');
    return;
  }
  if (state.current?.id === a) focusMessage(b);
  else go(a, b);
}

function setupApp() {
  document.querySelectorAll('[data-icon]').forEach((el) => el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon)));
  let theme = null;
  try { theme = localStorage.getItem('archive-theme'); } catch { /* ignore */ }
  applyTheme(THEMES.includes(theme) ? theme : 'midnight');

  window.addEventListener('hashchange', route);
  $('#nav').addEventListener('click', (e) => {
    const head = e.target.closest('.cat-head');
    if (head) {
      const open = head.getAttribute('aria-expanded') !== 'false';
      head.setAttribute('aria-expanded', String(!open));
      head.nextElementSibling.hidden = open;
    }
  });
  $('#btn-menu').addEventListener('click', openSidebar);
  $('#scrim').addEventListener('click', closeSidebar);
  $('#btn-theme').addEventListener('click', () => {
    const i = THEMES.indexOf(document.documentElement.dataset.theme);
    applyTheme(THEMES[(i + 1) % THEMES.length]);
  });
  $('#rail-open').addEventListener('click', () => $('#btn-close').click());
  $('#btn-close').addEventListener('click', () => {
    history.replaceState(null, '', location.pathname);
    location.reload();
  });

  $('#btn-pins').addEventListener('click', () => (state.panel === 'pins' ? closePanel() : showPins()));
  $('#btn-media').addEventListener('click', () => (state.panel === 'media' ? closePanel() : showMedia()));
  $('#btn-top').addEventListener('click', () => state.list?.showStart());
  $('#btn-latest').addEventListener('click', () => { state.list?.showEnd(); updateJumpbar(); });
  $('#btn-threads').addEventListener('click', () => (state.panel === 'threads' ? closePanel() : showThreads()));
  viewEl.addEventListener('scroll', () => requestAnimationFrame(updateJumpbar), { passive: true });
  $('#panel-close').addEventListener('click', closePanel);
  $('#date-jump').addEventListener('click', (e) => {
    if (e.target.id !== 'date-input') e.preventDefault();
    try { $('#date-input').showPicker(); } catch { /* older browsers open it on click anyway */ }
  });
  $('#date-input').addEventListener('change', (e) => {
    if (!e.target.value || !state.list) return;
    const [y, m, d] = e.target.value.split('-').map(Number);
    state.list.showDate(new Date(y, m - 1, d));
  });

  const search = $('#search-input');
  search.addEventListener('input', debounce(runSearch, 250));
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runSearch();
    if (e.key === 'Escape') {
      search.value = '';
      closePanel();
    }
  });

  // Delegated clicks inside messages, panels and forum cards.
  document.addEventListener('click', (e) => {
    const t = e.target;
    const spoiler = t.closest('.spoiler');
    if (spoiler && !spoiler.classList.contains('revealed')) {
      spoiler.classList.add('revealed');
      e.preventDefault();
      return;
    }
    const hidden = t.closest('.spoiler-media');
    if (hidden) {
      hidden.classList.remove('spoiler-media');
      e.preventDefault();
      return;
    }
    const jump = t.closest('[data-jump]');
    if (jump) {
      e.preventDefault();
      handleJump(jump.dataset.jump);
      if (window.innerWidth < 900) closePanel();
      return;
    }
    const galleryItem = t.closest('.g-item');
    if (galleryItem) {
      openLightbox(state.gallery, Number(galleryItem.dataset.index));
      return;
    }
    const img = t.closest('img[data-gallery]');
    if (img && !t.closest('.lightbox')) {
      const path = img.dataset.gallery;
      const i = state.gallery.findIndex((g) => g.path === path);
      if (i >= 0) openLightbox(state.gallery, i);
      else openLightbox([{ path, name: img.alt || 'изображение' }], 0);
      return;
    }
    if (t.closest('.result') && window.innerWidth < 900) closePanel();
  });

  lightbox.addEventListener('click', (e) => {
    if (e.target === lightbox || e.target.closest('.lb-close')) closeLightbox();
    else if (e.target.closest('.lb-prev')) stepLightbox(-1);
    else if (e.target.closest('.lb-next')) stepLightbox(1);
    else if (e.target.closest('#lb-goto')) {
      const item = lb.items[lb.index];
      closeLightbox();
      closePanel();
      if (item?.messageId) focusMessage(item.messageId);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (!lightbox.hidden) {
      if (e.key === 'Escape') closeLightbox();
      if (e.key === 'ArrowLeft') stepLightbox(-1);
      if (e.key === 'ArrowRight') stepLightbox(1);
      return;
    }
    if (e.key === 'Escape' && state.panel) closePanel();
    if (e.key === '/' && state.archive && document.activeElement?.tagName !== 'INPUT') {
      e.preventDefault();
      search.focus();
    }
  });
}

setupLanding();
setupApp();
