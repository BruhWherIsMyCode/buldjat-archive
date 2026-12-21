// A scrolling message list that renders a window of messages in chunks,
// loads more at either edge and drops far-away chunks, so channels with
// hundreds of thousands of messages stay fast.
import { messagesHTML } from './render.js';

const CHUNK = 80;
const MAX_CHUNKS = 8;
const EDGE_PX = 1500;

export class MessageList {
  /**
   * scroller: the scrolling element. msgs: sorted message array.
   * opts: { archive, ctx, channel, introHTML, hydrate(el) }
   */
  constructor(scroller, msgs, opts) {
    this.sc = scroller;
    this.msgs = msgs;
    this.opts = opts;
    this.start = 0;
    this.end = 0;
    this.busy = false;

    this.root = document.createElement('div');
    this.root.className = 'messages';
    this.intro = document.createElement('div');
    this.intro.className = 'list-intro';
    this.intro.innerHTML = opts.introHTML || '';
    this.body = document.createElement('div');
    this.outro = document.createElement('div');
    this.outro.className = 'list-outro';
    this.root.append(this.intro, this.body, this.outro);
    scroller.replaceChildren(this.root);

    this._onScroll = () => {
      if (this._tick) return;
      this._tick = true;
      requestAnimationFrame(() => {
        this._tick = false;
        this.check();
      });
    };
    scroller.addEventListener('scroll', this._onScroll, { passive: true });
  }

  destroy() {
    this.sc.removeEventListener('scroll', this._onScroll);
  }

  get length() {
    return this.msgs.length;
  }

  indexOf(id) {
    return this.msgs.index?.get(id) ?? this.msgs.findIndex((m) => m.id === id);
  }

  _chunk(from, to) {
    const el = document.createElement('div');
    el.className = 'chunk';
    el.dataset.from = from;
    el.dataset.to = to;
    el.innerHTML = messagesHTML(this.msgs, from, to, this.opts);
    this.opts.hydrate(el);
    return el;
  }

  _edges() {
    this.intro.hidden = this.start > 0;
    this.outro.hidden = this.end < this.msgs.length;
    this.outro.innerHTML = this.end >= this.msgs.length && this.msgs.length
      ? '<div class="list-end">Конец архива этого канала</div>'
      : '';
  }

  // Render a fresh window around message index `center`.
  renderAround(center) {
    const n = this.msgs.length;
    center = Math.max(0, Math.min(n - 1, center));
    this.start = Math.max(0, center - CHUNK);
    this.end = Math.min(n, center + CHUNK);
    this.body.replaceChildren();
    if (n) this.body.append(this._chunk(this.start, this.end));
    this._edges();
  }

  showStart() {
    this.renderAround(0);
    this.sc.scrollTop = 0;
    this.check();
  }

  showEnd() {
    this.renderAround(this.msgs.length - 1);
    this.sc.scrollTop = this.sc.scrollHeight;
    this.check();
  }

  // Scroll to a message by index, rendering around it if needed.
  showIndex(i, { highlight = true, block = 'center' } = {}) {
    if (i < 0 || i >= this.msgs.length) return false;
    if (i < this.start || i >= this.end) this.renderAround(i);
    const el = this.body.querySelector(`#m-${CSS.escape(this.msgs[i].id)}`);
    if (!el) return false;
    el.scrollIntoView({ block });
    if (highlight) {
      el.classList.remove('flash');
      void el.offsetWidth;
      el.classList.add('flash');
    }
    // the window may need filling above/below after the jump
    requestAnimationFrame(() => this.check());
    return true;
  }

  showDate(date) {
    const t = date.getTime();
    let lo = 0;
    let hi = this.msgs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (Date.parse(this.msgs[mid].created_at) < t) lo = mid + 1;
      else hi = mid;
    }
    if (lo >= this.msgs.length) lo = this.msgs.length - 1;
    return this.showIndex(lo, { block: 'start' });
  }

  // Where the reader is: the first visible message and how far it is scrolled past.
  position() {
    const { scrollTop, scrollHeight, clientHeight } = this.sc;
    const atEnd = this.end >= this.msgs.length && scrollHeight - scrollTop - clientHeight < 80;
    const top = this.sc.getBoundingClientRect().top;
    for (const el of this.body.querySelectorAll('.msg')) {
      const r = el.getBoundingClientRect();
      if (r.bottom > top) return { id: el.dataset.id, offset: r.top - top, atEnd };
    }
    return { id: null, offset: 0, atEnd: true };
  }

  restore(pos) {
    const i = pos.id ? this.indexOf(pos.id) : -1;
    if (pos.atEnd || i < 0) {
      this.showEnd();
      return;
    }
    this.showIndex(i, { highlight: false, block: 'start' });
    this.sc.scrollTop -= pos.offset;
  }

  check() {
    if (this.busy) return;
    this.busy = true;
    try {
      const { scrollTop, scrollHeight, clientHeight } = this.sc;
      if (scrollTop < EDGE_PX && this.start > 0) this._loadBefore();
      else if (scrollHeight - scrollTop - clientHeight < EDGE_PX && this.end < this.msgs.length) this._loadAfter();
    } finally {
      this.busy = false;
    }
  }

  _loadBefore() {
    const from = Math.max(0, this.start - CHUNK);
    const chunk = this._chunk(from, this.start);
    const before = this.sc.scrollHeight;
    const top = this.sc.scrollTop;
    this.body.prepend(chunk);
    this.start = from;
    this._edges();
    this.sc.scrollTop = top + (this.sc.scrollHeight - before);
    while (this.body.children.length > MAX_CHUNKS) {
      const last = this.body.lastElementChild;
      this.end = Number(last.dataset.from);
      last.remove();
    }
    this._edges();
    requestAnimationFrame(() => this.check());
  }

  _loadAfter() {
    const to = Math.min(this.msgs.length, this.end + CHUNK);
    this.body.append(this._chunk(this.end, to));
    this.end = to;
    while (this.body.children.length > MAX_CHUNKS) {
      const first = this.body.firstElementChild;
      const before = this.sc.scrollHeight;
      const top = this.sc.scrollTop;
      this.start = Number(first.dataset.to);
      first.remove();
      this._edges();
      this.sc.scrollTop = top - (before - this.sc.scrollHeight);
    }
    this._edges();
    requestAnimationFrame(() => this.check());
  }
}
