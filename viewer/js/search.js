// Discord-style search: filter chips in the search box ("от:", "в:", "имеет:" ...),
// a suggestions menu with search history, a "Фильтры" dialog and a results panel.
import { esc, fmt, count } from './util.js';
import { avatarHTML, authorOf, snippet, mdContext } from './render.js';
import { plainText } from './markdown.js';

const KEYS = {
  from: { label: 'от', aliases: ['от', 'from'], kind: 'user' },
  in: { label: 'в', aliases: ['в', 'in'], kind: 'channel' },
  has: { label: 'имеет', aliases: ['имеет', 'has'], kind: 'has' },
  mentions: { label: 'с упоминанием', aliases: ['с упоминанием', 'mentions'], kind: 'user' },
  before: { label: 'до', aliases: ['до', 'before'], kind: 'date' },
  after: { label: 'после', aliases: ['после', 'after'], kind: 'date' },
  during: { label: 'в день', aliases: ['в день', 'during'], kind: 'date' },
  author: { label: 'тип автора', aliases: ['тип автора', 'authortype'], kind: 'author' },
  pinned: { label: 'закреплено', aliases: ['закреплено', 'pinned'], kind: 'pinned' },
};

const HAS = [
  ['link', 'ссылку'], ['embed', 'эмбед'], ['attachment', 'вложение'], ['image', 'изображение'],
  ['video', 'видео'], ['sound', 'звук'], ['sticker', 'стикер'], ['poll', 'опрос'], ['forward', 'пересылку'],
];
const AUTHOR = [['user', 'пользователь'], ['bot', 'бот'], ['webhook', 'вебхук']];
const PINNED = [['yes', 'да'], ['no', 'нет']];
const DATE_OPS = [['before', 'До'], ['after', 'После'], ['during', 'В день']];

const HISTORY_KEY = 'archive-search-history';
const PAGE = 100;

const aliasList = Object.entries(KEYS)
  .flatMap(([key, k]) => k.aliases.map((a) => [a, key]))
  .sort((x, y) => y[0].length - x[0].length);
const PREFIX_RE = new RegExp(
  `(^|\\s)(${aliasList.map(([a]) => a.replace(/ /g, '\\s')).join('|')}):\\s*([^]*)$`,
  'i',
);

const norm = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е');

