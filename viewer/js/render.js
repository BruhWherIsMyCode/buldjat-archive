// HTML for messages. Every value from the archive goes through esc() or markdown().
import { markdown, plainText, emojiImg, isJumbo } from './markdown.js';
import { esc, fmt, dayKey, fileSize, duration, mediaKind, hueOf, initialOf, count, num } from './util.js';

const NORMAL_TYPES = new Set(['default', 'reply', 'application_command', 'chat_input_command', 'context_menu_command']);
const GROUP_WINDOW_MS = 7 * 60 * 1000;

export function mdContext(archive) {
  return {
    userName: (id) => archive.displayName(id),
    role: (id) => archive.role(id),
    channelName: (id) => archive.channelName(id),
    hasChannel: (id) => {
      const c = archive.channel(id);
      return !!c && c.type !== 'category' && !c.skipped;
    },
  };
}

export function authorOf(m, archive) {
  if (m.webhook) {
    return { id: m.author, name: m.webhook.name, avatar: m.webhook.avatar, color: null, bot: true, username: m.webhook.name };
  }
  const u = archive.user(m.author);
  return {
    id: m.author,
    name: u.display_name || u.global_name || u.name,
    avatar: u.avatar,
    color: u.color,
    bot: u.bot,
    username: u.name,
  };
}

export function avatarHTML(id, name, path, size = '') {
  return `<span class="avatar ${size}" style="--hue:${hueOf(id)}" aria-hidden="true"><span>${esc(initialOf(name))}</span>${
    path ? `<img data-media="${esc(path)}" alt="">` : ''
  }</span>`;
}

function nameHTML(author) {
  const style = author.color ? ` style="color:${esc(author.color)}"` : '';
  return `<span class="name" title="${esc(author.username)}"${style}>${esc(author.name)}</span>${
    author.bot ? '<span class="bot-tag">БОТ</span>' : ''
  }`;
}

export function isContinuation(m, prev) {
  if (!prev || !NORMAL_TYPES.has(m.type) || !NORMAL_TYPES.has(prev.type)) return false;
  if ((m.reference && !m.reference.forward) || m.interaction) return false;
  if (m.author !== prev.author || (m.webhook?.name || '') !== (prev.webhook?.name || '')) return false;
  const gap = Date.parse(m.created_at) - Date.parse(prev.created_at);
  return gap >= 0 && gap < GROUP_WINDOW_MS && dayKey(m.created_at) === dayKey(prev.created_at);
}

export function dayDivider(date) {
  return `<div class="day-divider" role="separator"><span>${esc(fmt.day(date))}</span></div>`;
}

// ------------------------------------------------------------------ pieces

function interactionHTML(m, archive) {
  const i = m.interaction;
  const u = archive.user(i.user);
  const name = u.display_name || u.global_name || u.name;
  return `<div class="reply interaction">${avatarHTML(i.user, name, u.avatar, 'tiny')}<span class="name"${u.color ? ` style="color:${esc(u.color)}"` : ''}>${esc(name)}</span><span class="reply-text">использует${i.name ? ` <span class="cmd">/${esc(i.name)}</span>` : ' команду'}</span></div>`;
}

function replyHTML(m, archive, ctx) {
  if (m.interaction) return interactionHTML(m, archive);
  const ref = m.reference;
  if (!ref || ref.forward) return '';
  if (m.type === 'thread_starter_message') return '';
  let body;
  if (ref.deleted || (!ref.author && !ref.content)) {
    body = '<span class="reply-missing">Исходное сообщение было удалено</span>';
  } else {
    const a = archive.user(ref.author);
    const name = a.display_name || a.global_name || a.name;
    const text = ref.content
      ? markdown(ref.content, ctx, { inlineOnly: true })
      : `<em>${ref.has_media ? 'Нажмите, чтобы посмотреть вложение' : 'Сообщение'}</em>`;
    body = `${avatarHTML(ref.author, name, a.avatar, 'tiny')}<span class="name"${a.color ? ` style="color:${esc(a.color)}"` : ''}>${esc(name)}</span><span class="reply-text">${text}</span>`;
  }
  const target = ref.channel_id ? `${ref.channel_id}:${ref.message_id}` : ref.message_id;
  return `<div class="reply" data-jump="${esc(target)}">${body}</div>`;
}

