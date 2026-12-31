(() => {
  const $ = (sel) => document.querySelector(sel);
  const state = { status: null, cards: [], choices: [], mood: null, settingsFields: null, arch: { cands: null, picked: {} } };

  function toast(text, bad) {
    const node = $('#toast');
    node.textContent = text;
    node.className = bad ? 'bad' : '';
    node.style.display = 'block';
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { node.style.display = 'none'; }, 3500);
  }

  function currentToken() {
    try {
      const params = new URLSearchParams(location.search || '');
      const fromUrl = params.get('token') || params.get('gz_token');
      if (fromUrl) {
        try {
          localStorage.setItem('guizhou-token', fromUrl);
        } catch (e) {
          /* ignore */
        }
        return fromUrl;
      }
      return localStorage.getItem('guizhou-token') || '';
    } catch (e) {
      return '';
    }
  }

  async function api(path, opts) {
    const options = opts || {};
    const token = currentToken();
    const headers = Object.assign({ 'x-guizhou-request': '1' }, token ? { 'x-guizhou-token': token } : {}, options.headers || {});
    const hasBody = options.body !== undefined;
    if (hasBody) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetch(path, {
        method: options.method || (hasBody ? 'POST' : 'GET'),
        headers,
        body: hasBody ? JSON.stringify(options.body) : undefined,
      });
    } catch (e) {
      throw new Error('请求失败（网络或接口不可用）：' + ((e && e.message) || e));
    }
    const payload = await res.json().catch(() => ({ ok: false, error: '响应不是 JSON' }));
    if (!res.ok || !payload || payload.ok !== true) throw new Error((payload && payload.error) || ('HTTP ' + res.status));
    return payload.data;
  }

  /** 情绪事件被服务端拒收（HTTP 200 但 applied:false）时的提示语；两边（client.js / 本页）保持一致。 */
  const MOOD_EVENT_HINTS = {
    'missing-event': '没填发生了什么（或来由），没有记下',
    'missing-emotion': '没选情绪，也没有可推断的场景，没有记下',
    'bad-emotion': '这个情绪不在词表里，没有记下',
    'bad-action': '动作不认识，没有记下',
    'disabled': '情绪总开关关着，没有记下',
    'dedupe': '这件事已经记过，没有重复叠加',
    'missing-energy': '没选精力档，没有记下',
  };
  function moodEventHint(res) {
    if (!res || res.applied !== false) return '已记下';
    const reason = String(res.reason || '');
    return MOOD_EVENT_HINTS[reason] || ('没有记下（' + (reason || '未知原因') + '）');
  }

  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else if (value !== undefined && value !== null) node.setAttribute(key, value);
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.appendChild(typeof kid === 'object' ? kid : document.createTextNode(String(kid)));
    }
    return node;
  }

  const ownerDefault = () => (state.status && state.status.config && state.status.config.ownerId) || 'local';
  const val = (sel) => $(sel).value;

  /* ---------- 状态 ---------- */
  async function loadStatus() {
    const data = await api('/api/status');
    state.status = data;
    $('#meta').textContent = `数据目录：${data.paths.dataDir} ｜ owner：${data.config.ownerId} ｜ 记忆 ${data.memory ? data.memory.active : 0} 条生效 ｜ 会话 ${data.session ? data.session.sessions : 0} ／消息 ${data.session ? data.session.messages : 0} ｜ 索引 ${data.retrieval ? data.retrieval.chunks : 0} 块`;
    $('#status-body').replaceChildren(
      el('div', { class: 'row' },
        el('span', { class: 'chip' }, '记忆 ' + (data.memory ? `${data.memory.active} 生效 / ${data.memory.superseded} 取代 / ${data.memory.archived} 归档` : '—')),
        el('span', { class: 'chip' }, '会话 ' + (data.session ? data.session.sessions : '—')),
        el('span', { class: 'chip' }, '人格核心 ' + (data.persona ? data.persona.cards.length : '—')),
        el('span', { class: 'chip' }, '轨迹 ' + (data.traces ? data.traces.total + '/' + data.traces.consumed : '—'))),
      el('div', { class: 'muted' }, 'owners：' + data.owners.map((o) => `${o.id}（${o.kind}）`).join('、')),
    );
    renderModules(data.modules);
    if (!val('#mem-owner')) $('#mem-owner').value = ownerDefault();
    if (!val('#rec-owner')) $('#rec-owner').value = ownerDefault();
    if (!val('#mood-owner')) $('#mood-owner').value = ownerDefault();
  }

  /* ---------- 功能开关（人话；开关走 /api/modules/toggle） ---------- */
  async function loadFeatures() {
    const data = await api('/api/features');
    const features = data.features || [];
    $('#features-body').replaceChildren(...features.map((f) => {
      const head = el('div', { style: 'flex:1;min-width:220px' },
        el('b', {}, f.name), el('span', { class: 'muted' }, '　' + f.desc),
        ...(f.hints || []).map((h) => el('div', { class: 'muted' }, h)));
      const state = el('span', { class: 'chip' + (f.enabled ? ' on' : '') }, f.enabled ? '开' : '关');
      const action = el('button', {
        class: f.enabled ? 'flat' : 'go',
        disabled: f.required ? 'disabled' : null,
        onclick: async () => {
          try {
            const enabled = !f.enabled;
            await api('/api/modules/toggle', { body: { id: f.id, enabled } });
            toast(`${f.name}已${enabled ? '打开' : '关掉'}`);
            await loadFeatures();
            try { await loadStatus(); } catch (e) { /* ignore */ }
          } catch (e) { toast(e.message, true); }
        },
      }, f.enabled ? '关掉' : '打开');
      return el('div', { class: 'row', style: 'align-items:flex-start' }, state, head, action);
    }));
  }

  function renderModules(modules) {
    $('#status-modules').replaceChildren(el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, '模块'), el('th', {}, '状态'), el('th', {}, '版本'), el('th', {}, '说明'))),
      el('tbody', {}, modules.map((m) => el('tr', {}, el('td', {}, m.id), el('td', {}, el('span', { class: 'chip' + (m.state === 'started' ? ' on' : '') }, m.state)), el('td', {}, m.version), el('td', { class: 'muted' }, m.description))))));
    $('#modules-body').replaceChildren(el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, '模块'), el('th', {}, '状态'), el('th', {}, '依赖'), el('th', {}, '操作'))),
      el('tbody', {}, modules.map((m) => el('tr', {},
        el('td', {}, m.id), el('td', {}, m.state), el('td', { class: 'muted' }, (m.dependsOn || []).join(', ') || '—'),
        el('td', {}, m.required ? el('span', { class: 'muted' }, '必需') : el('button', { class: 'flat', onclick: async () => {
          try {
            const enabled = !(m.enabled && m.state === 'started');
            await api('/api/modules/toggle', { body: { id: m.id, enabled } });
            toast(`模块 ${m.id} 已${enabled ? '启用' : '停用'}`);
            await loadStatus();
          } catch (e) { toast(e.message, true); }
        } }, m.state === 'started' ? '停用（保留数据）' : '启用')))))));
  }

  /* ---------- 人格核心 ---------- */
  async function loadCards(keep) {
    const data = await api('/api/personas');
    state.cards = data.cards;
    state.choices = data.choices;
    const prev = keep || val('#card-list');
    const list = $('#card-list');
    list.replaceChildren(...data.cards.map((c) => el('option', { value: c.id }, `${c.name}（${c.id}）v${c.version}`)));
    if (prev && data.cards.some((c) => c.id === prev)) list.value = prev;
    $('#sel-card').replaceChildren(el('option', { value: '' }, '（恢复默认）'), el('option', { value: 'none' }, '不用卡（none）'), ...data.cards.map((c) => el('option', { value: c.id }, c.name)));
    $('#choices').textContent = '已有选择：' + (data.choices.length ? data.choices.map((c) => `${c.scope} → ${c.personaId}`).join(' ｜ ') : '（无）');
    if (val('#card-list')) await loadCard();
  }

  async function loadCard() {
    const id = val('#card-list');
    if (!id) return;
    const data = await api('/api/persona?id=' + encodeURIComponent(id));
    if (!data.card) return;
    $('#card-id').value = data.card.id;
    $('#card-name').value = data.card.name;
    $('#card-body').value = data.card.body;
    $('#card-info').textContent = `v${data.card.version} · ${new Date(data.card.updatedAt).toLocaleString()}`;
    $('#card-history').textContent = '历史：' + (data.history.length ? data.history.map((h) => `v${h.version}(${h.note || ''})`).join('、') : '无');
  }

  async function loadWorkspaces() {
    try {
      const data = await api('/api/workspaces');
      $('#ws-select').replaceChildren(el('option', { value: '' }, '（选择工作区）'), ...data.workspaces.map((w) => el('option', { value: w.path }, (w.title || w.path) + ' · ' + w.path)));
    } catch (e) { /* ignore */ }
  }

  /* ---------- 记忆 ---------- */
  async function loadMemory() {
    const owner = val('#mem-owner') || ownerDefault();
    const params = new URLSearchParams({ ownerId: owner, q: val('#mem-q'), topic: val('#mem-topic'), all: val('#mem-all'), limit: '200' });
    const data = await api('/api/memory?' + params.toString());
    $('#mem-topics').textContent = (data.topics || []).length ? '主题：' + data.topics.map((t) => `${t.topic}(${t.active})`).join('、') : '还没有记忆主题';
    $('#now-text').value = (data.now && data.now.text) || '';
    const rows = (data.items || []).map((m) => el('tr', {},
      el('td', {}, m.id), el('td', {}, m.topic + (m.key ? ' / ' + m.key : '')), el('td', {}, m.text),
      el('td', {}, m.supersededBy || m.archived ? el('span', { class: 'muted' }, m.archived ? '已归档' : '已取代') : el('span', {},
        el('button', { class: 'flat', onclick: () => { $('#mem-sup-id').value = m.id; $('#mem-sup-text').value = m.text; } }, '取代'),
        el('button', { class: 'flat', onclick: async () => {
          try { await api('/api/memory/delete', { body: { id: m.id, reason: 'settings-panel' } }); toast('已删除 ' + m.id); await loadMemory(); await loadStatus(); } catch (e) { toast(e.message, true); }
        } }, '删除')))));
    $('#mem-list').replaceChildren(rows.length ? el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, 'id'), el('th', {}, 'topic/key'), el('th', {}, '正文'), el('th', {}, '操作'))), el('tbody', {}, rows)) : el('span', { class: 'muted' }, '没有条目'));
    try {
      const usage = await api('/api/usage?ownerId=' + encodeURIComponent(owner));
      $('#usage-out').textContent = usage.topics.length ? usage.topics.slice(0, 20).map((t) => `${t.topic} · 热 ${t.hotness} · 读 ${t.reads} / 搜 ${t.searches} / 注 ${t.injects}`).join('\n') : '还没有热度记录';
    } catch (e) { $('#usage-out').textContent = e.message; }
    try {
      const sessions = await api('/api/memory/sessions?ownerId=' + encodeURIComponent(owner));
      $('#mem-sessions-out').replaceChildren(...sessions.sessions.slice(0, 30).map((s) => el('div', { class: 'row' },
        el('span', { style: 'flex:1;min-width:200px;font-size:12px' }, (s.title || s.id) + ' · ' + s.id),
        el('button', { class: 'flat', onclick: async () => {
          try { await api('/api/memory/session-switch', { body: { sessionId: s.id, enabled: !s.memoryOn } }); await loadMemory(); } catch (e) { toast(e.message, true); }
        } }, s.memoryOn ? '开（点此关）' : '关（点此开）'))));
      if (!sessions.sessions.length) $('#mem-sessions-out').textContent = '还没有会话记录';
    } catch (e) { $('#mem-sessions-out').textContent = e.message; }
    const core = await api('/api/core?ownerId=' + encodeURIComponent(owner));
    $('#core-text').value = core.text || '';
  }

  /* ---------- 情绪 ---------- */
  async function loadMood() {
    const owner = val('#mood-owner') || ownerDefault();
    const data = await api('/api/mood?ownerId=' + encodeURIComponent(owner) + '&limit=30&history=120');
    state.mood = data;
    const st = data.state || {};
    const values = st.values || {};
    const threshold = Number(data.threshold) || 3;
    $('#mood-enabled').value = data.enabled ? 'true' : 'false';
    $('#mood-info').textContent = `${data.enabled ? '开' : '关'} · 阈值 ${threshold}`;
    const autoCfg = (state.status && state.status.config && state.status.config.mood && state.status.config.mood.auto) || {};
    if ($('#mood-auto-enabled')) $('#mood-auto-enabled').value = autoCfg.enabled !== false ? 'true' : 'false';
    if ($('#mood-auto-usellm')) $('#mood-auto-usellm').value = autoCfg.useLlm !== false ? 'true' : 'false';
    if ($('#mood-auto-max')) $('#mood-auto-max').value = String(autoCfg.maxPerDay == null ? 20 : autoCfg.maxPerDay);
    $('#mood-summary').replaceChildren(
      ...[['主情绪', st.primary || '—'], ['副情绪', st.secondary || '—'], ['精力', st.energy || '—']].map(([label, text]) => el('div', { class: 'mood-lead' }, label, el('b', {}, text))),
    );
    $('#mood-body').replaceChildren(el('div', { class: 'mood-groups' },
      ...(data.groups || []).map((g) => el('div', { class: 'mood-group' },
        el('div', { class: 'mood-group-name' }, g),
        el('div', { class: 'mood-rows' }, ...(data.catalog || []).filter((e) => e.group === g).map((e) => {
          const v = Math.max(0, Math.min(10, Number(values[e.id]) || 0));
          const strong = v >= threshold;
          return el('div', { class: 'mood-row' },
            el('span', { class: 'mood-name' + (strong ? ' on' : '') }, e.id),
            el('span', { class: 'mood-track' }, el('span', { class: 'mood-fill' + (strong ? ' on' : ''), style: 'width:' + (v * 10).toFixed(1) + '%' })),
            el('span', { class: 'mood-val' + (strong ? ' on' : '') }, v.toFixed(1)));
        }))))));
    const behavior = data.behavior || {};
    $('#mood-behavior').textContent = '发送层行为：字数 ' + (behavior.reply ? behavior.reply.maxChars : '—') + ' · 气泡 ' + (behavior.reply ? behavior.reply.maxBubbles : '—') + ' · 打字 ' + (behavior.reply ? behavior.reply.msPerChar : '—') + 'ms/字 · 主动开口 ' + (behavior.proactive ? '是' : '否') + ' · 颜文字档 ' + behavior.emoji;
    if (!$('#mood-set-emo').options.length) {
      const opts = (data.catalog || []).map((e) => el('option', { value: e.id }, e.group + ' · ' + e.id));
      $('#mood-set-emo').replaceChildren(...opts);
      $('#mood-ev-emo').replaceChildren(...(data.catalog || []).map((e) => el('option', { value: e.id }, e.id)));
      $('#mood-ev-cue').replaceChildren(el('option', { value: '' }, '（无场景）'), ...(data.cues || []).map((c) => el('option', { value: c }, c)));
    }
    $('#mood-events').replaceChildren(...(data.events || []).slice(0, 20).map((ev) => el('div', {},
      new Date(ev.createdAt).toLocaleString() + ' · ' + ev.action + (ev.emotion ? ' · ' + ev.emotion : '') + ' · ' + (ev.event || ev.reason || '') +
        ((ev.changes || []).length ? ' · ' + ev.changes.map((c) => c.emotion + (c.delta > 0 ? '+' : '') + c.delta).join(' ') : ''))));
    if (!(data.events || []).length) $('#mood-events').textContent = '还没有记录';
    const history = data.history || [];
    $('#mood-history').replaceChildren(...(data.catalog || []).map((e) => {
      const pts = history.map((x) => Number((x.values || {})[e.id]) || 0);
      if (!pts.length) return el('span', { class: 'muted' }, e.id + ' — ');
      const W = 180, H = 26;
      const coords = pts.map((v, i) => `${(2 + (i / Math.max(1, pts.length - 1)) * (W - 4)).toFixed(1)},${(H - 2 - (Math.max(0, Math.min(10, v)) / 10) * (H - 4)).toFixed(1)}`).join(' ');
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', W); svg.setAttribute('height', H); svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      line.setAttribute('points', coords); line.setAttribute('fill', 'none'); line.setAttribute('stroke', 'currentColor'); line.setAttribute('stroke-width', '1.5');
      svg.appendChild(line);
      return el('div', { class: 'row' }, el('span', { class: 'muted', style: 'min-width:36px' }, e.id), svg, el('span', { class: 'muted' }, Number(values[e.id] || 0).toFixed(1)));
    }));
  }

  async function sendMood(body) {
    try {
      const res = await api('/api/mood/event', { body: Object.assign({ ownerId: val('#mood-owner') || ownerDefault() }, body) });
      await loadMood();
      toast(moodEventHint(res), res && res.applied === false);
    } catch (e) { toast(e.message, true); }
  }

  /* ---------- 参数（字段清单来自 /api/settings-schema ← src/config-manifest.js） ---------- */
  function readPath(obj, dotted) {
    return dotted.split('.').reduce((acc, key) => (acc && typeof acc === 'object' ? acc[key] : undefined), obj);
  }

  function fieldNode(field, cfg) {
    const { key, label, type, hint, choices } = field;
    const value = readPath(cfg, key);
    let node;
    if (type === 'bool') {
      node = el('select', { 'data-gz-key': key, 'data-gz-type': type }, el('option', { value: 'true' }, '开'), el('option', { value: 'false' }, '关'));
      node.value = value ? 'true' : 'false';
    } else if (Array.isArray(choices) && choices.length) {
      node = el('select', { 'data-gz-key': key, 'data-gz-type': type }, ...choices.map((c) => el('option', { value: c.value }, c.label)));
      node.value = value == null ? '' : String(value);
    } else {
      node = el('input', { 'data-gz-key': key, 'data-gz-type': type, type: type === 'num' ? 'number' : 'text', step: type === 'num' ? 'any' : null, value: value == null ? '' : String(value) });
    }
    node.setAttribute('data-gz-was', type === 'bool' ? (value ? 'true' : 'false') : String(value == null ? '' : value));
    return el('label', { class: 'field' }, el('span', {}, label), node, hint ? el('span', { class: 'muted' }, hint) : null);
  }

  function renderSettings() {
    if (!state.status) return;
    const cfg = state.status.config;
    const fields = state.settingsFields || [];
    const embFields = fields.filter((f) => f.key.startsWith('embeddings.'));
    const otherFields = fields.filter((f) => !f.key.startsWith('embeddings.'));
    $('#settings-body').replaceChildren(el('div', { class: 'row' }, ...otherFields.map((f) => fieldNode(f, cfg))));
    const embBody = $('#emb-body');
    if (embBody) embBody.replaceChildren(el('div', { class: 'row' }, ...embFields.map((f) => fieldNode(f, cfg))));
  }

  /* ---------- 桌宠形象包（诊断 / 刷新 / 复制示例 / 打开目录） ---------- */
  const BAD_STYLE = 'color:var(--alert)';
  function setPackMsg(text, bad) {
    const msg = $('#pet-packs-msg');
    if (!msg) return;
    msg.className = 'muted';
    msg.style.color = bad ? 'var(--alert)' : '';
    msg.textContent = text;
  }
  function renderPetPacks(data) {
    const dirs = (data && data.dirs) || {};
    const counts = (data && data.counts) || {};
    if ($('#pet-dir')) $('#pet-dir').textContent = '用户形象包目录：' + (dirs.user || '（未配置）');
    if ($('#pet-counts')) $('#pet-counts').textContent = `内置 ${counts.builtin || 0} 个 / 用户 ${counts.user || 0} 个 / 无效 ${counts.invalid || 0} 个`;
    const packs = (data && Array.isArray(data.packs)) ? data.packs : [];
    const errors = (data && Array.isArray(data.errors)) ? data.errors : [];
    const warns = (data && Array.isArray(data.warnings)) ? data.warnings : [];
    const nodes = [];
    for (const p of packs) {
      nodes.push(el('div', {},
        el('b', {}, (p.name || p.id) + '（' + p.id + '）'), ' ',
        el('span', { class: 'muted' }, '[' + (p.source === 'builtin' ? '内置' : '用户') + ' · 能用' + (p.overrides ? ' · 覆盖了同名内置包' : '') + ']')));
      for (const w of warns) {
        if (w && w.source === p.source && w.id === p.id) for (const t of (w.warnings || [])) nodes.push(el('div', { class: 'muted' }, '· ' + t));
      }
    }
    for (const e of errors) {
      nodes.push(el('div', {}, el('b', {}, e.id), ' ', el('span', { style: BAD_STYLE }, '[' + (e.source === 'builtin' ? '内置' : '用户') + ' · 不行]')));
      for (const t of (e.errors || [])) nodes.push(el('div', { style: BAD_STYLE }, '· ' + t));
    }
    if (!nodes.length) nodes.push(el('div', { class: 'muted' }, '还没有发现形象包'));
    if ($('#pet-packs-list')) $('#pet-packs-list').replaceChildren(...nodes);
  }
  async function loadPetPacks() {
    try {
      const data = await api('/api/pet/packs');
      renderPetPacks(data);
      setPackMsg('', false);
    } catch (e) {
      setPackMsg('读形象包失败：' + e.message, true);
    }
  }

  /* ---------- 召回 ---------- */
  async function loadTraces() {
    const owner = val('#rec-owner') || ownerDefault();
    const data = await api('/api/traces?ownerId=' + encodeURIComponent(owner) + '&limit=20');
    $('#traces-out').replaceChildren(...data.traces.map((t) => el('div', {}, `#${t.id} · ${t.status} · ${t.query} · ${t.items.length} 段`)));
    if (!data.traces.length) $('#traces-out').textContent = '还没有轨迹';
  }

  /* ---------- 写作 ---------- */
  async function loadWriting() {
    const data = await api('/api/writing');
    $('#writing-root').textContent = data.root || '';
    if (!data.projects.length) {
      $('#writing-body').replaceChildren(el('span', {}, '还没有写作项目。在主会话里用 whale_write_critique 开始第一轮写作体检。'));
      return;
    }
    const filesOf = (p) => [
      p.files.critiques ? 'critiques/' : null,
      p.files.ledger ? 'critiques/ledger.json' : null,
      p.files.progress ? 'critiques/progress.md' : null,
      p.files.styleJson ? 'style.json' : null,
      p.files.outline ? 'outline.md' : null,
      p.files.bible ? 'bible.md' : null,
      p.files.checkLog ? 'check.log' : null,
    ].filter(Boolean).join(' / ') || '—';
    $('#writing-body').replaceChildren(el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, '项目'), el('th', {}, '体检（教练循环）'), el('th', {}, '文风档案（可选）'), el('th', {}, '文件'))),
      el('tbody', {}, data.projects.map((p) => el('tr', {},
        el('td', {}, p.name),
        el('td', {}, p.critique ? `${p.critique.rounds} 轮 · 最近第 ${p.critique.latestRound} 轮 ${p.critique.latestTotal} 个问题` : '还没体检'),
        el('td', {}, p.style ? `句长均值 ${p.style.sentenceMean ?? '—'} 字 · 对白 ${Math.round((p.style.dialogueRatio || 0) * 100)}% · ${p.style.person || '—'}` : '未学（可选）'),
        el('td', {}, filesOf(p)),
      )))));
  }

  /* ---------- 绑定 ---------- */
  $('#tabs').addEventListener('click', (event) => {
    const tab = event.target.getAttribute('data-tab');
    if (!tab) return;
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b === event.target));
    document.querySelectorAll('main section').forEach((s) => s.classList.toggle('active', s.id === 'tab-' + tab));
    const run = {
      status: loadStatus, features: () => loadFeatures(), persona: () => loadCards().then(loadWorkspaces), memory: loadMemory, mood: loadMood, pet: loadPetPacks,
      modules: () => loadStatus().then(renderModulesDone), settings: () => loadStatus().then(renderSettings),
      recall: () => loadStatus().then(loadTraces),
      writing: () => loadWriting(),
    }[tab];
    if (run) run().catch((e) => toast(e.message, true));
  });
  function renderModulesDone() { renderModules(state.status.modules); }

  $('#btn-backup').onclick = async () => { try { const r = await api('/api/backup', { body: {} }); toast('已备份：' + String(r.file).split(/[\\/]/).pop()); } catch (e) { toast(e.message, true); } };
  $('#btn-upd-check').onclick = async () => { try { const r = await api('/api/self-update/check', { body: {} }); $('#upd-out').style.display = 'block'; $('#upd-out').textContent = JSON.stringify(r, null, 2); } catch (e) { toast(e.message, true); } };
  $('#btn-upd-run').onclick = async () => {
    try {
      let r = await api('/api/self-update/run', { body: {} });
      // git / command 会真的改插件目录：第一次只拿到 needsConfirm 提示，用户确认后才带 confirm 再调一次
      if (r && r.needsConfirm && window.confirm(`${r.message}\n\n${r.risk || ''}\n\n确定要执行吗？`)) {
        r = await api('/api/self-update/run', { body: { confirm: true } });
      }
      $('#upd-out').style.display = 'block';
      $('#upd-out').textContent = JSON.stringify(r, null, 2);
    } catch (e) {
      toast(e.message, true);
    }
  };

  $('#card-list').onchange = () => loadCard().catch((e) => toast(e.message, true));
  $('#card-reload').onclick = () => loadCards().catch((e) => toast(e.message, true));
  $('#card-new').onclick = () => { $('#card-id').value = ''; $('#card-name').value = ''; $('#card-body').value = '# 新人格核心\n\n## 我是谁\n\n'; $('#card-note').value = ''; $('#card-info').textContent = '新卡（保存后创建 v1）'; };
  $('#card-save').onclick = async () => {
    try {
      const id = val('#card-id').trim();
      if (!id) throw new Error('新建人格核心需要先填 id（不能为空，否则会覆盖 default 卡）');
      const r = await api('/api/personas', { body: { id, name: val('#card-name'), body: val('#card-body'), note: val('#card-note') || 'edited in settings page' } });
      toast(`已保存 ${r.id} v${r.version}`);
      await loadCards();
    } catch (e) {
      toast(e.message, true);
    }
  };
  $('#card-default').onclick = async () => { try { await api('/api/persona/select', { body: { scope: 'default', personaId: val('#card-list') } }); toast('默认卡已设'); await loadCards(); } catch (e) { toast(e.message, true); } };
  $('#ws-select').onchange = () => { if (val('#ws-select')) $('#sel-target').value = val('#ws-select'); };
  $('#sel-save').onclick = async () => {
    try {
      const kind = val('#sel-scope');
      const scope = kind === 'default' ? 'default' : kind + ':' + val('#sel-target').trim();
      await api('/api/persona/select', { body: { scope, personaId: val('#sel-card') } });
      toast('已设置 ' + scope); await loadCards();
    } catch (e) { toast(e.message, true); }
  };
  $('#sel-clear').onclick = async () => {
    try {
      const kind = val('#sel-scope');
      const scope = kind === 'default' ? 'default' : kind + ':' + val('#sel-target').trim();
      await api('/api/persona/select', { body: { scope, personaId: '' } });
      toast('已清除 ' + scope); await loadCards();
    } catch (e) { toast(e.message, true); }
  };

  $('#mem-search').onclick = () => loadMemory().catch((e) => toast(e.message, true));
  $('#mem-expand').onclick = async () => { try { const r = await api('/api/memory/expand', { body: { ownerId: val('#mem-owner') || ownerDefault(), topic: val('#mem-topic') || null } }); toast(r.message || JSON.stringify(r)); await loadMemory(); } catch (e) { toast(e.message, true); } };
  $('#mem-embed').onclick = async () => { try { const r = await api('/api/memory/embed', { body: { ownerId: val('#mem-owner') || ownerDefault(), limit: 50 } }); toast(r.message || '已处理'); } catch (e) { toast(e.message, true); } };
  $('#mem-add').onclick = async () => { try { const r = await api('/api/memory', { body: { ownerId: val('#mem-owner') || ownerDefault(), topic: val('#mem-new-topic') || 'general', key: val('#mem-new-key') || null, text: val('#mem-new-text') } }); toast(r.action === 'unchanged' ? '内容重复，未写入' : '已写入 ' + r.id); $('#mem-new-text').value = ''; await loadMemory(); } catch (e) { toast(e.message, true); } };
  $('#mem-sup').onclick = async () => { try { await api('/api/memory/supersede', { body: { id: val('#mem-sup-id').trim(), text: val('#mem-sup-text') } }); toast('已取代'); await loadMemory(); } catch (e) { toast(e.message, true); } };
  $('#now-save').onclick = async () => { try { const r = await api('/api/now', { body: { ownerId: val('#mem-owner') || ownerDefault(), text: val('#now-text') } }); $('#now-info').textContent = `${r.chars} 字`; toast('now.md 已保存'); } catch (e) { toast(e.message, true); } };
  $('#core-save').onclick = async () => { try { const r = await api('/api/core', { body: { ownerId: val('#mem-owner') || ownerDefault(), text: val('#core-text') } }); toast(`core.md 已重写（${r.chars} 字）`); } catch (e) { toast(e.message, true); } };
  $('#core-reload').onclick = () => loadMemory().catch((e) => toast(e.message, true));
  $('#core-add').onclick = async () => { try { const r = await api('/api/core', { body: { ownerId: val('#mem-owner') || ownerDefault(), append: true, section: val('#core-section'), text: val('#core-append') } }); toast(`已追加（现在 ${r.chars} 字）`); $('#core-append').value = ''; await loadMemory(); } catch (e) { toast(e.message, true); } };
  $('#arch-scan').onclick = async () => {
    try {
      const r = await api('/api/archive/scan', { body: { dir: val('#arch-dir').trim() } });
      state.arch = { cands: r, picked: {} };
      $('#arch-list').replaceChildren(...r.candidates.slice(0, 100).map((c) => el('label', { style: 'display:flex;gap:6px;font-size:12px' },
        el('input', { type: 'checkbox', onchange: (e) => { state.arch.picked[c.cid] = e.target.checked; } }),
        el('span', {}, `${c.file} · ${c.title || ''} · ${c.text.slice(0, 100)}`))));
      toast(`扫描到 ${r.files} 个文件 / ${r.candidates.length} 个候选`);
    } catch (e) { toast(e.message, true); }
  };
  $('#arch-apply').onclick = async () => {
    try {
      const selected = Object.keys(state.arch.picked).filter((k) => state.arch.picked[k]);
      const r = await api('/api/archive/apply', { body: { ownerId: val('#mem-owner') || ownerDefault(), dir: val('#arch-dir').trim(), selected, topic: val('#arch-topic') || 'archive', mode: val('#arch-mode') } });
      $('#arch-out').style.display = 'block';
      $('#arch-out').textContent = JSON.stringify(r.results.slice(0, 30), null, 1);
      toast(`已写入 ${r.applied} 条`); await loadMemory();
    } catch (e) { toast(e.message, true); }
  };

  $('#mood-refresh').onclick = () => loadMood().catch((e) => toast(e.message, true));
  $('#mood-switch').onclick = async () => { try { await api('/api/mood/switch', { body: { ownerId: val('#mood-owner') || ownerDefault(), enabled: val('#mood-enabled') === 'true' } }); await loadMood(); } catch (e) { toast(e.message, true); } };
  $('#mood-auto-save').onclick = async () => {
    try {
      const max = Number(val('#mood-auto-max'));
      if (!Number.isFinite(max)) throw new Error('每天最多（条）不是数字');
      await api('/api/settings', { body: { patch: {
        'mood.auto.enabled': val('#mood-auto-enabled') === 'true',
        'mood.auto.useLlm': val('#mood-auto-usellm') === 'true',
        'mood.auto.maxPerDay': Math.max(0, Math.min(200, Math.round(max))),
      } } });
      await loadStatus(); await loadMood();
      toast('自动情绪设置已保存');
    } catch (e) { toast(e.message, true); }
  };
  $('#mood-set-btn').onclick = async () => { try { await api('/api/mood/set', { body: { ownerId: val('#mood-owner') || ownerDefault(), emotion: val('#mood-set-emo'), value: Number(val('#mood-set-val')) } }); await loadMood(); } catch (e) { toast(e.message, true); } };
  $('#mood-energy-btn').onclick = async () => { try { await api('/api/mood/set', { body: { ownerId: val('#mood-owner') || ownerDefault(), energy: val('#mood-set-energy') } }); await loadMood(); } catch (e) { toast(e.message, true); } };
  $('#mood-sleep-btn').onclick = () => sendMood({ action: 'sleep', event: '睡了一觉', reason: '面板手记' });
  $('#mood-ev-btn').onclick = () => sendMood({ action: 'event', emotion: val('#mood-ev-emo'), intensity: val('#mood-ev-int'), cue: val('#mood-ev-cue') || null, event: val('#mood-ev-text'), reason: val('#mood-ev-reason') });
  $('#mood-coax-btn').onclick = () => sendMood({ action: 'coax', cue: '被哄', event: val('#mood-ev-text'), reason: val('#mood-ev-reason') });

  $('#settings-save').onclick = async () => {
    try {
      const patch = {};
      document.querySelectorAll('[data-gz-key]').forEach((node) => {
        const key = node.getAttribute('data-gz-key');
        const type = node.getAttribute('data-gz-type');
        if (type === 'bool' || type === 'str') {
          if (node.value !== node.getAttribute('data-gz-was')) patch[key] = type === 'bool' ? node.value === 'true' : node.value;
        } else {
          const num = Number(node.value);
          if (!Number.isFinite(num)) throw new Error(key + ' 不是数字');
          if (String(num) !== node.getAttribute('data-gz-was')) patch[key] = num;
        }
      });
      const r = await api('/api/settings', { body: { patch } });
      toast(`已保存 ${r.applied.length} 项`); await loadStatus(); renderSettings();
    } catch (e) { toast(e.message, true); }
  };

  if ($('#emb-test')) $('#emb-test').onclick = async () => {
    const out = $('#emb-test-out');
    out.textContent = '检测中…';
    try {
      const r = await api('/api/embeddings/test', { body: {} });
      out.textContent = `来源 ${r.provider}${r.model ? ' / ' + r.model : ''} · ${r.dim} 维 · ${r.ms} ms`;
      toast(`向量检测通过：${r.provider} · ${r.dim} 维`);
    } catch (e) {
      out.textContent = '检测失败：' + e.message;
      toast(e.message, true);
    }
  };

  $('#rec-go').onclick = async () => {
    try {
      const params = new URLSearchParams({ ownerId: val('#rec-owner') || ownerDefault(), q: val('#rec-q'), limit: val('#rec-limit') || '5' });
      const data = await api('/api/recall?' + params.toString());
      const rows = (data.results || []).map((r, i) => el('tr', {}, el('td', {}, i + 1), el('td', {}, r.date), el('td', {}, r.sessionId), el('td', {}, r.speaker), el('td', {}, r.snippet), el('td', {}, r.score)));
      $('#rec-out').replaceChildren(rows.length ? el('table', {}, el('tbody', {}, rows)) : el('span', { class: 'muted' }, '没有结果'));
    } catch (e) { toast(e.message, true); }
  };
  $('#traces-refresh').onclick = () => loadTraces().catch((e) => toast(e.message, true));
  $('#writing-refresh').onclick = () => loadWriting().catch((e) => toast(e.message, true));

  if ($('#pet-packs-refresh')) $('#pet-packs-refresh').onclick = async () => {
    try {
      const data = await api('/api/pet/packs/refresh', { body: {} });
      renderPetPacks(data);
      setPackMsg('已重新扫描形象包', false);
    } catch (e) {
      setPackMsg('刷新形象包失败：' + e.message, true);
    }
  };
  if ($('#pet-packs-template')) $('#pet-packs-template').onclick = async () => {
    try {
      const r = await api('/api/pet/packs/template', { body: {} });
      setPackMsg('已复制示例包：' + r.id + '，目录：' + r.dir + '。去改 pet.json 和里面的图片，改完点「刷新形象包」，再到 DSH 的「形态 / 皮肤」里选它。', false);
      renderPetPacks(await api('/api/pet/packs'));
    } catch (e) {
      setPackMsg('复制示例包失败：' + e.message, true);
    }
  };
  if ($('#pet-packs-open')) $('#pet-packs-open').onclick = async () => {
    try {
      const r = await api('/api/pet/packs/open-dir', { body: {} });
      setPackMsg('已打开目录：' + r.dir, false);
    } catch (e) {
      setPackMsg('打开形象包目录失败：' + e.message, true);
    }
  };

  loadStatus()
    .then(async () => {
      try {
        state.settingsFields = (await api('/api/settings-schema')).page || [];
      } catch (e) {
        state.settingsFields = [];
      }
      renderSettings();
    })
    .catch((e) => {
      $('#meta').textContent = '加载失败：' + e.message;
    });
})();
