// Discord-flavoured markdown to HTML. Input is untrusted: everything is
// escaped first and only the tags produced here end up in the output.
import { esc, fmt } from './util.js';

const HOLD = '\u0000';

const timestampFormats = {
  t: { hour: '2-digit', minute: '2-digit' },
  T: { hour: '2-digit', minute: '2-digit', second: '2-digit' },
  d: { day: '2-digit', month: '2-digit', year: 'numeric' },
  D: { day: 'numeric', month: 'long', year: 'numeric' },
  f: { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' },
  F: { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' },
};

function relative(date) {
  const rtf = new Intl.RelativeTimeFormat('ru', { numeric: 'auto' });
  const diff = (date - Date.now()) / 1000;
  const steps = [[60, 'second'], [60, 'minute'], [24, 'hour'], [30, 'day'], [12, 'month'], [Infinity, 'year']];
  let v = diff;
  for (const [size, unit] of steps) {
    if (Math.abs(v) < size) return rtf.format(Math.round(v), unit);
    v /= size;
  }
  return '';
}

function formatTimestamp(unix, style) {
  const date = new Date(Number(unix) * 1000);
  if (Number.isNaN(date.getTime())) return null;
  if (style === 'R') return relative(date);
  return new Intl.DateTimeFormat('ru-RU', timestampFormats[style] || timestampFormats.f).format(date);
}

export function emojiImg(id, name, animated) {
  const path = `media/emojis/${id}.${animated ? 'gif' : 'png'}`;
  const label = `:${name}:`;
  return `<img class="emoji" data-media="${esc(path)}" data-fallback="${esc(label)}" alt="${esc(label)}" title="${esc(label)}">`;
}

function inline(text, held) {
  // text is already escaped; returned string is HTML
  return text
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/__(?=\S)([\s\S]*?\S)__/g, '<u>$1</u>')
    .replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?![\w])/g, '$1<em>$2</em>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<s>$1</s>')
    .replace(/\|\|([\s\S]+?)\|\|/g, (_, inner) => held(`<span class="spoiler" tabindex="0">${inner}</span>`));
}

function isLink(url) {
  return /^https?:\/\//i.test(url);
}

/**
 * ctx: { userName(id), role(id) -> {name,color}|null, channelName(id), hasChannel(id) }
 * opts.inlineOnly: no headings, lists or quotes (used for reply previews and titles)
 */
export function markdown(source, ctx, opts = {}) {
  if (!source) return '';
  const holds = [];
  const held = (html) => `${HOLD}${holds.push(html) - 1}${HOLD}`;

  let text = String(source);

  // 1. code (raw, before escaping)
  text = text.replace(/```(?:([\w+#.-]{1,20})\n)?([\s\S]*?)```/g, (_, lang, code) =>
    held(opts.inlineOnly
      ? `<code>${esc(code.trim())}</code>`
      : `<pre class="code-block"${lang ? ` data-lang="${esc(lang)}"` : ''}><code>${esc(code.replace(/^\n+|\n+$/g, ''))}</code></pre>`));
  text = text.replace(/``([^`]+?)``|`([^`\n]+?)`/g, (_, a, b) => held(`<code>${esc(a ?? b)}</code>`));

  // 2. escape everything else
  text = esc(text);

  // 3. Discord tokens (they are escaped now: &lt;@123&gt;)
  text = text.replace(/&lt;@!?(\d+)&gt;/g, (_, id) =>
    held(`<span class="mention">@${esc(ctx.userName(id))}</span>`));
  text = text.replace(/&lt;@&amp;(\d+)&gt;/g, (_, id) => {
    const role = ctx.role(id);
    const style = role?.color ? ` style="--mention:${esc(role.color)}"` : '';
    return held(`<span class="mention role"${style}>@${esc(role?.name || 'удалённая роль')}</span>`);
  });
  text = text.replace(/&lt;#(\d+)&gt;/g, (_, id) => {
    const name = ctx.channelName(id);
    if (ctx.hasChannel(id)) return held(`<a class="mention" href="#c=${id}">#${esc(name)}</a>`);
    return held(`<span class="mention muted">#${esc(name || 'неизвестный-канал')}</span>`);
  });
  text = text.replace(/&lt;(a?):([A-Za-z0-9_~]+):(\d+)&gt;/g, (_, a, name, id) => held(emojiImg(id, name, a === 'a')));
  text = text.replace(/&lt;t:(-?\d+)(?::([tTdDfFR]))?&gt;/g, (whole, unix, style) => {
    const formatted = formatTimestamp(unix, style);
    if (!formatted) return whole;
    return held(`<time class="ts" title="${esc(fmt.full(Number(unix) * 1000))}">${esc(formatted)}</time>`);
  });
  text = text.replace(/@(everyone|here)\b/g, (_, w) => held(`<span class="mention">@${w}</span>`));

  // 4. links
  text = text.replace(/\[([^\]\n]+)\]\((?:&lt;)?(https?:\/\/[^\s)]+?)(?:&gt;)?\)/g, (whole, label, url) =>
    (isLink(url) ? held(`<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${label}</a>`) : whole));
  text = text.replace(/&lt;(https?:\/\/[^\s]+?)&gt;/g, (_, url) =>
    held(`<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${url}</a>`));
  text = text.replace(/https?:\/\/[^\s\u0000]+[^\s\u0000.,:;!?)\]'"]/g, (url) =>
    held(`<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${url}</a>`));

  // 5. blocks
  let html;
  if (opts.inlineOnly) {
    html = inline(text.replace(/\n/g, ' '), held);
  } else {
    html = blocks(text, held);
  }

  // 6. put held fragments back (they can nest)
  const restore = (s) => s.replace(/\u0000(\d+)\u0000/g, (_, i) => restore(holds[Number(i)]));
  return restore(html);
}