function attachmentHTML(a, archive) {
  const kind = mediaKind(a);
  const have = archive.hasMedia(a.path);
  if (!have) {
    return `<div class="file missing"><span class="file-icon">⚠</span><span class="file-info"><span class="file-name">${esc(a.filename)}</span><span class="file-size">файл не сохранился</span></span></div>`;
  }
  const w = a.width || 0;
  const h = a.height || 0;
  const ratio = w && h ? ` style="aspect-ratio:${w}/${h};--w:${Math.min(w, 520)}px"` : '';
  const spoiler = a.spoiler ? ' spoiler-media' : '';
  if (kind === 'image' && !/\.svg$/i.test(a.filename)) {
    const gif = /\.gif$/i.test(a.filename) ? '<span class="gif-badge">GIF</span>' : '';
    return `<figure class="media image${spoiler}"${ratio}><img data-media="${esc(a.path)}" data-gallery="${esc(a.path)}" alt="${esc(a.description || a.filename)}" title="${esc(a.filename)}">${gif}${a.spoiler ? '<span class="spoiler-label">СПОЙЛЕР</span>' : ''}</figure>`;
  }
  if (kind === 'video') {
    return `<figure class="media video${spoiler}"${ratio}><video controls preload="metadata" data-media="${esc(a.path)}"></video></figure>`;
  }
  if (kind === 'audio') {
    return `<div class="audio${a.voice ? ' voice' : ''}"><div class="audio-head"><span class="file-icon">${a.voice ? '🎙' : '🎵'}</span><span class="file-name">${
      a.voice ? 'Голосовое сообщение' : esc(a.filename)
    }</span>${a.duration ? `<span class="file-size">${duration(a.duration)}</span>` : ''}</div><audio controls preload="none" data-media="${esc(a.path)}"></audio></div>`;
  }
  return `<div class="file"><span class="file-icon">📄</span><span class="file-info"><a class="file-name" data-media="${esc(a.path)}" data-download="1" download="${esc(a.filename)}">${esc(a.filename)}</a><span class="file-size">${fileSize(a.size)}</span></span></div>`;
}

function embedHTML(e, archive, ctx) {
  const local = e._local || {};
  // Bare image / gif link previews: show just the media.
  if (e.type === 'gifv' || (e.type === 'image' && !e.title && !e.description)) {
    const v = e.video || e.thumbnail || {};
    const vRatio = v.width && v.height ? ` style="aspect-ratio:${v.width}/${v.height};--w:${Math.min(v.width, 400)}px"` : '';
    if (e.type === 'gifv' && local.video && archive.hasMedia(local.video)) {
      return `<figure class="media video gifv"${vRatio}><video autoplay loop muted playsinline preload="auto" data-media="${esc(local.video)}"></video><span class="gif-badge">GIF</span></figure>`;
    }
    const path = local.thumbnail || local.image;
    if (path && archive.hasMedia(path)) {
      const t = e.thumbnail || e.image || {};
      const ratio = t.width && t.height ? ` style="aspect-ratio:${t.width}/${t.height};--w:${Math.min(t.width, 520)}px"` : '';
      return `<figure class="media image"${ratio}><img data-media="${esc(path)}" data-gallery="${esc(path)}" alt="">${e.type === 'gifv' ? '<span class="gif-badge">GIF</span>' : ''}</figure>`;
    }
    return ''; // the image was not saved; the link is still in the message text
  }

  const color = typeof e.color === 'number' ? `#${e.color.toString(16).padStart(6, '0')}` : null;
  const parts = [];
  if (e.provider?.name) parts.push(`<div class="embed-provider">${esc(e.provider.name)}</div>`);
  if (e.author?.name) {
    const icon = local.author_icon && archive.hasMedia(local.author_icon) ? `<img class="embed-icon" data-media="${esc(local.author_icon)}" alt="">` : '';
    const name = e.author.url
      ? `<a href="${esc(e.author.url)}" target="_blank" rel="noopener noreferrer nofollow">${esc(e.author.name)}</a>`
      : esc(e.author.name);
    parts.push(`<div class="embed-author">${icon}${name}</div>`);
  }
  if (e.title) {
    const title = markdown(e.title, ctx, { inlineOnly: true });
    parts.push(`<div class="embed-title">${e.url ? `<a href="${esc(e.url)}" target="_blank" rel="noopener noreferrer nofollow">${title}</a>` : title}</div>`);
  }
  if (e.description) parts.push(`<div class="embed-desc md">${markdown(e.description, ctx)}</div>`);
  if (e.fields?.length) {
    parts.push(`<div class="embed-fields">${e.fields
      .map((f) => `<div class="embed-field${f.inline ? ' inline' : ''}"><div class="embed-field-name">${markdown(f.name, ctx, { inlineOnly: true })}</div><div class="embed-field-value md">${markdown(f.value, ctx)}</div></div>`)
      .join('')}</div>`);
  }
  if (local.video && e.type === 'video') {
    parts.push(`<figure class="media video embed-media"><video controls preload="metadata" data-media="${esc(local.video)}"></video></figure>`);
  } else if (local.image && archive.hasMedia(local.image)) {
    parts.push(`<figure class="media image embed-media"><img data-media="${esc(local.image)}" data-gallery="${esc(local.image)}" alt=""></figure>`);
  }
  const footer = [];
  if (local.footer_icon && archive.hasMedia(local.footer_icon)) footer.push(`<img class="embed-icon" data-media="${esc(local.footer_icon)}" alt="">`);
  if (e.footer?.text) footer.push(`<span>${esc(e.footer.text)}</span>`);
  if (e.timestamp) footer.push(`${e.footer?.text ? '<span class="dot">•</span>' : ''}<span>${esc(fmt.dateTime(e.timestamp))}</span>`);
  if (footer.length) parts.push(`<div class="embed-footer">${footer.join('')}</div>`);

  const thumb = local.thumbnail && archive.hasMedia(local.thumbnail) && !local.image
    ? `<img class="embed-thumb" data-media="${esc(local.thumbnail)}" data-gallery="${esc(local.thumbnail)}" alt="">`
    : '';
  if (!parts.length && !thumb) return '';
  return `<div class="embed"${color ? ` style="--embed:${esc(color)}"` : ''}><div class="embed-body">${parts.join('')}</div>${thumb}</div>`;
}

