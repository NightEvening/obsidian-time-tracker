'use strict';
const { Plugin, ItemView, Modal, Notice, Platform, PluginSettingTab, Setting, setIcon } = require('obsidian');

const VIEW_TYPE = 'time-tracker-report';
const DAY = 86400000;
const DEFAULTS = { boardPath: '', weekStart: 1 };
const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const WD = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб']; // index = Date.getDay()
const STEPS = [60, 300, 600, 900, 1800, 3600, 7200, 10800, 14400, 21600, 28800, 43200, 86400, 172800, 432000];

/* ---------- helpers ---------- */
const pad = (n) => String(n).padStart(2, '0');
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const fmtClock = (s) => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`; };
const fmtDur = (s) => {
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h) return `${h} ч ${pad(m)} м`;
  if (m) return `${m} м`;
  return `${s} с`;
};
const axisFmt = (s) => (s === 0 ? '0' : s >= 3600 ? `${Math.round(s / 360) / 10} ч` : `${Math.round(s / 60)} м`);
const hm = (ts) => { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const dayStart = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
const addDays = (ts, n) => { const d = new Date(ts); d.setDate(d.getDate() + n); return d.getTime(); };
const keyOf = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const weekStartOf = (ts, ws) => { const d = new Date(dayStart(ts)); d.setDate(d.getDate() - ((d.getDay() - ws + 7) % 7)); return d.getTime(); };
const monthStartOf = (ts) => { const d = new Date(ts); return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); };
const addMonths = (ts, n) => { const d = new Date(ts); return new Date(d.getFullYear(), d.getMonth() + n, 1).getTime(); };
const toLocalInput = (ts) => { const d = new Date(ts); return `${keyOf(ts)}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const dText = (ts) => { const d = new Date(ts); return `${d.getDate()} ${MONTHS_GEN[d.getMonth()]}`; };
const parseTags = (s) => [...new Set(s.split(/[,\s]+/).map((t) => t.replace(/^#/, '').trim()).filter(Boolean))];
const hashHue = (str) => { let h = 0; for (const c of str) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 360; };
const colorOf = (p) => (p ? `hsl(${hashHue(p)},52%,52%)` : 'hsl(0,0%,60%)');

const NS = 'http://www.w3.org/2000/svg';
function sv(tag, attrs, parent, text) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (text != null) e.textContent = text;
  if (parent) parent.appendChild(e);
  return e;
}

// split an entry into per-day or per-hour pieces clipped to [from, to)
function* pieces(e, from, to, unit) {
  let cur = Math.max(e.start, from);
  const end = Math.min(e.end, to);
  while (cur < end) {
    let next;
    if (unit === 'day') next = addDays(dayStart(cur), 1);
    else { const d = new Date(cur); d.setMinutes(0, 0, 0); next = d.getTime() + 3600000; }
    const stop = Math.min(next, end);
    yield { ts: cur, sec: (stop - cur) / 1000 };
    cur = stop;
  }
}

/* ---------- plugin ---------- */
module.exports = class TimeTrackerPlugin extends Plugin {
  async onload() {
    await this.loadAll();

    this.registerView(VIEW_TYPE, (leaf) => new ReportView(leaf, this));
    this.addRibbonIcon('timer', 'Time Tracker: отчёты', () => this.openReport());

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass('tt-status');
    this.statusEl.addEventListener('click', () => this.toggle());

    this.addCommand({ id: 'start', name: 'Начать таймер', callback: () => new StartModal(this.app, this).open() });
    this.addCommand({ id: 'stop', name: 'Остановить таймер', callback: () => this.stopTimer() });
    this.addCommand({ id: 'toggle', name: 'Старт / стоп', callback: () => this.toggle() });
    this.addCommand({ id: 'continue', name: 'Продолжить последнюю задачу', callback: () => this.continueLast() });
    this.addCommand({ id: 'report', name: 'Открыть отчёты', callback: () => this.openReport() });
    this.addCommand({ id: 'export', name: 'Экспорт в CSV', callback: () => this.exportCsv() });

    this.addSettingTab(new TTSettings(this.app, this));
    this.registerInterval(window.setInterval(() => this.tick(), 1000));
    this.updateStatus();
  }

  async loadAll() {
    const d = Object.assign({ settings: {}, entries: [], running: null }, await this.loadData());
    this.settings = Object.assign({}, DEFAULTS, d.settings);
    this.entries = d.entries;
    this.running = d.running;
  }
  async saveAll() {
    await this.saveData({ settings: this.settings, entries: this.entries, running: this.running });
  }
  // called by Obsidian when data.json was changed by sync from another device
  async onExternalSettingsChange() {
    await this.loadAll();
    this.updateStatus();
    this.eachView((v) => v.render());
  }

  toggle() { if (this.running) this.stopTimer(); else new StartModal(this.app, this).open(); }

  startTimer(d) {
    if (this.running) this.stopTimer(true);
    this.running = { task: (d.task || '').trim(), project: (d.project || '').trim(), tags: d.tags || [], start: Date.now() };
    this.changed();
  }
  stopTimer(silent) {
    if (!this.running) return;
    const r = this.running;
    const end = Date.now();
    this.running = null;
    if (end - r.start >= 1000) this.entries.push({ id: uid(), task: r.task, project: r.project, tags: r.tags, start: r.start, end });
    this.changed();
    if (!silent) new Notice(`Остановлено: ${fmtDur((end - r.start) / 1000)}`);
  }
  continueLast() {
    const last = [...this.entries].sort((a, b) => b.end - a.end)[0];
    if (!last) { new Notice('Пока нет записей'); return; }
    this.startTimer(last);
  }

  allEntries() {
    const list = this.entries.slice();
    if (this.running) list.push({ id: 'running', ...this.running, end: Date.now(), running: true });
    return list;
  }

  changed() {
    this.saveAll();
    this.updateStatus();
    this.eachView((v) => v.render());
  }
  eachView(fn) {
    this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((l) => { if (l.view instanceof ReportView) fn(l.view); });
  }
  tick() { this.updateStatus(); this.eachView((v) => v.updateLive()); }
  updateStatus() {
    if (!this.running) { this.statusEl.setText('Start'); this.statusEl.removeClass('tt-active'); return; }
    const r = this.running;
    this.statusEl.setText(`${r.task || 'Без названия'} · ${fmtClock((Date.now() - r.start) / 1000)}`);
    this.statusEl.addClass('tt-active');
  }

  async openReport() {
    const ex = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (ex) { this.app.workspace.revealLeaf(ex); return; }
    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  // cards and columns of the chosen kanban board (Kanban plugin markdown format)
  async boardData() {
    const out = { cards: [], columns: [] };
    const p = this.settings.boardPath;
    if (!p) return out;
    const f = this.app.vault.getAbstractFileByPath(p);
    if (!f || !f.extension) return out;
    const text = await this.app.vault.cachedRead(f);
    let col = '';
    for (const raw of text.split('\n')) {
      const line = raw.trimEnd();
      if (line.startsWith('%% kanban:settings') || line.trim() === '***') break;
      const h = line.match(/^##\s+(.*)$/);
      if (h) { col = h[1].replace(/\s*\(\d+\)\s*$/, '').trim(); out.columns.push(col); continue; }
      const c = line.match(/^- \[[ xX]\]\s+(.*)$/);
      if (c && col) {
        let t = c[1];
        const tags = (t.match(/#[^\s#]+/g) || []).map((x) => x.slice(1));
        t = t.replace(/@@?\{[^}]*\}/g, '').replace(/#[^\s#]+/g, '').replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, '$1').replace(/\s\^[\w-]+$/, '').replace(/\s+/g, ' ').trim();
        if (t) out.cards.push({ title: t, column: col, tags });
      }
    }
    return out;
  }

  // suggestions: history first (newest wins), then board cards
  async suggestions() {
    const { cards, columns } = await this.boardData();
    const tasks = new Map(), projects = new Map(), tags = new Map();
    const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
    const hist = [...this.entries].sort((a, b) => b.start - a.start);
    for (const e of hist) {
      if (e.task && !tasks.has(e.task)) tasks.set(e.task, { project: e.project, tags: e.tags || [] });
      if (e.project) bump(projects, e.project);
      (e.tags || []).forEach((t) => bump(tags, t));
    }
    for (const c of cards) {
      if (!tasks.has(c.title)) tasks.set(c.title, { project: c.column, tags: c.tags });
      c.tags.forEach((t) => { if (!tags.has(t)) tags.set(t, 0); });
    }
    columns.forEach((c) => { if (!projects.has(c)) projects.set(c, 0); });
    const top = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
    return { tasks, projects: top(projects), tags: top(tags) };
  }

  async exportCsv() {
    const esc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
    const rows = [['start', 'end', 'minutes', 'project', 'task', 'tags'].join(',')];
    [...this.entries].sort((a, b) => a.start - b.start).forEach((e) => {
      rows.push([esc(toLocalInput(e.start)), esc(toLocalInput(e.end)), Math.round((e.end - e.start) / 60000), esc(e.project), esc(e.task), esc((e.tags || []).join(' '))].join(','));
    });
    const path = 'Time Tracker export.csv';
    await this.app.vault.adapter.write(path, rows.join('\n'));
    new Notice(`Экспортировано в ${path}`);
  }
};

/* ---------- start modal ---------- */
class StartModal extends Modal {
  constructor(app, plugin, pre) {
    super(app);
    this.plugin = plugin;
    pre = pre || {};
    this.task = pre.task || '';
    this.project = pre.project || '';
    this.tags = [...(pre.tags || [])];
  }
  async onOpen() {
    const sug = await this.plugin.suggestions();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('tt-modal');
    contentEl.createEl('h3', { text: this.plugin.running ? 'Переключить задачу' : 'Начать таймер' });

    const mkRow = (label, placeholder, value) => {
      const r = contentEl.createDiv('tt-field');
      r.createEl('label', { text: label });
      const i = r.createEl('input', { type: 'text', placeholder });
      i.value = value;
      const sg = r.createDiv('tt-chips tt-sug');
      return { i, s: sg };
    };
    const taskRow = mkRow('Задача', 'Над чем работаете?', this.task);
    const projRow = mkRow('Проект', 'Проект или колонка доски', this.project);
    const taskIn = taskRow.i, projIn = projRow.i;

    const tr = contentEl.createDiv('tt-field');
    tr.createEl('label', { text: 'Теги' });
    const chips = tr.createDiv('tt-chips');
    const tagIn = tr.createEl('input', { type: 'text', placeholder: 'новый тег и Enter' });
    const renderChips = () => {
      chips.empty();
      [...new Set([...this.tags, ...sug.tags.slice(0, 12)])].forEach((t) => {
        const c = chips.createEl('span', { text: '#' + t, cls: 'tt-chip' + (this.tags.includes(t) ? ' on' : '') });
        c.onclick = () => {
          this.tags = this.tags.includes(t) ? this.tags.filter((x) => x !== t) : [...this.tags, t];
          renderChips();
        };
      });
    };
    renderChips();

    // picking a known task fills in its usual project and tags
    const autofill = () => {
      const s = sug.tasks.get(taskIn.value.trim());
      if (!s) return;
      if (!projIn.value.trim() && s.project) projIn.value = s.project;
      if (!this.tags.length && s.tags && s.tags.length) { this.tags = [...s.tags]; renderChips(); }
    };
    const renderProjSug = () => {
      const q = projIn.value.trim().toLowerCase();
      projRow.s.empty();
      sug.projects.filter((x) => x.toLowerCase().includes(q) && x.toLowerCase() !== q).slice(0, 8).forEach((x) => {
        const c = projRow.s.createEl('span', { text: x, cls: 'tt-chip' });
        c.onclick = () => { projIn.value = x; renderProjSug(); };
      });
    };
    const renderTaskSug = () => {
      const q = taskIn.value.trim().toLowerCase();
      taskRow.s.empty();
      [...sug.tasks.keys()].filter((x) => x.toLowerCase().includes(q) && x.toLowerCase() !== q).slice(0, 6).forEach((x) => {
        const c = taskRow.s.createEl('span', { text: x, cls: 'tt-chip' });
        c.onclick = () => { taskIn.value = x; autofill(); renderTaskSug(); renderProjSug(); };
      });
    };
    taskIn.addEventListener('input', () => { autofill(); renderTaskSug(); renderProjSug(); });
    projIn.addEventListener('input', renderProjSug);
    renderTaskSug();
    renderProjSug();

    const go = () => {
      parseTags(tagIn.value).forEach((t) => { if (!this.tags.includes(t)) this.tags.push(t); });
      this.plugin.startTimer({ task: taskIn.value, project: projIn.value, tags: this.tags });
      this.close();
    };
    const onEnter = (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } };
    taskIn.addEventListener('keydown', onEnter);
    projIn.addEventListener('keydown', onEnter);
    tagIn.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (tagIn.value.trim()) {
        parseTags(tagIn.value).forEach((t) => { if (!this.tags.includes(t)) this.tags.push(t); });
        tagIn.value = '';
        renderChips();
      } else go();
    });

    const btns = contentEl.createDiv('tt-modal-buttons');
    btns.createEl('button', { text: 'Отмена' }).onclick = () => this.close();
    btns.createEl('button', { text: 'Старт', cls: 'mod-cta' }).onclick = go;
    setTimeout(() => taskIn.focus(), 0);
  }
  onClose() { this.contentEl.empty(); }
}

/* ---------- edit modal ---------- */
class EditModal extends Modal {
  constructor(app, plugin, entry, isNew) {
    super(app);
    this.plugin = plugin;
    this.e = entry;
    this.isNew = isNew;
  }
  async onOpen() {
    const sug = await this.plugin.suggestions();
    const { contentEl } = this;
    contentEl.addClass('tt-modal');
    contentEl.createEl('h3', { text: this.isNew ? 'Новая запись' : 'Изменить запись' });
    const field = (label, type, value, list) => {
      const r = contentEl.createDiv('tt-field');
      r.createEl('label', { text: label });
      const i = r.createEl('input', { type });
      i.value = value;
      if (list) {
        i.setAttr('list', list.id);
        const dl = r.createEl('datalist', { attr: { id: list.id } });
        list.items.slice(0, 300).forEach((v) => dl.createEl('option', { value: v }));
      }
      return i;
    };
    const task = field('Задача', 'text', this.e.task || '', { id: 'tt-e-tasks', items: [...sug.tasks.keys()] });
    const project = field('Проект', 'text', this.e.project || '', { id: 'tt-e-proj', items: sug.projects });
    const tags = field('Теги (через запятую)', 'text', (this.e.tags || []).join(', '));
    const start = field('Начало', 'datetime-local', toLocalInput(this.e.start));
    const end = field('Конец', 'datetime-local', toLocalInput(this.e.end));

    const btns = contentEl.createDiv('tt-modal-buttons');
    if (!this.isNew) {
      const del = btns.createEl('button', { text: 'Удалить', cls: 'mod-warning' });
      del.onclick = () => {
        this.plugin.entries = this.plugin.entries.filter((x) => x.id !== this.e.id);
        this.plugin.changed();
        this.close();
      };
    }
    btns.createEl('button', { text: 'Отмена' }).onclick = () => this.close();
    btns.createEl('button', { text: 'Сохранить', cls: 'mod-cta' }).onclick = () => {
      const s = new Date(start.value).getTime(), en = new Date(end.value).getTime();
      if (!(s < en)) { new Notice('Конец должен быть позже начала'); return; }
      Object.assign(this.e, { task: task.value.trim(), project: project.value.trim(), tags: parseTags(tags.value), start: s, end: en });
      if (this.isNew) this.plugin.entries.push(this.e);
      this.plugin.changed();
      this.close();
    };
  }
  onClose() { this.contentEl.empty(); }
}

/* ---------- report view ---------- */
class ReportView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.mode = 'week';
    this.anchor = Date.now();
  }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Time Tracker'; }
  getIcon() { return 'timer'; }
  async onOpen() {
    this.contentEl.addClass('tt-view');
    this.registerDomEvent(window, 'resize', () => {
      window.clearTimeout(this._rt);
      this._rt = window.setTimeout(() => this.render(), 250);
    });
    this.render();
  }

  range() {
    const ws = this.plugin.settings.weekStart;
    let from, to;
    if (this.mode === 'day') { from = dayStart(this.anchor); to = addDays(from, 1); }
    else if (this.mode === 'week') { from = weekStartOf(this.anchor, ws); to = addDays(from, 7); }
    else { from = monthStartOf(this.anchor); to = addMonths(from, 1); }
    return { from, to };
  }
  rangeLabel(from, to) {
    if (this.mode === 'day') { const d = new Date(from); return `${WD[d.getDay()]}, ${dText(from)} ${d.getFullYear()}`; }
    if (this.mode === 'week') {
      const a = new Date(from), b = new Date(addDays(to, -1));
      if (a.getMonth() === b.getMonth()) return `${a.getDate()}–${b.getDate()} ${MONTHS_GEN[b.getMonth()]} ${b.getFullYear()}`;
      return `${a.getDate()} ${MONTHS_SHORT[a.getMonth()]} – ${b.getDate()} ${MONTHS_SHORT[b.getMonth()]} ${b.getFullYear()}`;
    }
    const d = new Date(from);
    return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  }
  shift(n) {
    if (this.mode === 'day') this.anchor = addDays(this.anchor, n);
    else if (this.mode === 'week') this.anchor = addDays(this.anchor, 7 * n);
    else this.anchor = addMonths(this.anchor, n);
    this.render();
  }

  updateLive() {
    if (!this.liveEl) return;
    const r = this.plugin.running;
    this.liveEl.setText(r
      ? `${r.task || 'Без названия'}${r.project ? ' · ' + r.project : ''} — ${fmtClock((Date.now() - r.start) / 1000)}`
      : 'Таймер не запущен');
  }

  render() {
    const el = this.contentEl;
    const scroll = el.scrollTop;
    el.empty();
    const plugin = this.plugin;
    const ws = plugin.settings.weekStart;
    const { from, to } = this.range();
    const all = plugin.allEntries();

    /* live bar */
    const live = el.createDiv('tt-live');
    this.liveEl = live.createSpan({ cls: 'tt-live-text' });
    const lb = live.createDiv('tt-live-btns');
    const main = lb.createEl('button', { cls: 'mod-cta', text: plugin.running ? 'Стоп' : 'Старт' });
    main.onclick = () => (plugin.running ? plugin.stopTimer() : new StartModal(this.app, plugin).open());
    if (plugin.running) lb.createEl('button', { text: 'Сменить' }).onclick = () => new StartModal(this.app, plugin).open();
    lb.createEl('button', { text: '+ Запись' }).onclick = () => {
      const now = Date.now();
      new EditModal(this.app, plugin, { id: uid(), task: '', project: '', tags: [], start: now - 3600000, end: now }, true).open();
    };
    this.updateLive();

    /* header */
    const head = el.createDiv('tt-head');
    const tabs = head.createDiv('tt-tabs');
    [['day', 'День'], ['week', 'Неделя'], ['month', 'Месяц']].forEach(([m, t]) => {
      const b = tabs.createEl('button', { text: t, cls: this.mode === m ? 'on' : '' });
      b.onclick = () => { this.mode = m; this.render(); };
    });
    const nav = head.createDiv('tt-nav');
    nav.createEl('button', { text: '‹' }).onclick = () => this.shift(-1);
    nav.createSpan({ text: this.rangeLabel(from, to), cls: 'tt-range' });
    nav.createEl('button', { text: '›' }).onclick = () => this.shift(1);
    nav.createEl('button', { text: 'Сегодня' }).onclick = () => { this.anchor = Date.now(); this.render(); };

    /* aggregate */
    const unit = this.mode === 'day' ? 'hour' : 'day';
    const buckets = [];
    const idx = new Map();
    if (unit === 'hour') {
      for (let h = 0; h < 24; h++) buckets.push({ short: String(h), full: `${pad(h)}:00`, total: 0, proj: new Map() });
    } else {
      for (let d = from; d < to; d = addDays(d, 1)) {
        const dt = new Date(d);
        idx.set(keyOf(d), buckets.length);
        buckets.push({
          short: this.mode === 'week' ? `${WD[dt.getDay()]} ${dt.getDate()}` : String(dt.getDate()),
          full: `${WD[dt.getDay()]}, ${dText(d)}`, total: 0, proj: new Map(),
        });
      }
    }
    const byTask = new Map(), byProject = new Map();
    let total = 0, count = 0;
    const daysActive = new Set();
    for (const e of all) {
      let hit = false;
      for (const p of pieces(e, from, to, unit)) {
        hit = true;
        const b = buckets[unit === 'hour' ? new Date(p.ts).getHours() : idx.get(keyOf(p.ts))];
        if (!b) continue;
        b.total += p.sec;
        b.proj.set(e.project || '', (b.proj.get(e.project || '') || 0) + p.sec);
        total += p.sec;
        daysActive.add(keyOf(p.ts));
        const tk = `${e.project || ''}\u0000${e.task || 'Без названия'}`;
        const t = byTask.get(tk) || { task: e.task || 'Без названия', project: e.project || '', sec: 0 };
        t.sec += p.sec; byTask.set(tk, t);
        byProject.set(e.project || '', (byProject.get(e.project || '') || 0) + p.sec);
      }
      if (hit) count++;
    }
    const projSorted = [...byProject.entries()].sort((a, b) => b[1] - a[1]);

    /* summary */
    const sum = el.createDiv('tt-summary');
    const card = (label, value) => { const c = sum.createDiv('tt-card'); c.createDiv({ cls: 'tt-card-v', text: value }); c.createDiv({ cls: 'tt-card-l', text: label }); };
    card('Всего', fmtDur(total));
    card('Записей', String(count));
    if (this.mode !== 'day') card('В активный день', daysActive.size ? fmtDur(total / daysActive.size) : '—');
    card('Главный проект', projSorted.length ? (projSorted[0][0] || 'Без проекта') : '—');

    /* bars */
    const sec1 = el.createDiv('tt-section');
    sec1.createEl('h4', { text: this.mode === 'day' ? 'По часам' : 'По дням' });
    this.drawBars(sec1, buckets, this.mode === 'day' ? 3 : this.mode === 'month' ? 2 : 1);
    const leg = sec1.createDiv('tt-legend');
    projSorted.forEach(([p, s]) => {
      const l = leg.createDiv('tt-leg');
      l.createSpan({ cls: 'tt-dot' }).style.background = colorOf(p);
      l.createSpan({ text: `${p || 'Без проекта'} · ${fmtDur(s)}` });
    });

    /* tasks comparison */
    const sec2 = el.createDiv('tt-section');
    sec2.createEl('h4', { text: 'Сравнение задач' });
    const tasks = [...byTask.values()].sort((a, b) => b.sec - a.sec).slice(0, 10);
    if (!tasks.length) sec2.createDiv({ cls: 'tt-empty', text: 'За этот период записей нет. Нажмите «Старт» или «+ Запись».' });
    tasks.forEach((t) => {
      const r = sec2.createDiv('tt-hrow');
      const lab = r.createDiv('tt-hlabel');
      lab.createSpan({ text: t.task });
      if (t.project) lab.createSpan({ text: t.project, cls: 'tt-hproj' });
      const bar = r.createDiv('tt-hbar');
      const fill = bar.createDiv('tt-hfill');
      fill.style.width = `${(t.sec / tasks[0].sec) * 100}%`;
      fill.style.background = colorOf(t.project);
      r.createDiv({ cls: 'tt-hval', text: `${fmtDur(t.sec)} · ${Math.round((t.sec / total) * 100)}%` });
    });

    /* heatmap */
    const sec3 = el.createDiv('tt-section');
    sec3.createEl('h4', { text: 'Активность за год' });
    this.drawHeatmap(sec3, all, ws);

    /* entries list */
    const sec4 = el.createDiv('tt-section');
    sec4.createEl('h4', { text: 'Записи' });
    const inRange = all.filter((e) => e.end > from && e.start < to).sort((a, b) => b.start - a.start);
    if (!inRange.length) sec4.createDiv({ cls: 'tt-empty', text: 'Пусто' });
    const groups = new Map();
    inRange.forEach((e) => { const k = keyOf(e.start); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e); });
    for (const [k, list] of groups) {
      const gt = list.reduce((a, e) => a + (e.end - e.start) / 1000, 0);
      const d = new Date(list[0].start);
      const g = sec4.createDiv('tt-group');
      const gh = g.createDiv('tt-ghead');
      gh.createSpan({ text: `${WD[d.getDay()]}, ${dText(list[0].start)}` });
      gh.createSpan({ text: fmtDur(gt), cls: 'tt-gtot' });
      list.forEach((e) => {
        const row = g.createDiv('tt-erow');
        row.createSpan({ cls: 'tt-dot' }).style.background = colorOf(e.project);
        const info = row.createDiv('tt-einfo');
        info.createDiv({ text: e.task || 'Без названия', cls: 'tt-etask' });
        const meta = info.createDiv('tt-emeta');
        meta.createSpan({ text: e.running ? `${hm(e.start)} – идёт` : `${hm(e.start)}–${hm(e.end)}`, cls: 'tt-etime-m' });
        if (e.project) meta.createSpan({ text: e.project });
        (e.tags || []).forEach((t) => meta.createSpan({ text: '#' + t, cls: 'tt-etag' }));
        row.createSpan({ cls: 'tt-etime', text: e.running ? `${hm(e.start)} – идёт` : `${hm(e.start)}–${hm(e.end)}` });
        row.createSpan({ cls: 'tt-edur', text: fmtDur((e.end - e.start) / 1000) });
        const acts = row.createDiv('tt-eacts');
        const play = acts.createEl('button', { attr: { 'aria-label': 'Продолжить' } });
        setIcon(play, 'play');
        play.onclick = () => plugin.startTimer(e);
        if (!e.running) {
          const ed = acts.createEl('button', { attr: { 'aria-label': 'Изменить' } });
          setIcon(ed, 'pencil');
          ed.onclick = () => new EditModal(this.app, plugin, e, false).open();
        }
      });
    }
    el.scrollTop = scroll;
  }

  drawBars(parent, buckets, every) {
    const W = Math.max(300, Math.min(720, parent.clientWidth || 720));
    const H = W < 500 ? 170 : 200;
    const L = 44, B = 24, T = 10, n = buckets.length;
    const max = Math.max(...buckets.map((b) => b.total), 1);
    const step = STEPS.find((s) => max / s <= 4) || STEPS[STEPS.length - 1];
    const top = Math.max(step, Math.ceil(max / step) * step);
    const ph = H - B - T;
    const svg = sv('svg', { viewBox: `0 0 ${W} ${H}`, class: 'tt-svg' }, parent);
    for (let v = 0; v <= top; v += step) {
      const y = T + ph - (ph * v) / top;
      sv('line', { x1: L, x2: W, y1: y, y2: y, class: 'tt-grid' }, svg);
      sv('text', { x: L - 6, y: y + 4, class: 'tt-axis', 'text-anchor': 'end' }, svg, axisFmt(v));
    }
    const bw = (W - L) / n;
    buckets.forEach((b, i) => {
      const x = L + i * bw + bw * 0.15, w = bw * 0.7;
      let acc = 0;
      [...b.proj.entries()].sort((a, c) => c[1] - a[1]).forEach(([p, s]) => {
        const h = (ph * s) / top;
        const y = T + ph - (ph * (acc + s)) / top;
        const r = sv('rect', { x, y, width: w, height: Math.max(h, 0.5), rx: 2, fill: colorOf(p) }, svg);
        const tip = `${b.full} · ${p || 'Без проекта'}: ${fmtDur(s)}`;
        sv('title', {}, r, tip);
        if (Platform.isMobile) r.addEventListener('click', () => new Notice(tip));
        acc += s;
      });
      if (i % every === 0) sv('text', { x: x + w / 2, y: H - 8, class: 'tt-axis', 'text-anchor': 'middle' }, svg, b.short);
    });
  }

  drawHeatmap(parent, all, ws) {
    const COLS = 53, P = 14, C = 11, LX = 28, TY = 16;
    const startGrid = addDays(weekStartOf(Date.now(), ws), -(COLS - 1) * 7);
    const endGrid = addDays(dayStart(Date.now()), 1);
    const totals = new Map();
    for (const e of all) for (const p of pieces(e, startGrid, endGrid, 'day')) totals.set(keyOf(p.ts), (totals.get(keyOf(p.ts)) || 0) + p.sec);
    const max = Math.max(...totals.values(), 1);
    const wrap = parent.createDiv('tt-heat-wrap');
    const svg = sv('svg', { viewBox: `0 0 ${LX + COLS * P} ${TY + 7 * P}`, class: 'tt-svg tt-heat' }, wrap);
    window.requestAnimationFrame(() => { wrap.scrollLeft = wrap.scrollWidth; });
    [1, 3, 5].forEach((r) => sv('text', { x: 0, y: TY + r * P + C - 1, class: 'tt-axis' }, svg, WD[(ws + r) % 7]));
    let lastMonth = -1;
    for (let c = 0; c < COLS; c++) {
      const colStart = addDays(startGrid, c * 7);
      const m = new Date(colStart).getMonth();
      if (m !== lastMonth) { sv('text', { x: LX + c * P, y: 10, class: 'tt-axis' }, svg, MONTHS_SHORT[m]); lastMonth = m; }
      for (let r = 0; r < 7; r++) {
        const day = addDays(colStart, r);
        if (day >= endGrid) continue;
        const s = totals.get(keyOf(day)) || 0;
        const lvl = s === 0 ? 0 : Math.min(4, Math.ceil((s / max) * 4));
        const rect = sv('rect', { x: LX + c * P, y: TY + r * P, width: C, height: C, rx: 2, class: `tt-l${lvl}` }, svg);
        sv('title', {}, rect, `${dText(day)} ${new Date(day).getFullYear()}: ${s ? fmtDur(s) : 'нет записей'}`);
        rect.addEventListener('click', () => { this.mode = 'day'; this.anchor = day; this.render(); });
      }
    }
  }
}

/* ---------- settings ---------- */
class TTSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    const files = this.app.vault.getMarkdownFiles().filter((f) => {
      const c = this.app.metadataCache.getFileCache(f);
      return c && c.frontmatter && c.frontmatter['kanban-plugin'];
    });
    new Setting(containerEl)
      .setName('Канбан-доска')
      .setDesc('Карточки доски попадают в подсказки задач, а названия колонок — в подсказки проектов.')
      .addDropdown((dd) => {
        dd.addOption('', '— не выбрана —');
        files.forEach((f) => dd.addOption(f.path, f.path));
        const cur = this.plugin.settings.boardPath;
        if (cur && !files.some((f) => f.path === cur)) dd.addOption(cur, cur);
        dd.setValue(cur);
        dd.onChange(async (v) => { this.plugin.settings.boardPath = v; await this.plugin.saveAll(); });
      });
    new Setting(containerEl)
      .setName('Неделя начинается с')
      .addDropdown((dd) => {
        dd.addOption('1', 'Понедельника').addOption('0', 'Воскресенья');
        dd.setValue(String(this.plugin.settings.weekStart));
        dd.onChange(async (v) => { this.plugin.settings.weekStart = Number(v); await this.plugin.saveAll(); this.plugin.eachView((x) => x.render()); });
      });
  }
}