const SVG = (d) => `<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  user: SVG('<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'),
  channel: SVG('<path d="M10 3 8 21M16 3l-2 18M4 8.5h17M3 15.5h17"/>'),
  has: SVG('<path d="m21 11-8.5 8.5a5 5 0 0 1-7-7L14 4a3.5 3.5 0 0 1 5 5l-8.5 8.5a2 2 0 0 1-3-3L15 7"/>'),
  mention: SVG('<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>'),
  more: SVG('<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>'),
  search: SVG('<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>'),
  trash: SVG('<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>'),
  close: SVG('<path d="M6 6l12 12M18 6 6 18"/>'),
  chevron: SVG('<path d="m6 9 6 6 6-6"/>'),
  check: SVG('<path d="m5 12 5 5 9-10"/>'),
  plus: SVG('<path d="M12 5v14M5 12h14"/>'),
  calendar: SVG('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>'),
  bot: SVG('<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 14h.01M15 14h.01"/>'),
  pin: SVG('<path d="M12 17v5M9 3h6l-1 6 4 4H6l4-4-1-6Z"/>'),
};

export function initSearch(deps) {
  const { getArchive, openPanel, closePanel, isPanelOpen, hydrate } = deps;
  const box = document.querySelector('#search-box');
  const chipsEl = box.querySelector('.sb-chips');
  const input = document.querySelector('#search-input');
  const pop = document.querySelector('#search-pop');

  let filters = []; // [{ key, value, label, avatar? }]
  let index = null; // built lazily on the first search
  let building = null;
  let menu = []; // current popover rows: { action }
  let active = -1;
  let sort = 'new';
  let shown = PAGE;

  // ------------------------------------------------------------ helpers

  const archive = () => getArchive();
  const ctx = () => mdContext(archive());

  function userLabel(id) {
    const u = archive().user(id);
    return u.display_name || u.global_name || u.name;
  }

  function channelLabel(c) {
    if (!c.parent_id) return `${c.type === 'forum' || c.type === 'media' ? '' : '#'}${c.name}`;
    return `${archive().channelName(c.parent_id) || ''} › ${c.name}`;
  }

  function filterFor(key, value) {
    const kind = KEYS[key].kind;
    const a = archive();
    if (kind === 'user') {
      const u = a.user(value);
      return { key, value, label: userLabel(value), avatar: avatarHTML(value, userLabel(value), u.avatar, 'tiny') };
    }
    if (kind === 'channel') return { key, value, label: channelLabel(a.channel(value)) };
    if (kind === 'has') return { key, value, label: HAS.find((h) => h[0] === value)[1] };
    if (kind === 'author') return { key, value, label: AUTHOR.find((h) => h[0] === value)[1] };
    if (kind === 'pinned') return { key, value, label: PINNED.find((h) => h[0] === value)[1] };
    return { key, value, label: value }; // date, YYYY-MM-DD
  }

  function chipHTML(f, removable = true) {
    return `<span class="chip"><span class="chip-key">${esc(KEYS[f.key].label)}:</span>${f.avatar || ''}<span class="chip-val">${esc(f.label)}</span>${
      removable ? `<button class="chip-x" data-remove="${esc(f.key)}|${esc(f.value)}" aria-label="Убрать фильтр" tabindex="-1">${ICON.close}</button>` : ''
    }</span>`;
  }

  function renderChips() {
    chipsEl.innerHTML = filters.map((f) => chipHTML(f)).join('');
    hydrate(chipsEl);
    box.classList.toggle('has-chips', filters.length > 0);
    input.placeholder = filters.length ? '' : `Искать «${archive()?.guild.name || 'архив'}»`;
  }

  function addFilter(f) {
    if (!filters.some((x) => x.key === f.key && x.value === f.value)) {
      if (f.key === 'pinned') filters = filters.filter((x) => x.key !== 'pinned');
      filters.push(f);
    }
    renderChips();
  }

  function removeFilter(key, value) {
    filters = filters.filter((f) => !(f.key === key && f.value === value));
    renderChips();
  }

  // ------------------------------------------------------------ history

  function loadHistory() {
    try { return JSON.parse(localStorage.getItem(HISTORY_KEY)) || []; } catch { return []; }
  }

  function saveHistory(entry) {
    const list = loadHistory().filter((h) => JSON.stringify(h) !== JSON.stringify(entry));
    list.unshift(entry);
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 8))); } catch { /* private mode */ }
  }

  function clearHistory() {
    try { localStorage.removeItem(HISTORY_KEY); } catch { /* ignore */ }
  }

  // ------------------------------------------------------------ popover

  function openPop() {
    if (!archive()) return;
    renderPop();
    pop.hidden = false;
    box.classList.add('focused');
  }

  function closePop() {
    pop.hidden = true;
    box.classList.remove('focused');
    active = -1;
  }

  function setActive(i) {
    const rows = pop.querySelectorAll('[data-row]');
    if (!rows.length) { active = -1; return; }
    active = (i + rows.length) % rows.length;
    rows.forEach((r, n) => r.classList.toggle('active', n === active));
    rows[active].scrollIntoView({ block: 'nearest' });
  }

  function row(html, action, extraClass = '') {
    menu.push({ action });
    return `<button class="pop-row ${extraClass}" data-row="${menu.length - 1}" tabindex="-1">${html}</button>`;
  }

  function renderPop() {
    menu = [];
    active = -1;
    const m = PREFIX_RE.exec(input.value);
    pop.innerHTML = m ? suggestionsHTML(m) : defaultHTML();
    hydrate(pop);
    if (m) setActive(0);
  }

  function defaultHTML() {
    const prefix = (key) => () => {
      input.value = `${input.value.trim() ? `${input.value.trim()} ` : ''}${KEYS[key].label}: `;
      input.focus();
      renderPop();
    };
    const filterRows = [
      row(`${ICON.user}<span class="pop-text"><b>От конкретного пользователя</b><small><b>от:</b> пользователя</small></span>`, prefix('from')),
      row(`${ICON.channel}<span class="pop-text"><b>Поиск в определённом канале</b><small><b>в:</b> канале</small></span>`, prefix('in')),
      row(`${ICON.has}<span class="pop-text"><b>Поиск определённого типа данных</b><small><b>имеет:</b> ссылку, вложение или файл</small></span>`, prefix('has')),
      row(`${ICON.mention}<span class="pop-text"><b>Поиск упоминаний конкретного пользователя</b><small><b>с упоминанием:</b> пользователя</small></span>`, prefix('mentions')),
      row(`${ICON.more}<span class="pop-text"><b>Больше фильтров</b><small>даты, тип автора и другие фильтры</small></span>`, () => openModal()),
    ].join('');

    const history = loadHistory();
    const historyRows = history
      .map((h) => row(
        `${ICON.search}<span class="pop-hist">${(h.filters || []).map((f) => chipHTML(f, false)).join('')}${h.text ? `<span class="hist-text">${esc(h.text)}</span>` : ''}</span>`,
        () => { filters = h.filters || []; input.value = h.text || ''; renderChips(); submit(); },
      ))
      .join('');

    return `<div class="pop-head">Фильтры</div>${filterRows}${
      history.length
        ? `<div class="pop-head pop-head-row">История<button class="pop-trash" data-clear-history title="Очистить историю" aria-label="Очистить историю">${ICON.trash}</button></div>${historyRows}`
        : ''
    }`;
  }

  function suggestionsHTML(m) {
    const alias = norm(m[2]).replace(/\s+/g, ' ');
    const key = aliasList.find(([a]) => a === alias)[1];
    const partial = norm(m[3].trim());
    const before = input.value.slice(0, m.index + m[1].length);
    const pick = (value) => () => {
      addFilter(filterFor(key, value));
      input.value = before.trimEnd() ? `${before.trimEnd()} ` : '';
      input.focus();
      renderPop();
    };
    const a = archive();
    const kind = KEYS[key].kind;
    let rows = [];

    if (kind === 'user') {
      rows = Object.entries(a.users)
        .filter(([id, u]) => !partial || [u.display_name, u.global_name, u.name].some((n) => norm(n).includes(partial)))
        .sort((x, y) => userLabel(x[0]).localeCompare(userLabel(y[0]), 'ru'))
        .slice(0, 12)
        .map(([id, u]) => row(`${avatarHTML(id, userLabel(id), u.avatar, 'small')}<span class="pop-text"><b>${esc(userLabel(id))}</b><small>${esc(u.name)}</small></span>`, pick(id)));
    } else if (kind === 'channel') {
      rows = [...a.channels.values()]
        .filter((c) => c.type !== 'category' && !c.skipped)
        .filter((c) => !partial || norm(c.name).includes(partial))
        .slice(0, 12)
        .map((c) => row(`${ICON.channel}<span class="pop-text"><b>${esc(channelLabel(c))}</b>${c.category ? `<small>${esc(c.category.name)}</small>` : ''}</span>`, pick(c.id)));
    } else if (kind === 'has' || kind === 'author' || kind === 'pinned') {
      const list = kind === 'has' ? HAS : kind === 'author' ? AUTHOR : PINNED;
      rows = list
        .filter(([, l]) => !partial || norm(l).startsWith(partial))
        .map(([v, l]) => row(`${kind === 'author' ? ICON.bot : kind === 'pinned' ? ICON.pin : ICON.has}<span class="pop-text"><b>${esc(l)}</b></span>`, pick(v)));
    } else if (kind === 'date') {
      const typed = /^\d{4}-\d{2}-\d{2}$/.test(partial) ? partial : null;
      if (typed) rows.push(row(`${ICON.calendar}<span class="pop-text"><b>${esc(typed)}</b></span>`, pick(typed)));
      pop.dataset.dateKey = key;
      return `<div class="pop-head">${esc(KEYS[key].label)}: дата</div>${rows.join('')}<label class="pop-date">${ICON.calendar}<span>Выберите дату</span><input type="date" data-date-pick="${esc(key)}"></label>`;
    }
    if (!rows.length) return `<div class="pop-head">${esc(KEYS[key].label)}:</div><div class="pop-empty">Ничего не найдено</div>`;
    return `<div class="pop-head">${esc(KEYS[key].label)}:</div>${rows.join('')}`;
  }

  // ------------------------------------------------------------ search

  async function ensureIndex() {
    if (index) return index;
    if (!building) {
      building = (async () => {
        const a = archive();
        const channels = [...a.channels.values()].filter((c) => c.messages_file);
        const entries = [];
        let done = 0;
        for (const c of channels) {
          const msgs = await a.messages(c.id);
          for (const m of msgs) entries.push(indexEntry(a, c, m, msgs));
          done++;
          if (isPanelOpen('search')) {
            document.querySelector('#panel-body').innerHTML = `<div class="loading">Готовлю поиск: ${done} из ${channels.length} каналов…</div>`;
          }
        }
        return entries;
      })();
    }
    index = await building;
    return index;
  }

  function indexEntry(a, c, m, msgs) {
    const parts = [m.content];
    for (const e of m.embeds || []) parts.push(e.title, e.description, ...(e.fields || []).flatMap((f) => [f.name, f.value]));
    for (const x of m.attachments || []) parts.push(x.filename);
    for (const f of m.forwarded || []) parts.push(f.content);
    if (m.poll) parts.push(m.poll.question, ...m.poll.answers.map((x) => x.text));
    if (c.type === 'forum_post' && msgs[0] === m) parts.push(c.name);

    const has = new Set();
    const atts = [...(m.attachments || []), ...(m.forwarded || []).flatMap((f) => f.attachments || [])];
    if (/https?:\/\//.test(m.content || '') || (m.embeds || []).some((e) => e.url)) has.add('link');
    if ((m.embeds || []).length) has.add('embed');
    if (atts.length) has.add('attachment');
    for (const x of atts) {
      const t = x.content_type || '';
      if (t.startsWith('image/')) has.add('image');
      else if (t.startsWith('video/')) has.add('video');
      else if (t.startsWith('audio/')) has.add('sound');
    }
    if ((m.embeds || []).some((e) => e.type === 'image' || e.type === 'gifv' || e.image)) has.add('image');
    if ((m.embeds || []).some((e) => e.type === 'video')) has.add('video');
    if (m.stickers?.length) has.add('sticker');
    if (m.poll) has.add('poll');
    if (m.forwarded?.length) has.add('forward');

    const mentions = new Set([...(m.content || '').matchAll(/<@!?(\d+)>/g)].map((x) => x[1]));
    const user = a.users[m.author];
    const authorType = m.webhook ? 'webhook' : user?.bot ? 'bot' : 'user';
    const d = new Date(m.created_at);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    return { c, m, text: norm(parts.filter(Boolean).join(' \n ')), has, mentions, authorType, day };
  }

  function matches(e, terms, groups) {
    for (const [key, values] of groups) {
      const ok = values.some((v) => {
        switch (key) {
          case 'from': return e.m.author === v;
          case 'in': return e.c.id === v || e.c.parent_id === v;
          case 'has': return e.has.has(v);
          case 'mentions': return e.mentions.has(v);
          case 'before': return e.day < v;
          case 'after': return e.day > v;
          case 'during': return e.day === v;
          case 'author': return e.authorType === v;
          case 'pinned': return !!e.m.pinned === (v === 'yes');
          default: return true;
        }
      });
      if (!ok) return false;
    }
    return terms.every((t) => e.text.includes(t));
  }

  async function submit() {
    closePop();
    const text = input.value.trim();
    if (!text && !filters.length) {
      if (isPanelOpen('search')) closePanel();
      return;
    }
    saveHistory({ text, filters: filters.map(({ key, value, label }) => ({ key, value, label })) });
    shown = PAGE;
    openPanel('search', 'Результаты поиска');
    await ensureIndex();
    renderResults();
    input.blur();
  }

  function renderResults() {
    const body = document.querySelector('#panel-body');
    const terms = norm(input.value).split(/\s+/).filter(Boolean);
    const groups = new Map();
    for (const f of filters) {
      if (!groups.has(f.key)) groups.set(f.key, []);
      groups.get(f.key).push(f.value);
    }
    const hits = index.filter((e) => matches(e, terms, groups));
    hits.sort((x, y) => (sort === 'old' ? 1 : -1) * x.m.created_at.localeCompare(y.m.created_at));

    const head = `<div class="results-head"><span class="search-count">${count(hits.length, 'результат', 'результата', 'результатов')}</span><div class="tabs" role="tablist">${
      [['new', 'Новые'], ['old', 'Старые']]
        .map(([v, l]) => `<button role="tab" class="tab${sort === v ? ' on' : ''}" data-sort="${v}" aria-selected="${sort === v}">${l}</button>`)
        .join('')
    }</div></div>`;
    if (!hits.length) {
      body.innerHTML = `${head}<div class="empty">${ICON.search}<p>Ничего не найдено. Попробуйте другие слова или уберите часть фильтров.</p></div>`;
      return;
    }
    const a = archive();
    const c = ctx();
    body.innerHTML = `${head}${hits
      .slice(0, shown)
      .map(({ c: ch, m }) => {
        const author = authorOf(m, a);
        const where = channelLabel(ch);
        return `<a class="result" href="#c=${esc(ch.id)}&m=${esc(m.id)}">
          <div class="result-where">${esc(where)}</div>
          <div class="result-head">${avatarHTML(author.id, author.name, author.avatar, 'tiny')}<span class="name"${author.color ? ` style="color:${esc(author.color)}"` : ''}>${esc(author.name)}</span><time>${esc(fmt.dateTime(m.created_at))}</time></div>
          <div class="result-text">${highlight(snippetAround(m, terms, c), terms)}</div>
        </a>`;
      })
      .join('')}${hits.length > shown ? `<button class="more-btn" data-more>Показать ещё (${hits.length - shown})</button>` : ''}`;
    hydrate(body);
  }

  function snippetAround(m, terms, c) {
    const text = plainText(m.content, c).replace(/\s+/g, ' ').trim() || snippet(m, c, 400);
    const lower = norm(text);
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

  // ------------------------------------------------------------ "Фильтры" dialog

  const modal = document.querySelector('#filters-modal');

  function multiSelect({ options, selected, placeholder, single = false, searchable = false, onChange }) {
    const el = document.createElement('div');
    el.className = 'ms';
    const render = () => {
      const chosen = options.filter((o) => selected.has(o.value));
      el.querySelector('.ms-value').innerHTML = chosen.length
        ? chosen.map((o) => `<span class="ms-chip">${o.icon || ''}${esc(o.label)}${single ? '' : `<button class="ms-x" data-unpick="${esc(o.value)}" aria-label="Убрать" tabindex="-1">${ICON.close}</button>`}</span>`).join('')
        : `<span class="ms-placeholder">${esc(placeholder)}</span>`;
      hydrate(el);
      renderMenu();
    };
    const renderMenu = () => {
      const q = norm(el.querySelector('.ms-search')?.value || '');
      const list = options.filter((o) => !q || norm(o.label).includes(q) || norm(o.sub).includes(q)).slice(0, 60);
      el.querySelector('.ms-options').innerHTML = list.length
        ? list.map((o) => `<button type="button" class="ms-option${selected.has(o.value) ? ' on' : ''}" data-pick="${esc(o.value)}">${o.icon || ''}<span class="ms-label">${esc(o.label)}${o.sub ? `<small>${esc(o.sub)}</small>` : ''}</span><span class="ms-check">${ICON.check}</span></button>`).join('')
        : '<div class="pop-empty">Ничего не найдено</div>';
      hydrate(el.querySelector('.ms-options'));
    };
    el.innerHTML = `<button type="button" class="ms-control"><span class="ms-value"></span><span class="ms-chev">${ICON.chevron}</span></button>
      <div class="ms-menu" hidden>${searchable ? '<input class="ms-search" type="text" placeholder="Поиск">' : ''}<div class="ms-options"></div></div>`;
    el.addEventListener('click', (e) => {
      const unpick = e.target.closest('[data-unpick]');
      if (unpick) {
        e.stopPropagation();
        selected.delete(unpick.dataset.unpick);
        render();
        onChange();
        return;
      }
      const opt = e.target.closest('[data-pick]');
      if (opt) {
        const v = opt.dataset.pick;
        if (selected.has(v)) selected.delete(v);
        else {
          if (single) selected.clear();
          selected.add(v);
        }
        render();
        onChange();
        if (single) el.querySelector('.ms-menu').hidden = true;
        return;
      }
      if (e.target.closest('.ms-control')) {
        const menuEl = el.querySelector('.ms-menu');
        const opening = menuEl.hidden;
        modal.querySelectorAll('.ms-menu').forEach((x) => { x.hidden = true; });
        menuEl.hidden = !opening;
        if (opening) el.querySelector('.ms-search')?.focus();
      }
    });
    el.querySelector('.ms-search')?.addEventListener('input', renderMenu);
    render();
    return el;
  }

  function openModal() {
    closePop();
    const a = archive();
    const pickSet = (key) => new Set(filters.filter((f) => f.key === key).map((f) => f.value));
    const state = {
      from: pickSet('from'), in: pickSet('in'), has: pickSet('has'), mentions: pickSet('mentions'),
      author: pickSet('author'), pinned: pickSet('pinned'),
      dates: filters.filter((f) => KEYS[f.key].kind === 'date').map((f) => ({ op: f.key, value: f.value })),
    };
    const before = JSON.stringify(state, (k, v) => (v instanceof Set ? [...v] : v));

    const users = Object.entries(a.users)
      .map(([id, u]) => ({ value: id, label: userLabel(id), sub: u.name, icon: avatarHTML(id, userLabel(id), u.avatar, 'tiny') }))
      .sort((x, y) => x.label.localeCompare(y.label, 'ru'));
    const channels = [...a.channels.values()]
      .filter((c) => c.type !== 'category' && !c.skipped)
      .map((c) => ({ value: c.id, label: channelLabel(c), sub: c.category?.name || '' }));
    const example = (list, fallback) => (list[0] ? `Например, ${list[0].sub || list[0].label}` : fallback);

    modal.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="fm-title">
      <header class="modal-head"><h2 id="fm-title">Фильтры</h2><button class="icon-btn" data-modal-close aria-label="Закрыть">${ICON.close}</button></header>
      <div class="modal-body"></div>
      <footer class="modal-foot"><button class="link-btn" data-modal-clear>Очистить фильтры</button><span class="spacer"></span><button class="btn" data-modal-close>Отмена</button><button class="btn primary" data-modal-apply disabled>Применить фильтры</button></footer>
    </div>`;
    const body = modal.querySelector('.modal-body');
    const applyBtn = modal.querySelector('[data-modal-apply]');
    const changed = () => {
      applyBtn.disabled = JSON.stringify(state, (k, v) => (v instanceof Set ? [...v] : v)) === before;
    };
    const field = (title, hint, control) => {
      const f = document.createElement('div');
      f.className = 'field';
      f.innerHTML = `<div class="field-title">${esc(title)}</div><div class="field-hint">${esc(hint)}</div>`;
      f.append(control);
      body.append(f);
    };
    const opts = (list) => list.map(([value, label]) => ({ value, label }));

    field('От', 'Отправлено любым из выбранных пользователей',
      multiSelect({ options: users, selected: state.from, placeholder: example(users, 'Пользователь'), searchable: true, onChange: changed }));
    field('В', 'Отправлено в любом из выбранных каналов',
      multiSelect({ options: channels, selected: state.in, placeholder: example(channels, 'Канал'), searchable: true, onChange: changed }));
    field('Содержит', 'Содержит любые из выбранных типов данных',
      multiSelect({ options: opts(HAS), selected: state.has, placeholder: 'Любой контент', onChange: changed }));
    field('Упоминания', 'Содержит упоминание любого из выбранных пользователей',
      multiSelect({ options: users, selected: state.mentions, placeholder: example(users, 'Пользователь'), searchable: true, onChange: changed }));

    const dates = document.createElement('div');
    dates.className = 'date-rows';
    const renderDates = () => {
      dates.innerHTML = `${state.dates
        .map((d, i) => `<div class="date-row"><select data-date-op="${i}">${DATE_OPS.map(([v, l]) => `<option value="${v}"${d.op === v ? ' selected' : ''}>${l}</option>`).join('')}</select><input type="date" data-date-val="${i}" value="${esc(d.value)}"><button class="icon-btn" data-date-del="${i}" aria-label="Убрать дату">${ICON.close}</button></div>`)
        .join('')}<button class="btn wide" data-date-add>${ICON.plus}Добавить дату</button>`;
    };
    dates.addEventListener('click', (e) => {
      if (e.target.closest('[data-date-add]')) state.dates.push({ op: 'before', value: '' });
      else if (e.target.closest('[data-date-del]')) state.dates.splice(Number(e.target.closest('[data-date-del]').dataset.dateDel), 1);
      else return;
      renderDates();
      changed();
    });
    dates.addEventListener('change', (e) => {
      const op = e.target.dataset.dateOp;
      const val = e.target.dataset.dateVal;
      if (op !== undefined) state.dates[op].op = e.target.value;
      if (val !== undefined) state.dates[val].value = e.target.value;
      changed();
    });
    renderDates();
    field('Дата', 'Поиск по дате отправки сообщения', dates);

    field('Тип автора', 'Отправлено любым из выбранных типов автора',
      multiSelect({ options: opts(AUTHOR), selected: state.author, placeholder: 'Например, «бот»', onChange: changed }));
    field('Закреплено', 'Закреплено ли сообщение',
      multiSelect({ options: opts(PINNED), selected: state.pinned, placeholder: 'Например, «Да»', single: true, onChange: changed }));

    modal.onclick = (e) => {
      if (e.target === modal || e.target.closest('[data-modal-close]')) closeModal();
      else if (e.target.closest('[data-modal-clear]')) openModalCleared(); else if (e.target.closest('[data-modal-apply]')) {
        filters = [];
        for (const k of ['from', 'in', 'has', 'mentions', 'author', 'pinned']) {
          for (const v of state[k]) filters.push(filterFor(k, v));
        }
        for (const d of state.dates) if (d.value) filters.push(filterFor(d.op, d.value));
        renderChips();
        closeModal();
        submit();
      } else if (!e.target.closest('.ms')) {
        modal.querySelectorAll('.ms-menu').forEach((x) => { x.hidden = true; });
      }
    };
    modal.hidden = false;
    document.body.classList.add('no-scroll');
  }

  // "Очистить фильтры" rebuilds the dialog with nothing selected. The search box keeps
  // its filters until the user presses "Применить фильтры".
  function openModalCleared() {
    const saved = filters;
    filters = [];
    openModal();
    filters = saved;
    modal.querySelector('[data-modal-apply]').disabled = false;
  }

  function closeModal() {
    modal.hidden = true;
    modal.innerHTML = '';
    document.body.classList.remove('no-scroll');
  }

  // ------------------------------------------------------------ events

  input.addEventListener('focus', openPop);
  input.addEventListener('input', () => {
    if (pop.hidden) openPop();
    else renderPop();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (active >= 0 && !pop.hidden && menu[active]) menu[active].action();
      else submit();
      return;
    }
    if (e.key === 'Escape') {
      if (!pop.hidden) closePop();
      else { input.value = ''; filters = []; renderChips(); closePanel(); }
      input.blur();
      return;
    }
    if (e.key === 'Backspace' && input.selectionStart === 0 && input.selectionEnd === 0 && filters.length) {
      filters.pop();
      renderChips();
      renderPop();
    }
  });
  box.addEventListener('mousedown', (e) => {
    const x = e.target.closest('[data-remove]');
    if (x) {
      e.preventDefault();
      const [key, ...rest] = x.dataset.remove.split('|');
      removeFilter(key, rest.join('|'));
      input.focus();
      renderPop();
      return;
    }
    if (e.target !== input) {
      e.preventDefault();
      input.focus();
    }
  });
  pop.addEventListener('mousedown', (e) => {
    if (e.target.closest('input[type="date"]')) return;
    e.preventDefault(); // keep focus in the search box
    if (e.target.closest('[data-clear-history]')) {
      clearHistory();
      renderPop();
      return;
    }
    const r = e.target.closest('[data-row]');
    if (r) menu[Number(r.dataset.row)]?.action();
  });
  pop.addEventListener('change', (e) => {
    const key = e.target.dataset.datePick;
    if (!key || !e.target.value) return;
    const m = PREFIX_RE.exec(input.value);
    if (m) input.value = input.value.slice(0, m.index + m[1].length).trimEnd();
    addFilter(filterFor(key, e.target.value));
    input.focus();
    renderPop();
  });
  document.addEventListener('mousedown', (e) => {
    if (!pop.hidden && !box.contains(e.target) && !pop.contains(e.target)) closePop();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.hidden) closeModal();
  });
  document.querySelector('#panel').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-sort]');
    if (tab && isPanelOpen('search')) {
      sort = tab.dataset.sort;
      shown = PAGE;
      renderResults();
    }
    if (e.target.closest('[data-more]')) {
      shown += PAGE;
      renderResults();
    }
  });

  return {
    reset() {
      filters = [];
      index = null;
      building = null;
      input.value = '';
      renderChips();
      closePop();
    },
    focus() { input.focus(); },
  };
}