function reactionsHTML(list) {
  return `<div class="reactions">${list
    .map((r) => {
      const e = r.emoji || {};
      const icon = e.id ? emojiImg(e.id, e.name, e.animated) : `<span class="emoji-text">${esc(e.name)}</span>`;
      return `<span class="reaction" title="${esc(e.id ? `:${e.name}:` : e.name)}">${icon}<span>${num(r.count)}</span></span>`;
    })
    .join('')}</div>`;
}

function pollHTML(p) {
  const total = p.total_votes || p.answers.reduce((s, a) => s + (a.votes || 0), 0);
  const max = Math.max(0, ...p.answers.map((a) => a.votes || 0));
  return `<div class="poll"><div class="poll-q">${esc(p.question)}</div><div class="poll-hint">${p.multiple ? 'Можно выбрать несколько ответов' : 'Один ответ'}</div>${p.answers
    .map((a) => {
      const votes = a.votes || 0;
      const pct = total ? Math.round((votes / total) * 100) : 0;
      const emoji = a.emoji ? (a.emoji.id ? emojiImg(a.emoji.id, a.emoji.name, a.emoji.animated) : esc(a.emoji.name)) : '';
      return `<div class="poll-a${votes === max && votes > 0 ? ' winner' : ''}"><div class="poll-bar" style="width:${pct}%"></div><span class="poll-text">${emoji} ${esc(a.text)}</span><span class="poll-votes">${count(votes, 'голос', 'голоса', 'голосов')} - ${pct}%</span></div>`;
    })
    .join('')}<div class="poll-hint">Всего ${count(total, 'голос', 'голоса', 'голосов')}${p.expires_at ? ` - завершён ${esc(fmt.dateTime(p.expires_at))}` : ''}</div></div>`;
}

function stickersHTML(list, archive) {
  return list
    .map((s) => (s.path && archive.hasMedia(s.path)
      ? `<img class="sticker" data-media="${esc(s.path)}" alt="${esc(s.name)}" title="Стикер: ${esc(s.name)}">`
      : `<div class="sticker-missing">Стикер: ${esc(s.name)}</div>`))
    .join('');
}