function blocks(text, held) {
  const lines = text.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (line.startsWith('&gt;&gt;&gt; ')) {
      const rest = [line.slice(13), ...lines.slice(i + 1)].join('\n');
      out.push(`<blockquote>${blocks(rest, held)}</blockquote>`);
      break;
    }
    if (/^&gt; /.test(line) || line === '&gt;') {
      const quoted = [];
      while (i < lines.length && (/^&gt; /.test(lines[i]) || lines[i] === '&gt;')) {
        quoted.push(lines[i].replace(/^&gt; ?/, ''));
        i++;
      }
      out.push(`<blockquote>${blocks(quoted.join('\n'), held)}</blockquote>`);
      continue;
    }
    const heading = /^(#{1,3}) (.+)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level + 2} class="md-h${level}">${inline(heading[2], held)}</h${level + 2}>`);
      i++;
      continue;
    }
    if (line.startsWith('-# ')) {
      out.push(`<div class="subtext">${inline(line.slice(3), held)}</div>`);
      i++;
      continue;
    }
    if (/^\s*[-*] \S/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*] \S/.test(lines[i])) {
        items.push(`<li>${inline(lines[i].replace(/^\s*[-*] /, ''), held)}</li>`);
        i++;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    if (/^\s*\d{1,3}\. \S/.test(line)) {
      const start = parseInt(line, 10);
      const items = [];
      while (i < lines.length && /^\s*\d{1,3}\. \S/.test(lines[i])) {
        items.push(`<li>${inline(lines[i].replace(/^\s*\d{1,3}\. /, ''), held)}</li>`);
        i++;
      }
      out.push(`<ol${start !== 1 ? ` start="${start}"` : ''}>${items.join('')}</ol>`);
      continue;
    }

    // plain paragraph lines until the next block element
    const para = [];
    while (
      i < lines.length &&
      !/^(&gt; |&gt;$|&gt;&gt;&gt; |#{1,3} |-# |\s*[-*] \S|\s*\d{1,3}\. \S)/.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    if (para.length) out.push(`<span class="p">${inline(para.join('\n'), held)}</span>`);
  }
  return out.join('');
}

// Plain text for previews and search snippets.
export function plainText(source, ctx) {
  return String(source || '')
    .replace(/<@!?(\d+)>/g, (_, id) => `@${ctx.userName(id)}`)
    .replace(/<@&(\d+)>/g, (_, id) => `@${ctx.role(id)?.name || 'роль'}`)
    .replace(/<#(\d+)>/g, (_, id) => `#${ctx.channelName(id) || 'канал'}`)
    .replace(/<a?:(\w+):\d+>/g, ':$1:')
    .replace(/<t:(-?\d+)(?::\w)?>/g, (_, unix) => fmt.dateTime(Number(unix) * 1000))
    .replace(/```[\w+#.-]*\n?|```|\|\||\*\*|__|~~/g, '')
    .replace(/^(#{1,3}|-#|>>>|>) /gm, '');
}

const EMOJI_ONLY = /^(?:\s|<a?:\w+:\d+>|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200d|\ufe0f|\u20e3|[#*0-9]\ufe0f?\u20e3)+$/u;

export function isJumbo(content) {
  if (!content || !EMOJI_ONLY.test(content)) return false;
  const custom = (content.match(/<a?:\w+:\d+>/g) || []).length;
  const unicode = (content.replace(/<a?:\w+:\d+>/g, '').match(/\p{Extended_Pictographic}/gu) || []).length;
  return custom + unicode > 0 && custom + unicode <= 27;
}
