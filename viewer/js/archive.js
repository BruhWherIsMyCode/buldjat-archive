import { mimeOf, mediaKind } from './util.js';

export const FORMAT_NAME = 'discord-museum-archive';
export const FORMAT_VERSION = 1;

// Mime types that are safe to open from a blob: URL. Everything else is
// served as a download so an archived HTML or SVG file cannot run scripts
// in the viewer's origin.
const INLINE_SAFE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/|audio\/)/;

export class Archive {
  static async open(source) {
    if (!source.has('manifest.json')) {
      throw new Error('В архиве нет manifest.json. Этот файл создан не нашим ботом-архиватором.');
    }
    const manifest = await source.json('manifest.json');
    if (manifest?.format !== FORMAT_NAME) {
      throw new Error('Неизвестный формат архива.');
    }
    if (manifest.version > FORMAT_VERSION) {
      throw new Error('Архив создан более новой версией бота. Обновите страницу просмотрщика.');
    }
    return new Archive(source, manifest);
  }

  constructor(source, manifest) {
    this.source = source;
    this.manifest = manifest;
    this.guild = manifest.guild || { name: 'Сервер' };
    this.users = manifest.users || {};
    this.roles = manifest.roles || {};
    this.channelNames = manifest.channel_names || {};
    this.channels = new Map(manifest.channels.map((c) => [c.id, c]));
    this._messages = new Map();
    this._urls = new Map();

    this.threadsByParent = new Map();
    for (const c of manifest.channels) {
      if (!c.parent_id) continue;
      if (!this.threadsByParent.has(c.parent_id)) this.threadsByParent.set(c.parent_id, []);
      this.threadsByParent.get(c.parent_id).push(c);
    }
    for (const list of this.threadsByParent.values()) {
      list.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
    }

    // Sidebar groups: one per category, channels in export order.
    const groups = new Map();
    for (const c of manifest.channels) {
      if (c.parent_id) continue;
      const key = c.category?.id || '';
      if (!groups.has(key)) groups.set(key, { category: c.category || null, channels: [] });
      groups.get(key).channels.push(c);
    }
    this.groups = [...groups.values()].sort(
      (a, b) => (a.category ? a.category.position ?? 0 : -1) - (b.category ? b.category.position ?? 0 : -1),
    );
  }

  get topChannels() {
    return this.groups.flatMap((g) => g.channels);
  }

  threadsOf(channelId) {
    return this.threadsByParent.get(channelId) || [];
  }

  channel(id) {
    return this.channels.get(id);
  }

  channelName(id) {
    return this.channels.get(id)?.name || this.channelNames[id] || null;
  }

  user(id) {
    return this.users[id] || { name: 'unknown', display_name: 'Неизвестный пользователь', missing: true };
  }

  displayName(id) {
    const u = this.user(id);
    return u.display_name || u.global_name || u.name;
  }

  role(id) {
    return this.roles[id] || null;
  }

  async messages(channelId) {
    if (this._messages.has(channelId)) return this._messages.get(channelId);
    const ch = this.channels.get(channelId);
    const promise = (async () => {
      const list = ch?.messages_file ? (await this.source.json(ch.messages_file)) || [] : [];
      const index = new Map();
      list.forEach((m, i) => index.set(m.id, i));
      list.index = index;
      return list;
    })();
    this._messages.set(channelId, promise);
    return promise;
  }

  hasMedia(path) {
    return !!path && this.source.has(path);
  }

  // Returns a blob: URL for a file inside the archive, or null if it is missing.
  async mediaUrl(path, { download = false } = {}) {
    if (!this.hasMedia(path)) return null;
    let type = mimeOf(path);
    if (download || !INLINE_SAFE.test(type)) type = 'application/octet-stream';
    const key = `${type}|${path}`;
    if (!this._urls.has(key)) {
      this._urls.set(key, this.source.blob(path, type).then((b) => (b ? URL.createObjectURL(b) : null)));
    }
    return this._urls.get(key);
  }

  // All images in a channel, in order, for the gallery and the lightbox.
  async imagesOf(channelId) {
    const msgs = await this.messages(channelId);
    const out = [];
    const add = (m, path, name, extra = {}) => {
      if (path) out.push({ path, name, messageId: m.id, author: m.author, date: m.created_at, ...extra });
    };
    for (const m of msgs) {
      const atts = [...(m.attachments || []), ...(m.forwarded || []).flatMap((f) => f.attachments || [])];
      for (const a of atts) {
        if (mediaKind(a) === 'image' && !/\.svg$/i.test(a.filename)) add(m, a.path, a.filename, { spoiler: a.spoiler });
      }
      for (const e of m.embeds || []) {
        const local = e._local || {};
        if (local.image) add(m, local.image, e.title || 'изображение');
        else if (local.thumbnail && (e.type === 'image' || e.type === 'article')) add(m, local.thumbnail, e.title || 'изображение');
      }
    }
    return out;
  }
}