function forwardedHTML(list, archive, ctx) {
  return list
    .map((f) => `<div class="forwarded"><div class="forwarded-label">↪ Переслано</div>${
      f.content ? `<div class="content md">${markdown(f.content, ctx)}</div>` : ''
    }${(f.attachments || []).map((a) => attachmentHTML(a, archive)).join('')}${(f.embeds || []).map((e) => embedHTML(e, archive, ctx)).join('')}${
      f.created_at ? `<div class="forwarded-date">${esc(fmt.dateTime(f.created_at))}</div>` : ''
    }</div>`)
    .join('');
}

function threadChipHTML(m, archive) {
  const thread = archive.channel(m.id);
  if (!thread || !thread.parent_id || thread.type === 'forum_post') return '';
  return `<a class="thread-chip" href="#c=${esc(thread.id)}"><span class="thread-icon">🧵</span><span class="thread-name">${esc(thread.name)}</span><span class="thread-count">${count(thread.message_count || 0, 'сообщение', 'сообщения', 'сообщений')} →</span></a>`;
}

// ---------------------------------------------------------- system messages

function systemText(m, archive, channel) {
  const who = `<strong>${esc(authorOf(m, archive).name)}</strong>`;
  switch (m.type) {
    case 'new_member': return ['👋', `${who} присоединяется к серверу.`];
    case 'pins_add': return ['📌', `${who} закрепил(а) сообщение.`, m.reference ? m.reference.message_id : null];
    case 'thread_created': {
      const t = m.reference && archive.channel(m.reference.message_id);
      const name = t ? `<a href="#c=${esc(t.id)}">${esc(t.name)}</a>` : esc(m.content || 'ветку');
      return ['🧵', `${who} создал(а) ветку «${name}».`];
    }
    case 'premium_guild_subscription': return ['💎', `${who} бустит сервер!`];
    case 'premium_guild_tier_1':
    case 'premium_guild_tier_2':
    case 'premium_guild_tier_3': return ['💎', `${who} бустит сервер, и он получает новый уровень!`];
    case 'channel_name_change': return ['✏️', `${who} меняет название канала: <strong>${esc(m.content)}</strong>`];
    case 'channel_icon_change': return ['✏️', `${who} меняет значок канала.`];
    case 'channel_follow_add': return ['📢', `${who} подписал(а) канал на обновления <strong>${esc(m.content)}</strong>.`];
    case 'recipient_add': return ['➕', `${who} добавляет участника в ветку.`];
    case 'recipient_remove': return ['➖', `${who} убирает участника из ветки.`];
    case 'call': return ['📞', `${who} начинает звонок.`];
    case 'guild_invite_reminder': return ['✉️', 'Приглашайте друзей на сервер.'];
    case 'auto_moderation_action': return ['🛡️', 'Автомодерация заблокировала сообщение.'];
    case 'poll_result': return ['📊', `Опрос ${who} завершён.`];
    case 'stage_start': return ['🎙', `${who} начинает сцену.`];
    case 'stage_end': return ['🎙', `${who} завершает сцену.`];
    default:
      if (m.system_text) return ['ℹ️', esc(m.system_text)];
      return ['ℹ️', '<span class="sys-unknown">Служебное уведомление Discord</span>'];
  }
}

// ----------------------------------------------------------------- message

/**
 * opts: { prev, archive, ctx, channel, compact (pins/search: always full header), highlight }
 */
export function messageHTML(m, opts) {
  const { archive, ctx, prev, compact } = opts;
  const pinnedBadge = m.pinned ? '<span class="pin-badge" title="Закреплённое сообщение">📌</span>' : '';
  const time = `<time datetime="${esc(m.created_at)}" title="${esc(fmt.full(m.created_at))}">${esc(fmt.dateTime(m.created_at))}</time>`;

  if (!NORMAL_TYPES.has(m.type) && m.type !== 'thread_starter_message') {
    const [icon, text, jump] = systemText(m, archive, opts.channel);
    return `<div class="msg system${m.pinned ? ' pinned' : ''}" id="m-${esc(m.id)}" data-id="${esc(m.id)}"><span class="sys-icon">${icon}</span><div class="sys-body">${text} ${time}${
      jump ? ` <a class="sys-jump" data-jump="${esc(jump)}">Показать сообщение</a>` : ''
    }</div></div>`;
  }

  const continuation = !compact && isContinuation(m, prev);
  const author = authorOf(m, archive);
  const parts = [];

  if (m.type === 'thread_starter_message' && m.reference) {
    const ref = m.reference;
    const target = ref.channel_id ? `${ref.channel_id}:${ref.message_id}` : ref.message_id;
    const parentText = ref.content ? markdown(ref.content, ctx) : '<em>Исходное сообщение ветки</em>';
    parts.push(`<div class="starter-label">Сообщение, с которого началась ветка <a data-jump="${esc(target)}">перейти</a></div><div class="content md">${parentText}</div>`);
  }

  // Like Discord: a message that is only a link to an image shows just the image.
  const onlyImageLink = m.embeds?.length === 1 && ['image', 'gifv'].includes(m.embeds[0].type)
    && /^https?:\/\/\S+$/.test(m.content.trim())
    && Object.keys(m.embeds[0]._local || {}).some((k) => archive.hasMedia(m.embeds[0]._local[k]));
  if (m.content && !onlyImageLink) {
    const jumbo = isJumbo(m.content) ? ' jumbo' : '';
    const edited = m.edited_at ? ` <span class="edited" title="Изменено: ${esc(fmt.full(m.edited_at))}">(изменено)</span>` : '';
    parts.push(`<div class="content md${jumbo}">${markdown(m.content, ctx)}${edited}</div>`);
  }
  if (m.forwarded?.length) parts.push(forwardedHTML(m.forwarded, archive, ctx));
  if (m.attachments?.length) {
    const visual = m.attachments.filter((a) => ['image', 'video'].includes(mediaKind(a)) && archive.hasMedia(a.path));
    const grid = visual.length > 1 ? ` grid-${Math.min(visual.length, 4)}` : '';
    parts.push(`<div class="attachments${grid}">${m.attachments.map((a) => attachmentHTML(a, archive)).join('')}</div>`);
  }
  if (m.embeds?.length) parts.push(m.embeds.map((e) => embedHTML(e, archive, ctx)).join(''));
  if (m.stickers?.length) parts.push(stickersHTML(m.stickers, archive));
  if (m.poll) parts.push(pollHTML(m.poll));
  if (m.reactions?.length) parts.push(reactionsHTML(m.reactions));
  const chip = threadChipHTML(m, archive);
  if (chip) parts.push(chip);

  const cls = ['msg'];
  if (continuation) cls.push('cont');
  if (m.pinned) cls.push('pinned');
  if (opts.highlight) cls.push('highlight');

  const gutter = continuation
    ? `<span class="hover-time" title="${esc(fmt.full(m.created_at))}">${esc(fmt.time(m.created_at))}</span>`
    : avatarHTML(author.id, author.name, author.avatar);
  const header = continuation ? '' : `<div class="msg-head">${nameHTML(author)}${time}${pinnedBadge}</div>`;

  return `<div class="${cls.join(' ')}" id="m-${esc(m.id)}" data-id="${esc(m.id)}">${replyHTML(m, archive, ctx)}<div class="msg-row"><div class="gutter">${gutter}</div><div class="msg-body">${header}${continuation && m.pinned ? pinnedBadge : ''}${parts.join('')}</div></div></div>`;
}

export function messagesHTML(msgs, from, to, opts) {
  let html = '';
  for (let i = from; i < to; i++) {
    const m = msgs[i];
    const prev = i > 0 ? msgs[i - 1] : null;
    if (!prev || dayKey(prev.created_at) !== dayKey(m.created_at)) html += dayDivider(m.created_at);
    html += messageHTML(m, { ...opts, prev: prev && dayKey(prev.created_at) === dayKey(m.created_at) ? prev : null });
  }
  return html;
}

export function snippet(m, ctx, max = 140) {
  let text = plainText(m.content, ctx).replace(/\s+/g, ' ').trim();
  if (!text && m.forwarded?.length) text = plainText(m.forwarded[0].content, ctx).replace(/\s+/g, ' ').trim();
  if (!text && m.embeds?.length) text = m.embeds[0].title || m.embeds[0].description || '';
  if (!text && m.attachments?.length) text = `📎 ${m.attachments.map((a) => a.filename).join(', ')}`;
  if (!text && m.stickers?.length) text = `Стикер: ${m.stickers[0].name}`;
  if (!text && m.poll) text = `📊 ${m.poll.question}`;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
