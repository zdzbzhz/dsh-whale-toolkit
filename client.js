/**
 * 鲸鱼工具箱 · DSH Web 客户端半边（手写 ModuleLoader bundle，无需构建）。
 * 注册三处：settings.section（设置左侧「鲸鱼工具箱」）、plugins.bundle.config（插件详情配置页）、
 * conversation.session.header.actions（会话标题栏的人格核心切换器 + 并行会话入口）。
 * 并行会话（群聊式窗口）：成员与状态读 DSH 客户端的 sessions.list / uiSession.sessionStatus；
 * 每个成员（Lead + 子代理）通过 sessions.retain(target) 拿到 SessionBinding.eventSource，
 * 读日志事件窗口（user/message、assistant/message、tool/call、turn/end、assistant/live-chunk）拼成按时间排的消息流；
 * 发言走同一保留引用的 session.prompt（DSH 内部路由到 subagents.prompt）；任务板状态变化走 /dsh-whale-toolkit/api/parallel/tasks。
 * 其余数据全部走 /dsh-whale-toolkit/api/*；写操作带 x-guizhou-request: 1；样式只用 --dsw-alias-* 主题 token。
 */
window.__ModuleLoader__.load({
  id: 'dsh-whale-toolkit',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef, useMemo } = React;
    const BASE = '/dsh-whale-toolkit';
    const inject = ['slots'];
    /** 功能开关（客户端侧）：并行会话入口 / 桌宠浮层是否显示；apply 时从 /api/status 读一次，拿不到就默认显示。 */
    const featureFlags = { parallel: true, pet: true };

    /** 情绪事件被服务端拒收（HTTP 200 但 applied:false）时的提示语。 */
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

    /** settingsUi.token 配了时，请求要带 x-guizhou-token；从地址栏 ?gz_token= / ?token= 或 localStorage 取。 */
    function currentToken() {
      try {
        if (typeof location !== 'undefined') {
          const params = new URLSearchParams(location.search || '');
          const fromUrl = params.get('gz_token') || params.get('token');
          if (fromUrl) {
            try {
              localStorage.setItem('guizhou-token', fromUrl);
            } catch (e) {
              /* 存不了也没关系，本次带上 */
            }
            return fromUrl;
          }
        }
        if (typeof localStorage !== 'undefined') return localStorage.getItem('guizhou-token') || '';
      } catch (e) {
        /* ignore */
      }
      return '';
    }

    async function request(path, options) {
      const opt = options || {};
      const headers = { 'x-guizhou-request': '1', ...(opt.headers || {}) };
      const token = currentToken();
      if (token) headers['x-guizhou-token'] = token;
      const hasBody = opt.body !== undefined;
      if (hasBody) headers['content-type'] = 'application/json';
      let res;
      try {
        res = await fetch(BASE + path, {
          method: opt.method || (hasBody ? 'POST' : 'GET'),
          headers,
          body: hasBody ? JSON.stringify(opt.body) : undefined,
          cache: 'no-store',
        });
      } catch (e) {
        throw new Error('请求失败（网络或接口不可用）：' + ((e && e.message) || e));
      }
      let payload = null;
      try {
        payload = await res.json();
      } catch (e) {
        throw new Error('响应不是 JSON（HTTP ' + res.status + '）');
      }
      if (!res.ok || !payload || payload.ok !== true) {
        throw new Error((payload && payload.error) || ('HTTP ' + res.status));
      }
      return payload.data;
    }

    const theme = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '10px', maxWidth: '880px' },
      line: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
      grid: { display: 'flex', gap: '8px', flexWrap: 'wrap' },
      field: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '140px', flex: 1 },
      title: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
      dim: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' },
      bad: { fontSize: '12px', color: 'var(--dsw-alias-label-error, var(--dsw-alias-label-primary))' },
      box: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '10px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' },
      entry: {
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-3)',
        color: 'var(--dsw-alias-label-primary)',
        borderRadius: '8px',
        padding: '6px 10px',
        fontSize: '13px',
        fontFamily: 'inherit',
        boxSizing: 'border-box',
        width: '100%',
      },
      area: {
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-3)',
        color: 'var(--dsw-alias-label-primary)',
        borderRadius: '8px',
        padding: '8px 10px',
        fontSize: '12px',
        lineHeight: 1.6,
        fontFamily: 'inherit',
        width: '100%',
        boxSizing: 'border-box',
        resize: 'vertical',
      },
      button: {
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-3)',
        color: 'var(--dsw-alias-label-primary)',
        borderRadius: '8px',
        padding: '5px 10px',
        fontSize: '12px',
        cursor: 'pointer',
      },
      chip: { padding: '4px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-primary)', fontSize: '12px', cursor: 'pointer' },
      chipOn: { padding: '4px 10px', borderRadius: '8px', border: '1px solid var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-bg-layer-3)', color: 'var(--dsw-alias-label-primary)', fontSize: '12px', cursor: 'pointer', fontWeight: 600 },
    };

    // 会话标题栏切卡器样式（2026-12-28 重写：自己的声明顺序与写法）
    const switchCSS = [
      '.gz-header-pick{margin-right:8px;display:inline-flex;align-items:center;gap:6px;font-size:12px}',
      '.gz-header-pick>span{white-space:nowrap;color:var(--dsw-alias-label-tertiary)}',
      '.gz-header-pick select{font:inherit;font-size:12px;max-width:180px;padding:3px 6px;border-radius:8px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-3);border:1px solid var(--dsw-alias-border-l2)}',
      '.gz-header-pick .gz-pick-err{color:var(--dsw-alias-state-error-primary)}',
    ].join('');
    try {
      if (typeof document !== 'undefined') {
        const marker = 'guizhou-rewrite/persona-switcher.css';
        if (!document.querySelector('style[data-gz-css="' + marker + '"]')) {
          const tag = document.createElement('style');
          tag.dataset.gzCss = marker;
          tag.textContent = switchCSS;
          document.head.appendChild(tag);
        }
      }
    } catch (e) {
      /* 注入样式失败只影响外观 */
    }

    function readPath(source, dotted) {
      return String(dotted)
        .split('.')
        .reduce((acc, key) => (acc && typeof acc === 'object' ? acc[key] : undefined), source);
    }

    const TABS = [
      ['status', '状态'],
      ['features', '功能'],
      ['persona', '人格核心'],
      ['memory', '记忆'],
      ['mood', '情绪'],
      ['core', '核心'],
      ['modules', '模块'],
      ['settings', '参数'],
      ['writing', '写作'],
      ['pet', '桌宠'],
      ['debug', '调试'],
    ];

    function labeled(label, node) {
      return h('label', { style: theme.field }, h('span', { style: theme.dim }, label), node);
    }

    function Switch({ on, disabled, onChange, title }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': on ? 'true' : 'false',
          title: title || (on ? '开' : '关'),
          disabled: !!disabled,
          onClick: onChange,
          style: {
            width: '36px', height: '20px', borderRadius: '10px', border: 'none', padding: 0,
            position: 'relative', flex: '0 0 auto', cursor: disabled ? 'default' : 'pointer',
            background: on ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-border-l2)',
            opacity: disabled ? 0.45 : 1, transition: 'background .15s',
          },
        },
        h('span', {
          style: {
            position: 'absolute', top: '2px', left: on ? '18px' : '2px', width: '16px', height: '16px',
            borderRadius: '50%', background: 'var(--dsw-alias-bg-layer-1, #fff)',
            boxShadow: '0 1px 2px rgba(0,0,0,.25)', transition: 'left .15s',
          },
        }),
      );
    }

    function Panel() {
      const [tab, setTab] = useState('status');
      const [status, setStatus] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [note, setNote] = useState('');
      const [settingsSchema, setSettingsSchema] = useState(null);
      const formId = useRef(`gz-form-${Math.random().toString(36).slice(2)}`).current;
      const owner = (status && status.config && status.config.ownerId) || 'local';
      const [writing, setWriting] = useState(null);
      const [features, setFeatures] = useState(null);

      useEffect(() => {
        if (tab !== 'features') return;
        request('/api/features')
          .then((data) => setFeatures(Array.isArray(data.features) ? data.features : []))
          .catch((e) => setError(String((e && e.message) || e)));
      }, [tab]);

      useEffect(() => {
        if (tab !== 'writing') return;
        request('/api/writing')
          .then((data) => setWriting(Array.isArray(data.projects) ? data.projects : []))
          .catch((e) => setError(String((e && e.message) || e)));
      }, [tab]);

      useEffect(() => {
        if (tab !== 'settings' || settingsSchema) return;
        request('/api/settings-schema')
          .then((data) => setSettingsSchema(data.panel || []))
          .catch(() => setSettingsSchema([]));
      }, [tab, settingsSchema]);

      const run = useCallback(async (work) => {
        setBusy(true);
        setError('');
        try {
          return await work();
        } catch (e) {
          setError(String((e && e.message) || e));
          return undefined;
        } finally {
          setBusy(false);
        }
      }, []);

      const loadStatus = useCallback(() => run(async () => {
        const data = await request('/api/status');
        setStatus(data);
        return data;
      }), [run]);

      useEffect(() => {
        loadStatus();
      }, [loadStatus]);

      // 人格核心
      const [cardId, setCardId] = useState('');
      const [cardName, setCardName] = useState('');
      const [cardBody, setCardBody] = useState('');
      const [cardNote, setCardNote] = useState('');
      const [cardHistory, setCardHistory] = useState([]);
      const [cardInfo, setCardInfo] = useState('');
      const [workspaces, setWorkspaces] = useState([]);
      const [wsPath, setWsPath] = useState('');
      const [wsCard, setWsCard] = useState('');
      const loadCard = useCallback(async (id) => {
        if (!id) return;
        const data = await request('/api/persona?id=' + encodeURIComponent(id));
        if (!data.card) return;
        setCardId(data.card.id);
        setCardName(data.card.name);
        setCardBody(data.card.body);
        setCardHistory(data.history || []);
        setCardInfo('v' + data.card.version + ' · 更新于 ' + new Date(data.card.updatedAt).toLocaleString());
      }, []);
      const loadWorkspaces = useCallback(async () => {
        try {
          const data = await request('/api/workspaces');
          setWorkspaces(data.workspaces || []);
          setWsPath((prev) => prev || (data.workspaces && data.workspaces[0] ? data.workspaces[0].path : ''));
        } catch (e) {
          setWorkspaces([]);
        }
      }, []);

      // 记忆
      const [memOwner, setMemOwner] = useState('');
      const [memQuery, setMemQuery] = useState('');
      const [memTopic, setMemTopic] = useState('');
      const [memAll, setMemAll] = useState(false);
      const [memData, setMemData] = useState(null);
      const [usage, setUsage] = useState(null);
      const [memSessions, setMemSessions] = useState(null);
      const [newTopic, setNewTopic] = useState('general');
      const [newKey, setNewKey] = useState('');
      const [newText, setNewText] = useState('');
      const [supId, setSupId] = useState('');
      const [supText, setSupText] = useState('');
      const [nowText, setNowText] = useState('');
      const [archDir, setArchDir] = useState('');
      const [archCandidates, setArchCandidates] = useState(null);
      const [archPicked, setArchPicked] = useState({});
      const [archTopic, setArchTopic] = useState('archive');
      const [archMode, setArchMode] = useState('auto');
      const [archResult, setArchResult] = useState(null);

      const loadMemory = useCallback(async () => {
        const params = new URLSearchParams({ ownerId: memOwner || owner, q: memQuery, topic: memTopic, all: memAll ? '1' : '0', limit: '200' });
        const data = await request('/api/memory?' + params.toString());
        setMemData(data);
        setNowText((data.now && data.now.text) || '');
        try {
          setUsage(await request('/api/usage?ownerId=' + encodeURIComponent(memOwner || owner)));
        } catch (e) {
          setUsage(null);
        }
        try {
          setMemSessions(await request('/api/memory/sessions?ownerId=' + encodeURIComponent(memOwner || owner)));
        } catch (e) {
          setMemSessions(null);
        }
      }, [memOwner, memQuery, memTopic, memAll, owner]);

      // core
      const [coreOwner, setCoreOwner] = useState('');
      const [coreText, setCoreText] = useState('');
      const [coreSection, setCoreSection] = useState('');
      const [coreAppend, setCoreAppend] = useState('');
      const loadCore = useCallback(async () => {
        const data = await request('/api/core?ownerId=' + encodeURIComponent(coreOwner || owner));
        setCoreText(data.text || '');
      }, [coreOwner, owner]);

      // 情绪
      const [mood, setMood] = useState(null);
      const [moodEmotion, setMoodEmotion] = useState('开心');
      const [moodIntensity, setMoodIntensity] = useState('small');
      const [moodCue, setMoodCue] = useState('');
      const [moodEvent, setMoodEvent] = useState('');
      const [moodReason, setMoodReason] = useState('');
      const [moodSetEmotion, setMoodSetEmotion] = useState('开心');
      const [moodSetValue, setMoodSetValue] = useState('0');
      const [moodEnergy, setMoodEnergy] = useState('一般');
      const loadMood = useCallback(async () => {
        const data = await request('/api/mood?ownerId=' + encodeURIComponent(owner) + '&limit=30&history=120');
        setMood(data);
      }, [owner]);

      // 调试
      const [recallQuery, setRecallQuery] = useState('');
      const [recallRows, setRecallRows] = useState([]);
      const [traceRows, setTraceRows] = useState([]);
      const [updateInfo, setUpdateInfo] = useState(null);

      const loadTraces = useCallback(async () => {
        const data = await request('/api/traces?ownerId=' + encodeURIComponent(owner) + '&limit=20');
        setTraceRows(data.traces || []);
      }, [owner]);

      useEffect(() => {
        if (tab === 'memory') run(loadMemory);
        if (tab === 'core') run(loadCore);
        if (tab === 'mood') run(loadMood);
        if (tab === 'debug') run(loadTraces);
        if (tab === 'persona') run(loadWorkspaces);
      }, [tab, run, loadMemory, loadCore, loadMood, loadTraces, loadWorkspaces]);

      /* ---------- 子视图 ---------- */

      function statusPane() {
        if (!status) return h('div', { style: theme.dim }, '加载中…');
        const val = (v) => (v === undefined || v === null ? '—' : String(v));
        const mem = status.memory;
        const ses = status.session;
        const tiles = [
          { label: '记忆（生效）', value: mem ? mem.active : '—', sub: mem ? '取代 ' + mem.superseded + ' · 删除 ' + mem.deleted : '' },
          { label: '会话', value: ses ? ses.sessions : '—' },
          { label: '消息', value: ses ? ses.messages : '—' },
          { label: '索引块', value: status.retrieval ? status.retrieval.chunks : '—' },
          { label: '召回轨迹', value: status.traces ? status.traces.total : '—', sub: status.traces ? '用上 ' + status.traces.consumed : '' },
        ];
        const tileStyle = { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '10px', padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '0' };
        const stateLabel = (s) => ({ started: '运行中', stopped: '已停', failed: '出错', error: '出错' }[s] || s || '—');
        const stateColor = (s) => (s === 'started' ? 'var(--dsw-alias-state-success-primary, #2f9e44)' : s === 'stopped' ? 'var(--dsw-alias-label-tertiary)' : 'var(--dsw-alias-label-error, #d03050)');
        const am = status.autoMemory;
        const warnLine = [status.recovered ? '已从备份恢复 ' + status.recovered : '', status.quarantined ? '检测到坏档（已隔离）' : ''].filter(Boolean).join(' · ');
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
          h(
            'div',
            { style: { ...theme.box, gap: '4px' } },
            h(
              'div',
              { style: theme.line },
              h('span', { style: theme.title }, '鲸鱼工具箱 v' + status.version),
              h('span', { style: theme.dim }, 'owner ' + status.config.ownerId),
            ),
            h('div', { style: { ...theme.dim, wordBreak: 'break-all' } }, '数据目录 ' + status.paths.dataDir),
            warnLine ? h('div', { style: theme.bad }, warnLine) : null,
          ),
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '8px' } },
            tiles.map((t, i) => h(
              'div',
              { key: i, style: tileStyle },
              h('div', { style: { fontSize: '18px', fontWeight: 600, lineHeight: 1.2, color: 'var(--dsw-alias-label-primary)' } }, val(t.value)),
              h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' } }, t.label),
              t.sub ? h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' } }, t.sub) : null,
            )),
          ),
          h(
            'div',
            { style: theme.line },
            h('button', { style: theme.button, disabled: busy, onClick: () => loadStatus() }, '刷新状态'),
            h('button', {
              style: theme.button,
              disabled: busy,
              onClick: () => run(async () => {
                const res = await request('/api/backup', { body: {} });
                setNote(res.ok ? '已备份：' + String(res.file).split(/[\\/]/).pop() : res.message);
              }),
            }, '立即备份数据库'),
            h('button', {
              style: theme.button,
              disabled: busy,
              onClick: () => run(async () => {
                setUpdateInfo(await request('/api/self-update/check', { body: {} }));
              }),
            }, '检查更新'),
            h('button', {
              style: theme.button,
              disabled: busy,
              onClick: () => run(async () => {
                // git / command 会真的改插件目录：先不带 confirm 拿提示，再点一次才真正执行
                const confirmed = !!(updateInfo && updateInfo.needsConfirm);
                const res = await request('/api/self-update/run', { body: confirmed ? { confirm: true } : {} });
                setUpdateInfo(res);
                setNote(res.needsConfirm ? '会改插件目录，再点一次确认执行' : (res.message || '未执行'));
              }),
            }, updateInfo && updateInfo.needsConfirm ? '确认执行更新' : '执行更新（按配置）'),
          ),
          h('div', { style: theme.dim }, '自更新默认 none（不动插件目录）；git / command 会真的改动插件目录，点一次只给提示，再点一次才执行。'),
          updateInfo ? h('div', { style: { ...theme.dim, wordBreak: 'break-all' } }, '更新：' + JSON.stringify(updateInfo)) : null,
          am ? h('div', { style: theme.dim }, '上次自动记忆：' + (am.at ? new Date(am.at).toLocaleString() : '—') + ' · 新增 ' + (am.added ?? 0) + (am.skipped ? ' · 跳过：' + am.skipped : '')) : null,
          h(
            'div',
            { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '8px' } },
            (status.modules || []).map((m) => h(
              'div',
              { key: m.id, style: { ...tileStyle, gap: '4px' } },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                h('span', { style: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, m.id),
                h('span', { style: { width: '7px', height: '7px', borderRadius: '50%', display: 'inline-block', background: stateColor(m.state) } }),
                h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' } }, stateLabel(m.state) + (m.version ? ' · v' + m.version : '')),
              ),
              h('div', { style: { fontSize: '11px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' } }, m.description || ''),
            )),
          ),
        );
      }

      function personaPane() {
        const cards = (status && status.persona && status.persona.cards) || [];
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '人格核心'),
            h(
              'div',
              { style: theme.line },
              labeled('选一张卡', h('select', {
                style: theme.entry,
                value: cardId,
                onChange: (e) => {
                  setCardId(e.target.value);
                  run(() => loadCard(e.target.value));
                },
              }, h('option', { value: '' }, '（选择）'), cards.map((c) => h('option', { key: c.id, value: c.id }, c.name + '（' + c.id + '）v' + c.version)))),
              h('button', {
                style: theme.button,
                disabled: busy || !cardId,
                onClick: () => run(async () => {
                  await request('/api/persona/select', { body: { scope: 'default', personaId: cardId } });
                  setNote('默认卡已设为 ' + cardId);
                  await loadStatus();
                }),
              }, '设为默认卡'),
            ),
            h('div', { style: theme.dim }, cardInfo || '选择一张卡开始编辑'),
            labeled('显示名', h('input', { style: theme.entry, value: cardName, onChange: (e) => setCardName(e.target.value) })),
            labeled('卡 id（新建时用新 id）', h('input', { style: theme.entry, value: cardId, onChange: (e) => setCardId(e.target.value) })),
            labeled('正文（Markdown）', h('textarea', { style: theme.area, rows: 16, value: cardBody, onChange: (e) => setCardBody(e.target.value) })),
            labeled('修改说明', h('input', { style: theme.entry, value: cardNote, placeholder: '本次改了什么（进版本历史）', onChange: (e) => setCardNote(e.target.value) })),
            h(
              'div',
              { style: theme.line },
              h('button', {
                style: theme.button,
                disabled: busy,
                onClick: () => run(async () => {
                  if (!String(cardId).trim()) throw new Error('新建人格核心需要先填 id（不能为空，否则会覆盖 default 卡）');
                  const res = await request('/api/personas', { body: { id: cardId, name: cardName, body: cardBody, note: cardNote || 'edited in DSH' } });
                  setNote('已保存 ' + res.id + ' v' + res.version);
                  await loadCard(res.id);
                  await loadStatus();
                }),
              }, '保存（version +1）'),
              h('button', {
                style: theme.button,
                disabled: busy,
                onClick: () => {
                  setCardId('');
                  setCardName('');
                  setCardBody('# 新人格核心\n\n## 我是谁\n\n');
                  setCardNote('');
                  setCardHistory([]);
                  setCardInfo('新卡（保存后创建 v1）');
                },
              }, '新建'),
            ),
            cardHistory.length
              ? h('div', { style: theme.dim }, '历史版本：' + cardHistory.map((x) => 'v' + x.version + '（' + (x.note || '') + '）').join('、'))
              : null,
          ),
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '按工作区选卡（workspaceRegistry 自动列表）'),
            h(
              'div',
              { style: theme.line },
              labeled('工作区', h('select', { style: theme.entry, value: wsPath, onChange: (e) => setWsPath(e.target.value) },
                h('option', { value: '' }, workspaces.length ? '（选择工作区）' : '（没有工作区列表）'),
                workspaces.map((w) => h('option', { key: w.path, value: w.path }, (w.title || w.path) + ' · ' + w.path)))),
              labeled('卡', h('select', { style: theme.entry, value: wsCard, onChange: (e) => setWsCard(e.target.value) },
                h('option', { value: '' }, '（恢复默认）'),
                cards.map((c) => h('option', { key: c.id, value: c.id }, c.name + '（' + c.id + '）')))),
            ),
            h(
              'div',
              { style: theme.line },
              h('button', {
                style: theme.button,
                disabled: busy || !wsPath || !wsCard,
                onClick: () => run(async () => {
                  await request('/api/persona/select', { body: { scope: 'workspace:' + wsPath, personaId: wsCard } });
                  setNote('已为工作区 ' + wsPath + ' 选卡 ' + wsCard);
                  await loadStatus();
                }),
              }, '设置工作区卡'),
              h('button', {
                style: theme.button,
                disabled: busy || !wsPath,
                onClick: () => run(async () => {
                  await request('/api/persona/select', { body: { scope: 'workspace:' + wsPath, personaId: '' } });
                  setNote('已清除工作区选择');
                }),
              }, '清除'),
              h('button', { style: theme.button, disabled: busy, onClick: () => run(loadWorkspaces) }, '刷新工作区'),
            ),
            h('div', { style: theme.dim }, '来源：宿主 workspaceRegistry；没有注册表时退回会话表里出现过的 workspace。'),
          ),
        );
      }

      function memoryPane() {
        const data = memData || { items: [], topics: [], tombstones: [] };
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '记忆热度（读取 / 搜索命中 / 注入次数，按半衰期衰减）'),
            usage && usage.topics && usage.topics.length
              ? usage.topics.slice(0, 15).map((t) =>
                  h('div', { key: t.topic, style: theme.dim }, t.topic + ' · 热 ' + t.hotness + ' · 读 ' + t.reads + ' / 搜 ' + t.searches + ' / 注 ' + t.injects + ' · ' + (t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleString() : '—')),
                )
              : h('div', { style: theme.dim }, '还没有热度记录（工具读取、搜索命中或压缩恢复注入后出现）'),
            usage ? h('div', { style: theme.dim }, 'usage.json：' + usage.file) : null,
          ),
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '逐会话记忆总开关（默认 ' + (memSessions && memSessions.sessionSwitch && memSessions.sessionSwitch.defaultOn === false ? '关' : '开') + '）'),
            h(
              'div',
              { style: theme.line },
              h('button', {
                style: theme.button,
                disabled: busy,
                onClick: () => run(async () => {
                  const res = await request('/api/memory/embed', { body: { ownerId: memOwner || owner, limit: 50 } });
                  setNote(res.message || '向量索引已处理');
                  await loadStatus();
                }),
              }, '建向量索引（前 50 条）'),
              status && status.embeddings ? h('span', { style: theme.dim }, '向量：' + (status.embeddings.enabled ? status.embeddings.provider + ' / ' + status.embeddings.dim + ' 维' : '未启用')) : null,
            ),
            memSessions && memSessions.sessions && memSessions.sessions.length
              ? memSessions.sessions.slice(0, 30).map((s) =>
                  h(
                    'div',
                    { key: s.id, style: theme.line },
                    h('span', { style: { fontSize: '12px', flex: 1, minWidth: '200px' } }, (s.title || s.id) + ' · ' + s.id),
                    h('button', {
                      style: theme.button,
                      disabled: busy,
                      onClick: () => run(async () => {
                        await request('/api/memory/session-switch', { body: { sessionId: s.id, enabled: !s.memoryOn } });
                        setNote('会话 ' + s.id + ' 记忆已' + (!s.memoryOn ? '打开' : '关闭'));
                        await loadMemory();
                        await loadStatus();
                      }),
                    }, s.memoryOn ? '开（点此关）' : '关（点此开）'),
                  ),
                )
              : h('div', { style: theme.dim }, '还没有会话记录'),
          ),
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '检索 / 列表'),
            h(
              'div',
              { style: theme.line },
              labeled('owner', h('input', { style: theme.entry, value: memOwner, placeholder: owner, onChange: (e) => setMemOwner(e.target.value) })),
              labeled('搜索', h('input', { style: theme.entry, value: memQuery, placeholder: '关键词（留空=列表）', onChange: (e) => setMemQuery(e.target.value) })),
              labeled('topic', h('input', { style: theme.entry, value: memTopic, placeholder: '可选', onChange: (e) => setMemTopic(e.target.value) })),
              h('label', { style: theme.dim }, h('input', { type: 'checkbox', checked: memAll, onChange: (e) => setMemAll(e.target.checked) }), ' 含取代/归档/墓碑'),
              h('button', { style: theme.button, disabled: busy, onClick: () => run(loadMemory) }, '查询'),
            ),
            h('div', { style: theme.dim }, (data.topics || []).length ? '主题：' + data.topics.map((t) => t.topic + '(' + t.active + ')').join('、') : '还没有记忆主题'),
            (data.items || []).length
              ? h(
                  'table',
                  { style: { borderCollapse: 'collapse', width: '100%' } },
                  h('tbody', null, data.items.map((m) =>
                    h(
                      'tr',
                      { key: m.id },
                      h('td', { style: { fontSize: '11px', padding: '4px 6px', borderBottom: '1px solid var(--dsw-alias-border-l2)', whiteSpace: 'nowrap' } }, m.id),
                      h('td', { style: { fontSize: '12px', padding: '4px 6px', borderBottom: '1px solid var(--dsw-alias-border-l2)' } }, m.topic + (m.key ? ' / ' + m.key : '')),
                      h('td', { style: { fontSize: '12px', padding: '4px 6px', borderBottom: '1px solid var(--dsw-alias-border-l2)' } }, m.text),
                      h('td', { style: { fontSize: '12px', padding: '4px 6px', borderBottom: '1px solid var(--dsw-alias-border-l2)' } },
                        m.supersededBy || m.archived
                          ? h('span', { style: theme.dim }, m.archived ? '已归档' : '已取代')
                          : h('span', null,
                              h('button', { style: theme.button, onClick: () => { setSupId(m.id); setSupText(m.text); } }, '取代'),
                              h('button', {
                                style: theme.button,
                                onClick: () => run(async () => {
                                  await request('/api/memory/delete', { body: { id: m.id, reason: 'settings-panel' } });
                                  setNote('已删除 ' + m.id + '（墓碑保留）');
                                  await loadMemory();
                                  await loadStatus();
                                }),
                              }, '删除'))),
                    ),
                  )),
                )
              : h('div', { style: theme.dim }, '没有条目'),
            (data.tombstones || []).length ? h('div', { style: theme.dim }, '墓碑：' + data.tombstones.map((t) => t.id + '（' + t.reason + '）').join('、')) : null,
          ),
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '写一条 / 取代'),
            h(
              'div',
              { style: theme.line },
              labeled('topic', h('input', { style: theme.entry, value: newTopic, onChange: (e) => setNewTopic(e.target.value) })),
              labeled('key（可选）', h('input', { style: theme.entry, value: newKey, onChange: (e) => setNewKey(e.target.value) })),
            ),
            h('textarea', { style: theme.area, rows: 3, placeholder: '正文', value: newText, onChange: (e) => setNewText(e.target.value) }),
            h(
              'div',
              { style: theme.line },
              h('button', {
                style: theme.button,
                disabled: busy,
                onClick: () => run(async () => {
                  const res = await request('/api/memory', { body: { ownerId: memOwner || owner, topic: newTopic || 'general', key: newKey || null, text: newText } });
                  setNote(res.action === 'unchanged' ? '内容重复，未写入' : res.action === 'superseded' ? '已写入并取代 ' + res.supersedes : '已写入 ' + res.id);
                  setNewText('');
                  await loadMemory();
                  await loadStatus();
                }),
              }, '写入'),
              h('button', {
                style: theme.button,
                disabled: busy,
                onClick: () => run(async () => {
                  const res = await request('/api/memory/expand', { body: { ownerId: memOwner || owner, topic: memTopic || null } });
                  setNote(res.message || JSON.stringify(res));
                  await loadMemory();
                }),
              }, '模型扩词'),
            ),
            h('div', { style: theme.line }, labeled('要取代的条目 id', h('input', { style: theme.entry, value: supId, onChange: (e) => setSupId(e.target.value) }))),
            h('textarea', { style: theme.area, rows: 2, placeholder: '新说法', value: supText, onChange: (e) => setSupText(e.target.value) }),
            h('button', {
              style: theme.button,
              disabled: busy || !supId,
              onClick: () => run(async () => {
                await request('/api/memory/supersede', { body: { id: supId.trim(), text: supText } });
                setNote('已取代 ' + supId);
                setSupId('');
                setSupText('');
                await loadMemory();
              }),
            }, '取代'),
          ),
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '现在（now.md）'),
            h('textarea', { style: theme.area, rows: 4, value: nowText, onChange: (e) => setNowText(e.target.value) }),
            h('button', {
              style: theme.button,
              disabled: busy,
              onClick: () => run(async () => {
                await request('/api/now', { body: { ownerId: memOwner || owner, text: nowText } });
                setNote('now.md 已保存');
                await loadMemory();
              }),
            }, '保存 now.md'),
          ),
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '旧档案导入（扫描 → 看候选 → 勾选改写）'),
            h(
              'div',
              { style: theme.line },
              labeled('目录（.md/.txt，只读扫描）', h('input', { style: theme.entry, value: archDir, placeholder: '盘上的档案目录', onChange: (e) => setArchDir(e.target.value) })),
              h('button', {
                style: theme.button,
                disabled: busy || !archDir.trim(),
                onClick: () => run(async () => {
                  const res = await request('/api/archive/scan', { body: { dir: archDir.trim() } });
                  setArchCandidates(res);
                  setArchPicked({});
                  setArchResult(null);
                  setNote('扫描到 ' + res.files + ' 个文件 / ' + res.candidates.length + ' 个候选');
                }),
              }, '扫描'),
            ),
            archCandidates
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                  h(
                    'div',
                    { style: theme.line },
                    h('button', {
                      style: theme.button,
                      onClick: () => {
                        const all = {};
                        for (const c of archCandidates.candidates) all[c.cid] = true;
                        setArchPicked(all);
                      },
                    }, '全选'),
                    h('button', { style: theme.button, onClick: () => setArchPicked({}) }, '清空'),
                    h('span', { style: theme.dim }, '已勾选 ' + Object.values(archPicked).filter(Boolean).length + ' / ' + archCandidates.candidates.length),
                  ),
                  archCandidates.candidates.slice(0, 100).map((c) =>
                    h(
                      'label',
                      { key: c.cid, style: { display: 'flex', gap: '6px', fontSize: '12px', alignItems: 'flex-start' } },
                      h('input', { type: 'checkbox', checked: !!archPicked[c.cid], onChange: (e) => setArchPicked({ ...archPicked, [c.cid]: e.target.checked }) }),
                      h('span', null, h('b', null, c.file + ' · ' + (c.title || '')), ' ', c.text.slice(0, 140) + (c.text.length > 140 ? '…' : '')),
                    ),
                  ),
                )
              : null,
            h(
              'div',
              { style: theme.line },
              labeled('写入 topic', h('input', { style: theme.entry, value: archTopic, onChange: (e) => setArchTopic(e.target.value) })),
              labeled('方式', h('select', { style: theme.entry, value: archMode, onChange: (e) => setArchMode(e.target.value) },
                h('option', { value: 'auto' }, 'auto（有模型就改写）'),
                h('option', { value: 'llm' }, 'llm（模型改写）'),
                h('option', { value: 'direct' }, 'direct（原样入库）'))),
              h('button', {
                style: theme.button,
                disabled: busy || !archCandidates,
                onClick: () => run(async () => {
                  const selected = Object.keys(archPicked).filter((k) => archPicked[k]);
                  const res = await request('/api/archive/apply', { body: { ownerId: memOwner || owner, dir: archDir.trim(), selected, topic: archTopic || 'archive', mode: archMode } });
                  setArchResult(res);
                  setNote('已处理 ' + res.selected + ' 个候选，写入 ' + res.applied + ' 条');
                  await loadMemory();
                  await loadStatus();
                }),
              }, '改写并写入'),
            ),
            archResult ? h('pre', { style: { fontSize: '11px', maxHeight: '220px', overflow: 'auto' } }, JSON.stringify(archResult.results.slice(0, 30), null, 1)) : null,
          ),
        );
      }

      function corePane() {
        return h(
          'div',
          { style: theme.box },
          h('div', { style: theme.title }, '常驻核心记忆 core.md（每轮注入）'),
          h(
            'div',
            { style: theme.line },
            labeled('owner', h('input', { style: theme.entry, value: coreOwner, placeholder: owner, onChange: (e) => setCoreOwner(e.target.value) })),
            h('button', { style: theme.button, disabled: busy, onClick: () => run(loadCore) }, '读取'),
          ),
          h('textarea', { style: theme.area, rows: 14, value: coreText, onChange: (e) => setCoreText(e.target.value) }),
          h('button', {
            style: theme.button,
            disabled: busy,
            onClick: () => run(async () => {
              const res = await request('/api/core', { body: { ownerId: coreOwner || owner, text: coreText } });
              setNote('core.md 已重写（' + res.chars + ' 字）');
            }),
          }, '保存 core.md'),
          h('div', { style: theme.title }, '追加一节'),
          h('div', { style: theme.line }, labeled('小节标题', h('input', { style: theme.entry, value: coreSection, onChange: (e) => setCoreSection(e.target.value) }))),
          h('textarea', { style: theme.area, rows: 3, placeholder: '要追加的规则/长期事实', value: coreAppend, onChange: (e) => setCoreAppend(e.target.value) }),
          h('button', {
            style: theme.button,
            disabled: busy || !coreAppend.trim(),
            onClick: () => run(async () => {
              const res = await request('/api/core', { body: { ownerId: coreOwner || owner, append: true, section: coreSection, text: coreAppend } });
              setNote('已追加（现在 ' + res.chars + ' 字）');
              setCoreAppend('');
              await loadCore();
            }),
          }, '追加'),
        );
      }

      function featuresPane() {
        if (!features) return h('div', { style: theme.dim }, '加载中…');
        return h(
          'div',
          { style: theme.box },
          h('div', { style: theme.title }, '功能开关（关掉后对应工具和注入都会停；改完立即生效，重启后保持）'),
          features.map((f) =>
            h(
              'div',
              { key: f.id, style: { ...theme.line, alignItems: 'flex-start' } },
              h(
                'span',
                { style: { flex: 1, minWidth: '200px', fontSize: '12px' } },
                h('b', null, f.name),
                ' ',
                h('span', { style: theme.dim }, f.desc),
                ...(f.hints || []).map((hint, i) => h('div', { key: i, style: theme.dim }, hint)),
              ),
              h(Switch, {
                on: !!f.enabled,
                disabled: busy || !!f.required,
                title: f.required ? '这个功能必需，不能关' : (f.enabled ? '关掉' : '打开'),
                onChange: () => run(async () => {
                  await request('/api/modules/toggle', { body: { id: f.id, enabled: !f.enabled } });
                  const data = await request('/api/features');
                  setFeatures(Array.isArray(data.features) ? data.features : []);
                  await loadStatus();
                }),
              }),
            ),
          ),
        );
      }

      function modulesPane() {
        const mods = (status && status.modules) || [];
        return h(
          'div',
          { style: theme.box },
          h('div', { style: theme.title }, '内部模块（停用不删数据；storage 必需）'),
          mods.map((m) =>
            h(
              'div',
              { key: m.id, style: theme.line },
              h('span', { style: { fontSize: '11px', fontFamily: 'ui-monospace, Consolas, monospace' } }, m.id),
              h('span', { style: theme.dim }, 'v' + m.version + ' · ' + m.state + (m.dependsOn && m.dependsOn.length ? ' · 依赖 ' + m.dependsOn.join(',') : '')),
              m.required
                ? h('span', { style: theme.dim }, '必需')
                : h(Switch, {
                    on: m.state === 'started',
                    disabled: busy,
                    title: m.state === 'started' ? '停用' : '启用',
                    onChange: () => run(async () => {
                      await request('/api/modules/toggle', { body: { id: m.id, enabled: !(m.enabled && m.state === 'started') } });
                      await loadStatus();
                    }),
                  }),
            ),
          ),
        );
      }

      function settingsPane() {
        if (!status || !settingsSchema) return h('div', { style: theme.dim }, '加载中…');
        const embFields = settingsSchema.filter((f) => f.key.startsWith('embeddings.'));
        const otherFields = settingsSchema.filter((f) => !f.key.startsWith('embeddings.'));
        const fieldNode = (field) => {
          const value = readPath(status.config, field.key);
          const node =
            field.type === 'bool'
              ? h('select', { style: theme.entry, 'data-gz-key': field.key, 'data-gz-type': field.type, 'data-gz-was': value ? 'true' : 'false', defaultValue: value ? 'true' : 'false' },
                  h('option', { value: 'true' }, '开'), h('option', { value: 'false' }, '关'))
              : Array.isArray(field.choices) && field.choices.length
                ? h('select', { style: theme.entry, 'data-gz-key': field.key, 'data-gz-type': field.type, 'data-gz-was': String(value == null ? '' : value), defaultValue: String(value == null ? '' : value) },
                    field.choices.map((c) => h('option', { key: c.value, value: c.value }, c.label)))
                : h('input', {
                    style: theme.entry,
                    type: field.type === 'num' ? 'number' : 'text',
                    step: field.type === 'num' ? 'any' : undefined,
                    'data-gz-key': field.key,
                    'data-gz-type': field.type,
                    'data-gz-was': String(value == null ? '' : value),
                    defaultValue: String(value == null ? '' : value),
                  });
          return h(
            'div',
            { key: field.key, style: { flex: '1', minWidth: '160px', display: 'flex', flexDirection: 'column', gap: '2px' } },
            labeled(field.label, node),
            field.hint ? h('div', { style: theme.dim }, field.hint) : null,
          );
        };
        const savePatch = async () => {
          // 只采当前面板自己的字段（两个面板同时挂时不会串）
          const nodes = document.querySelectorAll(`[data-gz-form="${formId}"] [data-gz-key]`);
          const patch = {};
          for (const node of nodes) {
            const key = node.getAttribute('data-gz-key');
            const type = node.getAttribute('data-gz-type');
            if (type === 'bool') {
              if (node.value !== node.getAttribute('data-gz-was')) patch[key] = node.value === 'true';
            } else if (type === 'str') {
              if (node.value !== node.getAttribute('data-gz-was')) patch[key] = node.value;
            } else {
              const num = Number(node.value);
              if (!Number.isFinite(num)) throw new Error(key + ' 不是数字');
              if (String(num) !== node.getAttribute('data-gz-was')) patch[key] = num;
            }
          }
          const res = await request('/api/settings', { body: { patch } });
          setNote('已保存 ' + res.applied.length + ' 项');
          await loadStatus();
        };
        const enabledNow = status.embeddings && status.embeddings.enabled;
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '10px' }, 'data-gz-form': formId },
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '向量来源（embedding）· 记忆真实化 / 记忆检索的向量'),
            h('div', { style: theme.dim }, '真 embedding = 能理解同义改写的向量模型（Ollama / OpenAI 兼容服务）。不配 = local-hash，只是词面哈希；配了真 embedding 后同义改写才搭得上。装法与模型对比见 docs/EMBEDDINGS.md。'),
            h('div', { style: theme.grid }, embFields.map(fieldNode)),
            h(
              'div',
              { style: theme.line },
              h('button', { style: theme.button, disabled: busy, onClick: () => run(savePatch) }, '保存向量设置'),
              h('button', {
                style: theme.button,
                disabled: busy || !enabledNow,
                onClick: () => run(async () => {
                  const r = await request('/api/embeddings/test', { body: {} });
                  setNote(`向量检测通过：${r.provider}${r.model ? ' / ' + r.model : ''} · ${r.dim} 维 · ${r.ms} ms`);
                }),
              }, '检测（按已保存配置）'),
              h('span', { style: theme.dim }, enabledNow ? `当前已启用：${status.embeddings.provider}${status.embeddings.model ? ' / ' + status.embeddings.model : ''}` : '当前未启用（总开关关着）'),
            ),
          ),
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '运行参数（写 dataDir/config.json；多数即时生效，端口/dataDir 需重启）'),
            h('div', { style: theme.grid }, otherFields.map(fieldNode)),
            h('button', { style: theme.button, disabled: busy, onClick: () => run(savePatch) }, '保存参数'),
          ),
        );
      }

      function debugPane() {
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '召回测试（只读检索，不注入）'),
            h(
              'div',
              { style: theme.line },
              labeled('查询', h('input', { style: theme.entry, value: recallQuery, onChange: (e) => setRecallQuery(e.target.value) })),
              h('button', {
                style: theme.button,
                disabled: busy || !recallQuery.trim(),
                onClick: () => run(async () => {
                  const params = new URLSearchParams({ ownerId: owner, q: recallQuery, limit: '5' });
                  const data = await request('/api/recall?' + params.toString());
                  setRecallRows(data.results || []);
                }),
              }, '检索'),
            ),
            recallRows.length
              ? h('div', null, recallRows.map((r, i) => h('div', { key: i, style: theme.dim }, '[' + (i + 1) + '] ' + r.date + ' · ' + r.sessionId + ' · ' + r.speaker + '：' + r.snippet + '（' + r.score + '）')))
              : h('div', { style: theme.dim }, '没有结果'),
          ),
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '召回轨迹（assembled = 注入了；consumed = 回答里像是用上了）'),
            traceRows.length
              ? traceRows.map((t) => h('div', { key: t.id, style: theme.dim }, '#' + t.id + ' · ' + t.status + ' · ' + t.query + ' · ' + t.items.length + ' 段'))
              : h('div', { style: theme.dim }, '还没有轨迹'),
            h('button', { style: theme.button, disabled: busy, onClick: () => run(loadTraces) }, '刷新'),
          ),
        );
      }

      function moodPane() {
        if (!mood) return h('div', { style: theme.dim }, '加载中…');
        const data = mood;
        const state = data.state || {};
        const values = state.values || {};
        const catalog = data.catalog || [];
        const groups = data.groups || [];
        const behavior = data.behavior || {};
        const threshold = data.threshold || 3;
        const narrow = { ...theme.entry, width: 'auto' };
        const autoCfg = (status && status.config && status.config.mood && status.config.mood.auto) || {};
        const autoEnabled = autoCfg.enabled !== false;
        const autoUseLlm = autoCfg.useLlm !== false;
        const autoMaxDay = autoCfg.maxPerDay == null ? 20 : Number(autoCfg.maxPerDay);
        const autoBox = h(
          'div',
          { style: theme.box },
          h('div', { style: theme.title }, '自动情绪事件'),
          h('div', { style: theme.dim }, '每轮聊完后在后台判断「我」有没有产生值得记的情绪事件。用模型判断会多花一点 token；关掉模型判断 = 规则兜底（不调模型）。只写情绪库，不改提示词。'),
          h(
            'div',
            { style: { ...theme.line, flexWrap: 'wrap' }, 'data-gz-auto': '1' },
            h('span', { style: theme.dim }, '自动记录情绪'),
            h('select', { style: narrow, key: 'autoe' + autoEnabled, 'data-gz-auto-key': 'mood.auto.enabled', 'data-gz-auto-type': 'bool', defaultValue: autoEnabled ? 'true' : 'false' },
              h('option', { value: 'true' }, '开'), h('option', { value: 'false' }, '关')),
            h('span', { style: theme.dim }, '模型判断（每轮结束）'),
            h('select', { style: narrow, key: 'autol' + autoUseLlm, 'data-gz-auto-key': 'mood.auto.useLlm', 'data-gz-auto-type': 'bool', defaultValue: autoUseLlm ? 'true' : 'false' },
              h('option', { value: 'true' }, '开（多花一点 token）'), h('option', { value: 'false' }, '关（规则兜底）')),
            h('span', { style: theme.dim }, '每天最多'),
            h('input', { style: { ...theme.entry, width: '64px' }, type: 'number', min: 0, max: 200, step: 1, key: 'autom' + autoMaxDay, 'data-gz-auto-key': 'mood.auto.maxPerDay', 'data-gz-auto-type': 'num', defaultValue: String(autoMaxDay) }),
            h('span', { style: theme.dim }, '条'),
            h('button', { style: theme.button, disabled: busy, onClick: () => run(async () => {
              const patch = {};
              document.querySelectorAll('[data-gz-auto] [data-gz-auto-key]').forEach((node) => {
                const k = node.getAttribute('data-gz-auto-key');
                const t = node.getAttribute('data-gz-auto-type');
                if (t === 'bool') patch[k] = node.value === 'true';
                else {
                  const n = Number(node.value);
                  if (!Number.isFinite(n)) throw new Error(k + ' 不是数字');
                  patch[k] = n;
                }
              });
              await request('/api/settings', { body: { patch } });
              await loadStatus();
              await loadMood();
              setNote('自动情绪设置已保存');
            }) }, '保存自动情绪设置')),
        );
        const changeValue = (emotion, value) => run(async () => {
          await request('/api/mood/set', { body: { ownerId: owner, emotion, value: Number(value) } });
          await loadMood();
          setNote('已设 ' + emotion + ' = ' + value);
        });
        const sendEvent = (body) => run(async () => {
          const res = await request('/api/mood/event', { body: { ...body, ownerId: owner } });
          await loadMood();
          setNote(moodEventHint(res));
        });
        const lead = (label, text) =>
          h('div', { style: { flex: 1, minWidth: '92px', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '8px', padding: '8px 10px' } },
            h('div', { style: theme.dim }, label),
            h('div', { style: { fontSize: '14px', fontWeight: 600, marginTop: '2px' } }, text));
        const barOf = (emotion) => {
          const v = Math.max(0, Math.min(10, Number(values[emotion.id] || 0)));
          const strong = v >= threshold;
          return h('div', { key: emotion.id, style: { display: 'flex', alignItems: 'center', gap: '8px', height: '20px' } },
            h('span', { style: { width: '36px', flex: '0 0 36px', fontSize: '12px', color: strong ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-tertiary)' } }, emotion.id),
            h('span', { style: { width: '160px', flex: '0 0 160px', height: '8px', borderRadius: '4px', border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-3)', overflow: 'hidden', display: 'inline-block' } },
              h('span', { style: { display: 'block', height: '100%', width: (v * 10).toFixed(1) + '%', borderRadius: '3px', background: 'var(--dsw-alias-label-primary)', opacity: strong ? 0.85 : 0.35 } })),
            h('span', { style: { width: '32px', flex: '0 0 32px', textAlign: 'right', fontSize: '12px', fontVariantNumeric: 'tabular-nums', fontWeight: strong ? 600 : 400, color: strong ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-tertiary)' } }, v.toFixed(1)));
        };
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h(
            'div',
            { style: theme.box },
            h(
              'div',
              { style: theme.line },
              h('span', { style: theme.title }, '情绪'),
              h('span', { style: theme.dim }, data.enabled ? '后台尺子：开' : '后台尺子：关'),
              h('span', { style: { flex: 1 } }),
              h('button', {
                style: theme.button,
                disabled: busy,
                onClick: () => run(async () => {
                  await request('/api/mood/switch', { body: { ownerId: owner, enabled: !data.enabled } });
                  await loadMood();
                }),
              }, data.enabled ? '关掉' : '打开'),
              h('button', { style: theme.button, disabled: busy, onClick: () => run(loadMood) }, '刷新'),
            ),
            h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
              lead('主情绪', state.primary || '—'),
              lead('副情绪', state.secondary || '—'),
              lead('精力', state.energy || '—')),
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column' } },
              groups.map((group, index) =>
                h(
                  'div',
                  {
                    key: group,
                    style: {
                      display: 'flex',
                      gap: '12px',
                      alignItems: 'flex-start',
                      padding: index === 0 ? '0 0 8px' : '8px 0',
                      borderTop: index === 0 ? 'none' : '1px solid var(--dsw-alias-border-l2)',
                    },
                  },
                  h('div', { style: { width: '48px', flex: '0 0 48px', paddingTop: '3px', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' } }, group),
                  h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', flex: 1, minWidth: 0 } }, catalog.filter((e) => e.group === group).map(barOf)),
                ),
              ),
            ),
            h('div', { style: theme.dim }, '数值只在后台当尺子：不进系统提示、人格核心、core.md；低于阈值（' + threshold + '）一律当 0。'),
          ),
          autoBox,
          h('div', { style: theme.box }, h('div', { style: theme.title }, '发送层行为参数'),
            h('div', { style: theme.dim },
              '字数上限 ' + (behavior.reply ? behavior.reply.maxChars : '—') +
              ' · 气泡 ' + (behavior.reply ? behavior.reply.maxBubbles : '—') +
              ' · 打字 ' + (behavior.reply ? behavior.reply.msPerChar : '—') + 'ms/字' +
              ' · 主动开口 ' + (behavior.proactive ? '是' : '否') +
              ' · 颜文字/语气词档 ' + behavior.emoji)),
          h('div', { style: theme.box }, h('div', { style: theme.title }, '最近事件'),
            (data.events || []).length
              ? (data.events || []).slice(0, 12).map((ev) =>
                  h('div', { key: ev.id, style: { display: 'flex', gap: '8px', fontSize: '12px', alignItems: 'baseline' } },
                    h('span', { style: { ...theme.dim, whiteSpace: 'nowrap' } }, new Date(ev.createdAt).toLocaleString()),
                    h('span', null, (ev.emotion ? ev.emotion + ' · ' : '') + (ev.event || ev.reason || ev.action))))
              : h('div', { style: theme.dim }, '还没有记录')),
          h('details', { style: theme.box }, h('summary', { style: { cursor: 'pointer', fontSize: '13px', fontWeight: 600 } }, '手调'),
            h('div', { style: { ...theme.line, marginTop: '8px' } },
              h('span', { style: theme.dim }, '设数值'),
              h('select', { style: narrow, value: moodSetEmotion, onChange: (e) => setMoodSetEmotion(e.target.value) }, catalog.map((e) => h('option', { key: e.id, value: e.id }, e.group + ' · ' + e.id))),
              h('input', { style: { ...theme.entry, width: '76px' }, type: 'number', min: 0, max: 10, step: 0.1, value: moodSetValue, onChange: (e) => setMoodSetValue(e.target.value) }),
              h('button', { style: theme.button, disabled: busy, onClick: () => changeValue(moodSetEmotion, moodSetValue) }, '设数值')),
            h('div', { style: theme.line },
              h('span', { style: theme.dim }, '精力'),
              h('select', { style: narrow, value: moodEnergy, onChange: (e) => setMoodEnergy(e.target.value) }, (data.energyLevels || ['精神', '一般', '困']).map((x) => h('option', { key: x, value: x }, x))),
              h('button', { style: theme.button, disabled: busy, onClick: () => run(async () => {
                await request('/api/mood/set', { body: { ownerId: owner, energy: moodEnergy } });
                await loadMood();
              }) }, '设精力'),
              h('button', { style: theme.button, disabled: busy, onClick: () => sendEvent({ action: 'sleep', event: '睡了一觉', reason: '面板手记' }) }, '记一次睡觉')),
            h('div', { style: theme.dim }, '清零：'),
            h('div', { style: theme.line }, catalog.filter((e) => Number(values[e.id] || 0) > 0).map((e) => h('button', { key: e.id, style: theme.button, disabled: busy, onClick: () => changeValue(e.id, 0) }, e.id)))),
          h('details', { style: theme.box }, h('summary', { style: { cursor: 'pointer', fontSize: '13px', fontWeight: 600 } }, '记一件事（手工补记）'),
            h('div', { style: { ...theme.line, marginTop: '8px' } },
              h('select', { style: narrow, value: moodEmotion, onChange: (e) => setMoodEmotion(e.target.value) }, catalog.map((e) => h('option', { key: e.id, value: e.id }, e.id))),
              h('select', { style: narrow, value: moodIntensity, onChange: (e) => setMoodIntensity(e.target.value) }, h('option', { value: 'small' }, '小事'), h('option', { value: 'big' }, '大事')),
              h('select', { style: narrow, value: moodCue, onChange: (e) => setMoodCue(e.target.value) }, h('option', { value: '' }, '（无场景）'), (data.cues || []).map((c) => h('option', { key: c, value: c }, c)))),
            h('input', { style: theme.entry, placeholder: '发生了什么（最好带原话）', value: moodEvent, onChange: (e) => setMoodEvent(e.target.value) }),
            h('input', { style: { ...theme.entry, marginTop: '6px' }, placeholder: '来由', value: moodReason, onChange: (e) => setMoodReason(e.target.value) }),
            h('div', { style: { ...theme.line, marginTop: '8px' } },
              h('button', { style: theme.button, disabled: busy, onClick: () => sendEvent({ action: 'event', emotion: moodEmotion, intensity: moodIntensity, cue: moodCue || null, event: moodEvent, reason: moodReason }) }, '记下'),
              h('button', { style: theme.button, disabled: busy, onClick: () => sendEvent({ action: 'coax', cue: '被哄', event: moodEvent, reason: moodReason }) }, '被哄/被解释'))),
          h('details', { style: theme.box }, h('summary', { style: { cursor: 'pointer', fontSize: '13px', fontWeight: 600 } }, '历史曲线（最近 ' + (data.history || []).length + ' 个快照）'),
            catalog.map((e) => {
              const points = (data.history || []).map((x) => Number((x.values || {})[e.id]) || 0);
              if (!points.length) return h('div', { key: e.id, style: theme.dim }, e.id + ' —');
              const W = 160;
              const H = 24;
              const coords = points
                .map((v, i) => `${(2 + (i / Math.max(1, points.length - 1)) * (W - 4)).toFixed(1)},${(H - 2 - (Math.max(0, Math.min(10, v)) / 10) * (H - 4)).toFixed(1)}`)
                .join(' ');
              return h('div', { key: e.id, style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                h('span', { style: { ...theme.dim, width: '36px', flex: '0 0 36px' } }, e.id),
                h('svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H }, h('polyline', { fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, points: coords })),
                h('span', { style: theme.dim }, Number(values[e.id] || 0).toFixed(1)));
            })),
        );
      }

      function writingPane() {
        if (!writing) return h('div', { style: theme.dim }, '加载中…');
        if (!writing.length) {
          return h('div', { style: theme.box },
            h('div', { style: theme.title }, '写作项目'),
            h('div', { style: theme.dim }, '还没有项目。在主会话里用 whale_write_critique 开始第一轮写作体检；数据落在 <dataDir>/writing/<项目名>/。'));
        }
        return h('div', { style: theme.box },
          h('div', { style: theme.title }, '写作项目（' + writing.length + '）'),
          writing.map((p) => h('div', { key: p.name, style: theme.line },
            h('div', { style: { fontWeight: 600 } }, p.name),
            h('div', { style: theme.dim },
              (p.critique
                ? '体检 ' + p.critique.rounds + ' 轮 · 最近第 ' + p.critique.latestRound + ' 轮 ' + p.critique.latestTotal + ' 个问题'
                : '还没体检（用 whale_write_critique）') +
              ' · ' +
              (p.style
                ? '文风档案（可选）：句长均值 ' + (p.style.sentenceMean ?? '—') + ' 字 · 对白 ' + Math.round((p.style.dialogueRatio || 0) * 100) + '% · ' + (p.style.person || '—')
                : '文风档案未学（可选）') +
              ' · ' +
              ([p.files.critiques ? 'critiques/' : null, p.files.ledger ? 'critiques/ledger.json' : null, p.files.progress ? 'critiques/progress.md' : null, p.files.styleJson ? 'style.json' : null, p.files.outline ? 'outline.md' : null, p.files.bible ? 'bible.md' : null, p.files.checkLog ? 'check.log' : null].filter(Boolean).join(' / ') || '—')))));
      }

      // 桌宠页签的状态（只在 tab === 'pet' 时读）
      const [petOn, setPetOn] = useState(() => petLocalGet(PET_KEYS.show, '0') === '1');
      const [petPack, setPetPack] = useState(() => petLocalGet(PET_KEYS.pack, 'example'));
      const [petSize, setPetSize] = useState(() => petLocalGet(PET_KEYS.size, 'medium'));
      const [petPackList, setPetPackList] = useState(PET_FALLBACK_LIST);
      const [petStatus, setPetStatus] = useState(null);
      const [petSession, setPetSession] = useState(petSessionId);
      const [petFollow, setPetFollow] = useState(() => petReadFollow());
      const [petSessionList, setPetSessionList] = useState([]);
      const [petDesktop, setPetDesktop] = useState(null);
      const [petDesktopBusy, setPetDesktopBusy] = useState(false);
      const [petDiag, setPetDiag] = useState(null);
      const [petPackBusy, setPetPackBusy] = useState('');
      const [petPackNote, setPetPackNote] = useState('');
      const [petPackErr, setPetPackErr] = useState('');

      function loadPetPackIndex() {
        return fetch(PET_BASE + '/packs/index.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((idx) => {
          if (idx && Array.isArray(idx.packs)) {
            const list = idx.packs.filter((p) => p && typeof p.id === 'string').map((p) => ({ id: p.id, name: p.name || p.id }));
            if (list.length) setPetPackList(list);
          }
        }).catch(() => {});
      }
      function loadPetPackDiag() {
        return request('/api/pet/packs').then((d) => { setPetDiag(d || null); }).catch((e) => {
          setPetDiag(null);
          setPetPackErr('读形象包诊断失败：' + String((e && e.message) || e));
        });
      }
      async function refreshPetPacks() {
        if (petPackBusy) return;
        setPetPackBusy('refresh');
        setPetPackErr('');
        setPetPackNote('');
        try {
          const d = await request('/api/pet/packs/refresh', { body: {} });
          setPetDiag(d || null);
          await loadPetPackIndex();
          setPetPackNote('已重新扫描形象包');
        } catch (e) {
          setPetPackErr('刷新形象包失败：' + String((e && e.message) || e));
        } finally {
          setPetPackBusy('');
        }
      }
      async function copyPetTemplate() {
        if (petPackBusy) return;
        setPetPackBusy('template');
        setPetPackErr('');
        setPetPackNote('');
        try {
          const r = await request('/api/pet/packs/template', { body: {} });
          const id = (r && r.id) || '';
          const dir = (r && r.dir) || '';
          setPetPackNote('已复制示例包：' + id + '，目录：' + dir + '。去改 pet.json 和里面的图片，改完点「刷新形象包」，再到「形态 / 皮肤」里选它。');
          await loadPetPackDiag();
          await loadPetPackIndex();
        } catch (e) {
          setPetPackErr('复制示例包失败：' + String((e && e.message) || e));
        } finally {
          setPetPackBusy('');
        }
      }
      async function openPetPackDir() {
        if (petPackBusy) return;
        setPetPackBusy('open');
        setPetPackErr('');
        setPetPackNote('');
        try {
          const r = await request('/api/pet/packs/open-dir', { body: {} });
          setPetPackNote('已打开目录：' + ((r && r.dir) || ''));
        } catch (e) {
          setPetPackErr('打开形象包目录失败：' + String((e && e.message) || e));
        } finally {
          setPetPackBusy('');
        }
      }
      useEffect(() => {
        if (tab !== 'pet') return undefined;
        const sync = () => {
          setPetOn(petLocalGet(PET_KEYS.show, '0') === '1');
          setPetPack(petLocalGet(PET_KEYS.pack, 'example'));
          setPetSize(petLocalGet(PET_KEYS.size, 'medium'));
          setPetFollow(petReadFollow());
        };
        sync();
        request('/api/sessions?limit=50').then((d) => {
          const list = d && Array.isArray(d.sessions) ? d.sessions.filter((s) => s && typeof s.id === 'string') : [];
          setPetSessionList(list);
        }).catch(() => {});
        setPetSession(petSessionId);
        const onSid = (v) => setPetSession(v);
        petSessionListeners.add(onSid);
        window.addEventListener('whale-toolkit-pet-change', sync);
        loadPetPackIndex();
        loadPetPackDiag();
        request('/pet/status').then((s) => setPetStatus(s || null)).catch(() => setPetStatus(null));
        request('/api/pet/desktop').then((s) => setPetDesktop(s || null)).catch(() => setPetDesktop(null));
        return () => {
          petSessionListeners.delete(onSid);
          window.removeEventListener('whale-toolkit-pet-change', sync);
        };
      }, [tab]);

      async function openPetDesktopWindow() {
        if (petDesktopBusy) return;
        setPetDesktopBusy(true);
        try {
          const server = (typeof location !== 'undefined' && location.origin) || '';
          const r = await request('/api/pet/desktop/open', { body: { sessionId: petFollowTarget(petFollow, petSession), server } });
          setPetDesktop(r || null);
          setError('');
        } catch (e) {
          setError('桌面桌宠启动失败：' + String((e && e.message) || e));
        } finally {
          setPetDesktopBusy(false);
        }
      }
      async function closePetDesktopWindow() {
        if (petDesktopBusy) return;
        setPetDesktopBusy(true);
        try {
          const r = await request('/api/pet/desktop/close', { body: {} });
          setPetDesktop(r ? { ...r, running: false } : null);
          setError('');
        } catch (e) {
          setError('关闭桌面桌宠失败：' + String((e && e.message) || e));
        } finally {
          setPetDesktopBusy(false);
        }
      }

      function petPane() {
        const chip = (on) => (on ? theme.chipOn : theme.chip);
        const list = petPackList.length ? petPackList : PET_FALLBACK_LIST;
        const statusText = !petStatus
          ? '数据流状态未知'
          : petStatus.enabled
            ? ('数据流：开 · 当前连着 ' + petStatus.clients + ' 个页面')
            : '数据流：桌宠模块没启动（去「功能」里把「桌宠」打开，或重启 DSH）';
        const diag = petDiag;
        const diagCounts = (diag && diag.counts) || {};
        const diagUserDir = (diag && diag.dirs && diag.dirs.user) || '';
        const validPacks = (diag && Array.isArray(diag.packs)) ? diag.packs : [];
        const packErrors = (diag && Array.isArray(diag.errors)) ? diag.errors : [];
        const packWarns = (diag && Array.isArray(diag.warnings)) ? diag.warnings : [];
        const diagNode = !diag
          ? h('div', { style: theme.dim }, '还没拿到形象包诊断（点「刷新形象包」）')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              h('div', { style: theme.dim }, '内置 ' + (diagCounts.builtin || 0) + ' 个 / 用户 ' + (diagCounts.user || 0) + ' 个 / 无效 ' + (diagCounts.invalid || 0) + ' 个'),
              validPacks.length === 0 && packErrors.length === 0 ? h('div', { style: theme.dim }, '还没有发现形象包') : null,
              validPacks.map((p) => h('div', { key: 'ok-' + p.source + '-' + p.id, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                h('div', {},
                  h('span', { style: theme.title }, (p.name || p.id) + '（' + p.id + '）'),
                  h('span', { style: theme.dim }, '  [' + (p.source === 'builtin' ? '内置' : '用户') + ' · 能用' + (p.overrides ? ' · 覆盖了同名内置包' : '') + ']')),
                packWarns.filter((w) => w.source === p.source && w.id === p.id).flatMap((w) => w.warnings || []).map((t, i) => h('div', { key: 'w-' + i, style: theme.dim }, '· ' + t)))),
              packErrors.map((e) => h('div', { key: 'bad-' + e.source + '-' + e.id, style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                h('div', {},
                  h('span', { style: theme.title }, e.id),
                  h('span', { style: theme.bad }, '  [' + (e.source === 'builtin' ? '内置' : '用户') + ' · 不行]')),
                (e.errors || []).map((t, i) => h('div', { key: 'e-' + i, style: theme.bad }, '· ' + t)))),
            );
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.line },
              h('span', { style: theme.title }, '桌宠（DSH 页面里的悬浮层）'),
              h('span', { style: theme.dim }, statusText)),
            h('div', { style: theme.line },
              h('button', {
                style: chip(petOn),
                onClick: () => { const next = !petOn; petLocalSet(PET_KEYS.show, next ? '1' : '0'); setPetOn(next); },
              }, petOn ? '隐藏桌宠' : '显示桌宠'),
              h('span', { style: theme.dim }, petOn ? '现在开着（点一下收起来）' : '默认关，点一下才出来；关了之后刷新也不会自己冒出来')),
            h('div', { style: theme.dim }, '跟随当前会话：' + (petSession ? petSession.slice(0, 8) + '…（+它的子代理）' : '未定位到当前会话（回到对话页自动连上）')),
            h('div', { style: theme.dim }, '只推当前对话页所在会话的思考 / 说话 / 工具调用，别的会话不显示。桌宠外面不挡点击；可以拖动（甩一下会带惯性摆动），单击逗一下、双击跳一下，悬停会抬头，右键弹出菜单。'),
          ),
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '桌宠显示哪个会话'),
            h('div', { style: theme.line },
              h('select', {
                style: { ...theme.entry, maxWidth: '420px' },
                value: petFollow,
                onChange: (e) => { const v = e && e.target ? e.target.value : ''; petWriteFollow(v); setPetFollow(v); },
              },
                h('option', { value: '' }, '跟随当前会话（' + (petSession ? petSession.slice(0, 8) + '…' : '未定位') + '）'),
                petSessionList.map((s) => h('option', { key: s.id, value: s.id }, petSessionLabel(s))))),
            h('div', { style: theme.dim }, petFollow ? ('只显示选中会话 ' + petFollow.slice(0, 8) + '…（+它的子代理）的思考/输出；当前页其它会话不显示。') : '默认跟随当前对话页所在会话；选中某个会话后，只显示那个会话（+它的子代理）的思考/输出。'),
            h('div', { style: theme.dim }, '切换会话会先清空气泡和说话状态再重连；最近会话列表来自 /api/sessions?limit=50。'),
          ),
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.line },
              h('span', { style: theme.title }, '桌面桌宠（独立窗口，显示在 DSH 外面）'),
              h('span', { style: theme.dim }, petDesktop && petDesktop.running ? ('窗口开着 · PID ' + petDesktop.pid) : '窗口没开')),
            h('div', { style: theme.line },
              h('button', { style: theme.button, disabled: petDesktopBusy, onClick: openPetDesktopWindow }, '显示桌面桌宠（窗口）'),
              h('button', { style: theme.button, disabled: petDesktopBusy, onClick: closePetDesktopWindow }, '关闭桌面桌宠')),
            h('div', { style: theme.dim }, '连的是当前这个 DSH（' + ((typeof location !== 'undefined' && location.origin) || '') + '），跟随当前会话' + (petSession ? ' ' + petSession.slice(0, 8) + '…' : '（先回对话页定位会话）') + '。窗口透明置顶、可拖动；右键有大小/置顶/退出，再点一次会关掉旧窗口重开。'),
          ),
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '形态 / 皮肤'),
            h('div', { style: theme.line }, list.map((p) => h('button', {
              key: p.id,
              style: chip(petPack === p.id),
              onClick: () => { petLocalSet(PET_KEYS.pack, p.id); setPetPack(p.id); },
            }, (petPack === p.id ? '● ' : '') + (p.name || p.id)))),
            h('div', { style: theme.dim }, '桌宠形态：表情随思考/说话/工具联动（每个形象包的表情不同）；思考泡、说话泡照常。'),
            h('div', { style: theme.line },
              h('span', { style: theme.dim }, '大小'),
              Object.keys(PET_SIZES).map((k) => h('button', {
                key: k,
                style: chip(petSize === k),
                onClick: () => { petLocalSet(PET_KEYS.size, k); setPetSize(k); },
              }, k === 'small' ? '小' : k === 'large' ? '大' : '中'))),
          ),
          h(
            'div',
            { style: theme.box },
            h('div', { style: theme.title }, '形象包（自己的形象）'),
            h('div', { style: theme.dim }, '把 pet.json + 透明底图片放到这个目录（一个包一个子目录）。放好之后点「刷新形象包」，再到上面「形态 / 皮肤」里选。'),
            h('div', { style: { ...theme.dim, wordBreak: 'break-all' } }, diagUserDir || '（还没拿到用户形象包目录，点「刷新形象包」或看下面的错误）'),
            diagNode,
            h('div', { style: theme.line },
              h('button', { style: theme.button, disabled: !!petPackBusy, onClick: refreshPetPacks }, petPackBusy === 'refresh' ? '刷新中…' : '刷新形象包'),
              h('button', { style: theme.button, disabled: !!petPackBusy, onClick: copyPetTemplate }, petPackBusy === 'template' ? '复制中…' : '复制示例包'),
              h('button', { style: theme.button, disabled: !!petPackBusy, onClick: openPetPackDir }, petPackBusy === 'open' ? '打开中…' : '打开形象包目录')),
            petPackNote ? h('div', { style: theme.dim }, petPackNote) : null,
            petPackErr ? h('div', { style: theme.bad }, petPackErr) : null,
          ),
        );
      }

      let body;
      if (tab === 'status') body = statusPane();
      else if (tab === 'features') body = featuresPane();
      else if (tab === 'persona') body = personaPane();
      else if (tab === 'memory') body = memoryPane();
      else if (tab === 'mood') body = moodPane();
      else if (tab === 'core') body = corePane();
      else if (tab === 'modules') body = modulesPane();
      else if (tab === 'settings') body = settingsPane();
      else if (tab === 'writing') body = writingPane();
      else if (tab === 'pet') body = petPane();
      else body = debugPane();

      return h(
        'div',
        { style: theme.wrap, 'data-gz-settings': '1' },
        h('div', { style: theme.line }, TABS.map(([key, label]) => h('button', { key, style: tab === key ? theme.chipOn : theme.chip, onClick: () => setTab(key) }, label))),
        error ? h('div', { style: theme.bad }, '错误：' + error) : null,
        note ? h('div', { style: theme.dim }, note) : null,
        body,
      );
    }

    /* ---------- 会话标题栏切卡器 ---------- */

    function PersonaSwitcher(props) {
      const sid = props && props.sessionId;
      const [cards, setCards] = useState([]);
      const [choice, setChoice] = useState('');
      const [busy, setBusy] = useState(false);
      const [draft, setDraft] = useState(null);
      const [error, setError] = useState('');
      const writing = useRef(false);

      const load = useCallback(async () => {
        if (!sid) return;
        try {
          const data = await request('/api/session-persona?sessionId=' + encodeURIComponent(sid));
          setCards(data.cards || []);
          setChoice(data.choice || '');
          setError('');
        } catch (e) {
          setError(String((e && e.message) || e));
        }
      }, [sid]);

      useEffect(() => {
        load();
      }, [load]);

      const onChange = useCallback(async (event) => {
        if (writing.current) return;
        writing.current = true;
        const value = event.target.value;
        setBusy(true);
        setError('');
        setDraft(value);
        try {
          await request('/api/persona/select', { body: { scope: 'session:' + sid, personaId: value } });
          setChoice(value);
          await load();
        } catch (err) {
          setError(String((err && err.message) || err));
        } finally {
          writing.current = false;
          setBusy(false);
          setDraft(null);
        }
      }, [sid, load]);

      if (!sid) return null;
      return h(
        'label',
        { className: 'gz-header-pick', title: error || '切换当前会话的人格核心（会话级，优先于工作区/默认核心）' },
        h('span', null, '人格核心'),
        h(
          'select',
          { value: draft !== null ? draft : choice, disabled: busy, onChange },
          h('option', { value: '' }, '跟随默认'),
          h('option', { value: 'none' }, '不用卡（none）'),
          cards.map((c) => h('option', { key: c.id, value: c.id }, c.name)),
        ),
        error ? h('span', { className: 'gz-pick-err', role: 'alert' }, error) : null,
      );
    }

    /* ---------- 并行会话：纯数据变换（导出 __parallel 供 node --test 单测） ---------- */

    function pText(value) {
      return value === null || value === undefined ? '' : String(value);
    }

    function pErrorText(error) {
      if (!error) return '未知错误';
      if (typeof error === 'string') return error;
      const code = error.code ? String(error.code) : '';
      const message = error.message ? String(error.message) : '';
      if (code && message) return code + ': ' + message;
      return message || code || String(error);
    }

    function pClip(text, max) {
      const s = String(text === null || text === undefined ? '' : text);
      const n = Number(max) > 0 ? Number(max) : 200;
      if (s.length <= n) return s;
      return s.slice(0, n - 1) + '…';
    }

    function pShortId(id) {
      const s = String(id || '');
      return s.length > 10 ? s.slice(0, 8) : s;
    }

    function pNormText(text) {
      return String(text === null || text === undefined ? '' : text).replace(/\s+/g, ' ').trim();
    }

    function pFormatClock(time) {
      const n = Number(time);
      if (!Number.isFinite(n) || n <= 0) return '';
      const d = new Date(n);
      const two = (x) => (x < 10 ? '0' + x : String(x));
      return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds());
    }

    /** 与 DSH 子代理目录一致的紧凑 token 数：950 / 1.2k / 123k / 1.5M。 */
    function pFormatTokens(value) {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) return '';
      if (n < 1000) return String(Math.round(n));
      const scaled = (x) => (x >= 100 ? String(Math.round(x)) : String(Math.round(x * 10) / 10));
      if (n < 1000000) return scaled(n / 1000) + 'k';
      return scaled(n / 1000000) + 'M';
    }

    /** 四个互不重叠的用量桶求和；一个有效字段都没有就返回 null。 */
    function pTokenTotal(usage) {
      if (!usage || typeof usage !== 'object') return null;
      const keys = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
      let sum = 0;
      let seen = 0;
      for (const key of keys) {
        const v = Number(usage[key]);
        if (usage[key] !== undefined && usage[key] !== null && Number.isFinite(v)) {
          sum += v;
          seen++;
        }
      }
      return seen === 0 ? null : sum;
    }

    /** subagentTiming 投影 → 毫秒（开着的这一轮算到 now，已关闭的算到 active.through）。 */
    function pDurationMs(timing, running, now) {
      if (!timing || typeof timing !== 'object') return null;
      const settled = Number(timing.settledMs);
      const base = Number.isFinite(settled) ? settled : 0;
      const active = timing.active;
      if (!active || typeof active !== 'object') return base;
      const since = Number(active.since);
      if (!Number.isFinite(since)) return base;
      const through = Number(active.through);
      const end = running ? now : (Number.isFinite(through) ? through : since);
      return base + Math.max(0, end - since);
    }

    function pFormatDuration(ms) {
      if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '';
      const total = Math.floor(Math.max(0, Number(ms)) / 1000);
      const s = total % 60;
      const m = Math.floor(total / 60) % 60;
      const h = Math.floor(total / 3600) % 24;
      const d = Math.floor(total / 86400);
      const two = (x) => (x < 10 ? '0' + x : String(x));
      if (d > 0) return d + 'd ' + h + 'h';
      if (h > 0) return h + 'h ' + two(m) + 'm';
      if (m > 0) return m + 'm ' + two(s) + 's';
      return s + 's';
    }

    /** 目录条目的显示名：可续聊/外部用 name，历史条目与一次性用 session id（同 DSH 目录）。 */
    function pEntryName(entry) {
      if (!entry) return '';
      if (entry.mode === 'continuable' || entry.mode === 'external') return pText(entry.name) || pText(entry.id);
      return pText(entry.id);
    }

    function pEntryMode(entry) {
      const mode = entry && entry.mode;
      return mode === 'continuable' || mode === 'one-shot' || mode === 'external' ? mode : 'unknown';
    }

    /** turnOutline 投影的最后一项 = 最近一轮的提问 / 回复预览。 */
    function pLastTurn(values) {
      const outline = values && Array.isArray(values.turnOutline) ? values.turnOutline : null;
      if (!outline || outline.length === 0) return null;
      const last = outline[outline.length - 1];
      if (!last || typeof last !== 'object') return null;
      return { turn: last.turn, prompt: pText(last.prompt), response: pText(last.response) };
    }

    function pTodos(values) {
      const todos = values && Array.isArray(values.todos) ? values.todos : null;
      if (!todos || todos.length === 0) return { total: 0, done: 0, current: '' };
      let done = 0;
      let current = '';
      for (const todo of todos) {
        const status = pText(todo && todo.status);
        if (status === 'completed') done++;
        else if (!current && (status === 'in_progress' || status === 'pending')) current = pText(todo && todo.content);
      }
      return { total: todos.length, done, current };
    }

    /** 从子代理会话往上爬到根会话（只认 origin=subagent 的 parentId）。 */
    function pRootOf(byId, id) {
      let cursor = id;
      const seen = new Set();
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const summary = byId && byId[cursor];
        if (!summary || summary.origin !== 'subagent' || !summary.parentId) break;
        cursor = summary.parentId;
      }
      return cursor || id;
    }

    /**
     * 列表快照 + 状态表 → 成员列表要显示的东西（lead 一行 + 所有后代行）。
     * 输入是 DSH 客户端 sessions.list 的 SessionListState 形状：{ byId, projectionsBySession }。
     */
    function pBuildView(input) {
      const opts = input || {};
      const list = opts.list || null;
      const byId = (list && list.byId) || {};
      const projections = (list && list.projectionsBySession) || {};
      const statuses = opts.statuses || null;
      const now = Number(opts.now) || Date.now();
      const requested = opts.rootId || '';
      const rootId = requested ? pRootOf(byId, requested) : '';
      const rows = [];
      const emptyCounts = { total: 0, running: 0, completed: 0, idle: 0, external: 0 };
      if (!rootId) return { rootId: '', lead: null, rows, counts: emptyCounts };

      const statusOf = (id) => (statuses && typeof statuses.get === 'function' ? statuses.get(id) : null);
      const valuesOf = (id) => (projections[id] && projections[id].values) || {};
      const summaryOf = (id) => byId[id] || null;

      const leadSummary = summaryOf(rootId);
      const leadStatus = statusOf(rootId);
      const leadValues = valuesOf(rootId);
      const leadRunning = !!((leadStatus && leadStatus.running === true) || (leadSummary && leadSummary.running === true));
      const leadUsage = (leadSummary && leadSummary.projectionValues && leadSummary.projectionValues.tokenUsage) || leadValues.tokenUsage;
      const leadTiming = (leadSummary && leadSummary.projectionValues && leadSummary.projectionValues.subagentTiming) || null;
      const lead = {
        id: rootId,
        title: pText(leadSummary && (leadSummary.title || leadSummary.displayTitle)) || rootId,
        running: leadRunning,
        tokens: pTokenTotal(leadUsage),
        durationMs: pDurationMs(leadTiming, leadRunning, now),
        lastTurn: pLastTurn(leadValues),
        todos: pTodos(leadValues),
      };

      const visited = new Set([rootId]);
      const walk = (parentId, depth) => {
        const parentValues = valuesOf(parentId);
        const catalog = Array.isArray(parentValues.subagentCatalog) ? parentValues.subagentCatalog : [];
        for (const entry of catalog) {
          if (!entry || !entry.id || visited.has(entry.id)) continue;
          visited.add(entry.id);
          const id = entry.id;
          const mode = pEntryMode(entry);
          const summary = summaryOf(id);
          const status = statusOf(id);
          const running = mode !== 'external' && !!((status && status.running === true) || (summary && summary.running === true));
          const summaryValues = (summary && summary.projectionValues) || {};
          const ownValues = valuesOf(id);
          const timing = summaryValues.subagentTiming || ownValues.subagentTiming || null;
          const usage = summaryValues.tokenUsage || ownValues.tokenUsage;
          const completed = !running && mode !== 'external' && !!(timing && timing.lastTurnCompleted === true);
          const label = pText(entry.label);
          const title = label || pText(summary && (summary.title || summary.displayTitle));
          rows.push({
            id,
            parentId,
            depth,
            name: pEntryName(entry),
            label,
            title,
            mode,
            running,
            completed,
            state: mode === 'external' ? 'external' : running ? 'running' : completed ? 'completed' : 'idle',
            tokens: pTokenTotal(usage),
            durationMs: pDurationMs(timing, running, now),
            lastTurn: pLastTurn(ownValues),
            todos: pTodos(ownValues),
            address: mode === 'external' ? null : { parentSessionId: parentId, childSessionId: id, mode },
            sendable: mode === 'continuable',
            createdAt: Number(entry.createdAt) || null,
          });
          walk(id, depth + 1);
        }
      };
      walk(rootId, 0);

      const counts = { total: rows.length, running: 0, completed: 0, idle: 0, external: 0 };
      for (const row of rows) {
        if (row.state === 'running') counts.running++;
        else if (row.state === 'completed') counts.completed++;
        else if (row.state === 'external') counts.external++;
        else counts.idle++;
      }
      return { rootId, lead, rows, counts };
    }

    /** 'lead' | 'all' | 子代理 id → 发送目标列表。一次性 / 外部 / 未知模式不能续聊。 */
    function pTargets(view, targetId) {
      const v = view || {};
      const rows = Array.isArray(v.rows) ? v.rows : [];
      const lead = v.lead || null;
      const mk = (row) => ({ key: row.id, kind: 'subagent', id: row.id, name: row.name, label: row.title, address: row.address });
      if (targetId === 'lead') {
        if (!lead) return [];
        return [{ key: 'lead', kind: 'lead', id: lead.id, name: 'Lead', label: lead.title || 'Lead', address: null }];
      }
      if (targetId === 'all') return rows.filter((r) => r.sendable).map(mk);
      const row = rows.find((r) => r.id === targetId);
      if (!row || !row.sendable) return [];
      return [mk(row)];
    }

    /** 文本里 @ 出来的名字（字母/数字/下划线/连字符/点/斜杠/中文）。 */
    function pMentionTokens(text) {
      const out = [];
      const re = /@([A-Za-z0-9_\-./\u4e00-\u9fff]+)/g;
      let match;
      while ((match = re.exec(String(text || ''))) !== null) {
        if (match[1]) out.push(match[1]);
      }
      return out;
    }

    /**
     * 决定这次发言发给谁：文本里带 @名字 就按 @ 走（@all / @全部 / @lead / @子代理名或描述），
     * 否则按下拉框选的目标（'lead' / 'all' / 子代理 id）走。
     * 返回 { targets, source: 'mention' | 'select', blocked: [不能续聊的名字] }。
     */
    function pResolveTargets(view, targetId, text) {
      const v = view || {};
      const rows = Array.isArray(v.rows) ? v.rows : [];
      const lead = v.lead || null;
      const tokens = pMentionTokens(text);
      if (tokens.length > 0) {
        const picked = new Map();
        const blocked = [];
        const leadTarget = () => (lead
          ? { key: 'lead', kind: 'lead', id: lead.id, name: 'Lead', label: lead.title || 'Lead', address: null }
          : null);
        for (const token of tokens) {
          const lower = token.toLowerCase();
          if (lower === 'all' || token === '全部' || token === '所有人') {
            for (const row of rows) {
              if (row.sendable) picked.set(row.id, { key: row.id, kind: 'subagent', id: row.id, name: row.name, label: row.title, address: row.address });
            }
            continue;
          }
          if (lower === 'lead') {
            const lt = leadTarget();
            if (lt) picked.set('lead', lt);
            continue;
          }
          let matched = false;
          for (const row of rows) {
            const names = [row.name, row.label, row.title, row.id].filter(Boolean).map((x) => String(x).toLowerCase());
            if (names.indexOf(lower) < 0) continue;
            matched = true;
            if (row.sendable) {
              picked.set(row.id, { key: row.id, kind: 'subagent', id: row.id, name: row.name, label: row.title, address: row.address });
            } else if (blocked.indexOf(token) < 0) {
              blocked.push(token);
            }
          }
          // 没对上任何成员（比如邮箱、代码里的 @）就当普通文字，按下拉框的目标发
          void matched;
        }
        if (picked.size > 0) return { targets: Array.from(picked.values()), source: 'mention', blocked };
        if (blocked.length > 0) return { targets: [], source: 'mention', blocked };
      }
      return { targets: pTargets(v, targetId), source: 'select', blocked: [] };
    }

    /** DSH 自带 subagent 侧栏资源地址：dsh-resource://subagentchat/session/<child>?parent=<parent>&mode=<mode>。 */
    function pChatAddress(address) {
      const query = new URLSearchParams({ parent: address.parentSessionId, mode: address.mode });
      return 'dsh-resource://subagentchat/session/' + encodeURIComponent(address.childSessionId) + '?' + query.toString();
    }

    /**
     * 往目标会话发一条文字。
     * 走 DSH 客户端 sessions.retain(address) 拿到带地址的 SessionFace，再调 session.prompt(content, mode)：
     * 对子代理地址，DSH 内部把它路由成 subagents.prompt(childSessionId, delivery, content)；对根会话就是 session.prompt。
     */
    async function pSendPrompt(sessions, target, text, mode) {
      if (!sessions || typeof sessions.retain !== 'function') throw new Error('拿不到 DSH sessions 服务');
      if (!target) throw new Error('没有发送目标');
      const ref = sessions.retain(target.address || target.id, { source: 'guizhouParallel' });
      try {
        if (ref && ref.ready) await ref.ready;
        const session = ref && ref.binding && ref.binding.session;
        if (!session || typeof session.prompt !== 'function') throw new Error('目标会话不可用');
        const result = await session.prompt([{ type: 'text', text: String(text ?? '') }], mode === 'steer' ? 'steer' : 'queue');
        if (!result || result.ok !== true) throw new Error(pErrorText(result && result.error) || '主机拒绝了这次发言');
        return true;
      } finally {
        try {
          if (ref && typeof ref.release === 'function') ref.release();
        } catch (e) {
          /* 释放失败不影响发送结果 */
        }
      }
    }

    /** 停下目标正在跑的一轮（子代理走 subagents.interruptByUser，根会话走 session.cancel）。 */
    async function pCancelSession(sessions, target) {
      if (!sessions || typeof sessions.retain !== 'function') throw new Error('拿不到 DSH sessions 服务');
      if (!target) throw new Error('没有停下目标');
      const ref = sessions.retain(target.address || target.id, { source: 'guizhouParallel' });
      try {
        if (ref && ref.ready) await ref.ready;
        const session = ref && ref.binding && ref.binding.session;
        if (!session || typeof session.cancel !== 'function') throw new Error('目标会话不可用');
        const result = await session.cancel();
        if (!result || result.ok !== true) throw new Error(pErrorText(result && result.error) || '主机拒绝了停止');
        return true;
      } finally {
        try {
          if (ref && typeof ref.release === 'function') ref.release();
        } catch (e) {
          /* ignore */
        }
      }
    }

    /** 0.2 编排任务板 → 扁平任务行。 */
    function pFlattenTasks(board) {
      const out = [];
      const orchs = board && Array.isArray(board.orchestrations) ? board.orchestrations : [];
      for (const orch of orchs) {
        if (!orch) continue;
        const tasks = Array.isArray(orch.tasks) ? orch.tasks : [];
        for (const task of tasks) {
          if (!task) continue;
          out.push({
            orchId: pText(orch.id),
            orchTitle: pText(orch.title),
            orchStatus: pText(orch.status),
            id: pText(task.id),
            title: pText(task.title),
            role: pText(task.role),
            status: pText(task.status) || 'todo',
            agent: pText(task.agent),
            assignee: pText(task.assignee),
          });
        }
      }
      return out;
    }

    /** 给某个子代理找它对应的编排任务（先按 agent 名，再按 assignee）。 */
    function pTaskForAgent(tasks, row) {
      if (!Array.isArray(tasks) || !row) return null;
      const names = [pText(row.name), pText(row.id), pText(row.label), pText(row.title)].filter(Boolean);
      for (const task of tasks) {
        if (task && task.agent && names.indexOf(task.agent) >= 0) return task;
      }
      for (const task of tasks) {
        if (task && task.assignee && names.indexOf(task.assignee) >= 0) return task;
      }
      for (const task of tasks) {
        if (!task || !task.agent) continue;
        for (const name of names) {
          if (name && (task.agent === name || task.agent.slice(-(name.length + 1)) === '/' + name)) return task;
        }
      }
      return null;
    }

    /* ---------- 并行会话：把会话日志事件变成群聊消息流 ---------- */

    /** 消息 content 块数组 → 纯文本（只取 text 块；没有文字时给个占位）。 */
    function pTextOfContent(content) {
      if (!Array.isArray(content)) return typeof content === 'string' ? content : '';
      const parts = [];
      let other = 0;
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && block.text) parts.push(String(block.text));
        else if (block.type === 'image') other++;
      }
      if (parts.length > 0) return parts.join('\n');
      return other > 0 ? '[图片]' : '';
    }

    function pStripAgentPrefix(text) {
      return String(text || '').replace(/^Agent\s+\S+\s+sent a message:\s*/, '');
    }

    function pAvatarClass(id) {
      const s = String(id || '');
      let hash = 0;
      for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) % 1000003;
      return 'gz-pc-av' + (hash % 6);
    }

    /**
     * 一个成员（根会话或子代理）的事件窗口 → 群聊条目。
     * entries 是 DSH 客户端 SessionBinding.eventSource.getSnapshot().entries：
     *   { type: 'event', event: SessionEvent } 或 { type: 'transient', event: AssistantLiveChunkEvent }。
     * 只认：user/message（source.kind = user / agent-message / subagent-settled）、assistant/message、
     * tool/call、出错的 tool/result、非正常结束的 turn/end、正在流式输出的 assistant/live-chunk。
     * 插件注入类的 user/message（其它 source.kind）与 reasoning 块不进流。
     */
    function pExtractItems(member, ctx) {
      const out = [];
      if (!member) return out;
      const entries = Array.isArray(member.entries) ? member.entries : [];
      const names = (ctx && ctx.names) || {};
      const leadId = (ctx && ctx.leadId) || '';
      const memberId = pText(member.id);
      const speaker = member.kind === 'lead' ? 'Lead' : (pText(member.name) || memberId);
      const isChild = member.kind !== 'lead';
      const targetMeta = isChild ? ('→ ' + speaker) : '';
      let liveText = '';
      let liveTool = '';
      let liveTime = 0;
      let liveSeq = 0;
      for (const entry of entries) {
        if (!entry || !entry.event) continue;
        const ev = entry.event;
        const time = Number(ev.time) || 0;
        const seq = Number(ev.seq) || 0;
        if (entry.type === 'transient') {
          if (ev.type === 'assistant/live-chunk') {
            const chunk = ev.data && ev.data.chunk;
            if (chunk && chunk.type === 'text-delta' && chunk.text) {
              liveText += String(chunk.text);
              liveTime = time || liveTime;
              liveSeq = seq || liveSeq;
            } else if (chunk && chunk.type === 'tool-call-delta' && chunk.name) {
              liveTool = String(chunk.name);
              liveTime = time || liveTime;
            }
          }
          continue;
        }
        const data = ev.data || {};
        if (ev.type === 'user/message') {
          const src = (data.source && data.source.kind) || '';
          const raw = pTextOfContent(data.content);
          if (src === 'user') {
            if (raw) {
              out.push({
                key: memberId + ':u:' + seq, kind: 'user', time, seq,
                speaker: '用户', speakerId: leadId, memberId, memberName: speaker,
                text: pClip(raw, 2000), meta: targetMeta, tone: 'user',
              });
            }
          } else if (src === 'agent-message') {
            const from = pText(data.source && data.source.senderSessionId);
            const fromName = names[from] || (from === leadId ? 'Lead' : (from ? ('子代理 ' + pShortId(from)) : '代理'));
            const body = pStripAgentPrefix(raw);
            out.push({
              key: memberId + ':a:' + seq, kind: 'agent', time, seq,
              speaker: fromName, speakerId: from, memberId, memberName: speaker,
              text: pClip(body || '（空消息）', 2000), meta: targetMeta, tone: 'member',
            });
          } else if (src === 'subagent-settled') {
            const summary = pText(data.source && data.source.summary) || pClip(raw, 200);
            const from = pText(data.source && data.source.senderSessionId);
            const fromName = names[from] || (from ? ('子代理 ' + pShortId(from)) : '子代理');
            if (summary) {
              out.push({
                key: memberId + ':s:' + seq, kind: 'system', time, seq,
                speaker: '系统', speakerId: '', memberId, memberName: speaker,
                text: '子代理 ' + fromName + ' 结束了：' + summary, meta: '', tone: 'dim',
              });
            }
          }
          continue;
        }
        if (ev.type === 'assistant/message') {
          const msg = data.message || {};
          const text = pTextOfContent(msg.content);
          if (!text) continue;
          out.push({
            key: memberId + ':m:' + seq, kind: 'assistant', time, seq,
            speaker, speakerId: memberId, memberId, memberName: speaker,
            text: pClip(text, 4000), meta: '', tone: 'member', interrupted: data.interrupted === true,
          });
          continue;
        }
        if (ev.type === 'tool/call') {
          const name = pText(data.name) || '工具';
          const args = pClip(pText(data.arguments).replace(/\s+/g, ' ').trim(), 140);
          out.push({
            key: memberId + ':t:' + seq, kind: 'progress', time, seq,
            speaker, speakerId: memberId, memberId, memberName: speaker,
            text: '调用工具 ' + name + (args ? '：' + args : ''), meta: '', tone: 'dim',
          });
          continue;
        }
        if (ev.type === 'tool/result') {
          const err = data.error || (data.message && data.message.isError === true ? { reason: '工具返回错误' } : null);
          if (!err) continue;
          const why = pText(err.reason) || pText(err.code) || pText(err.name) || '失败';
          out.push({
            key: memberId + ':e:' + seq, kind: 'progress', time, seq,
            speaker, speakerId: memberId, memberId, memberName: speaker,
            text: '工具出错：' + why, meta: '', tone: 'error',
          });
          continue;
        }
        if (ev.type === 'turn/end') {
          const reason = data.reason || {};
          const kind = pText(reason.kind);
          let text = '';
          if (kind === 'error') text = '这一轮出错：' + (pText(reason.error && reason.error.message) || pText(reason.error && reason.error.code) || '未知错误');
          else if (kind === 'aborted') text = '这一轮被中止' + (pText(reason.reason && reason.reason.kind) ? '（' + pText(reason.reason.kind) + '）' : '');
          else if (kind === 'interrupted') text = '这一轮被打断';
          else if (kind === 'max-tokens') text = '这一轮达到输出上限';
          else if (kind === 'blocked') text = '这一轮被拦下';
          if (text) {
            out.push({
              key: memberId + ':x:' + seq, kind: 'system', time, seq,
              speaker: '系统', speakerId: '', memberId, memberName: speaker,
              text: (isChild ? (speaker + '：') : 'Lead：') + text, meta: '', tone: kind === 'error' ? 'error' : 'dim',
            });
          }
          continue;
        }
      }
      if (liveText.trim() || liveTool) {
        const text = liveText.trim() ? ('正在输出：' + pClip(liveText.trim(), 800)) : ('正在调用工具 ' + liveTool + '…');
        out.push({
          key: memberId + ':live', kind: 'streaming', time: liveTime || Date.now(), seq: liveSeq || 0,
          speaker, speakerId: memberId, memberId, memberName: speaker, text, meta: '', tone: 'dim',
        });
      }
      return out;
    }

    /**
     * 群聊消息流 = 所有成员的日志事件 + 本地发言回显（失败为 error）+ 任务板状态变化（任务板事件）。
     * localItems：{ key, kind: 'user' | 'error', text, time, targets: [sessionId], label }
     * 本地发言回显如果对端会话日志里已经出现同样的 user/message（同目标、同文本、十秒级时间窗），就收起回显，只留日志里那条。
     */
    function pBuildStream(input) {
      const opts = input || {};
      const members = Array.isArray(opts.members) ? opts.members : [];
      const localItems = Array.isArray(opts.localItems) ? opts.localItems : [];
      const boardEvents = Array.isArray(opts.boardEvents) ? opts.boardEvents : [];
      const names = {};
      let leadId = '';
      for (const m of members) {
        if (!m || !m.id) continue;
        if (m.kind === 'lead') {
          leadId = m.id;
          names[m.id] = 'Lead';
        } else {
          names[m.id] = pText(m.name) || pText(m.id);
        }
      }
      const items = [];
      for (const m of members) {
        if (!m || !m.id) continue;
        const extracted = pExtractItems(m, { names, leadId });
        for (const it of extracted) items.push(it);
      }
      for (const ev of boardEvents) {
        if (!ev || !ev.text) continue;
        items.push({
          key: ev.key || ('b:' + (ev.time || 0) + ':' + pClip(ev.text, 16)),
          kind: 'system', time: Number(ev.time) || 0, seq: 0,
          speaker: '任务板', speakerId: '', memberId: '', memberName: '',
          text: String(ev.text), meta: '', tone: ev.tone === 'error' ? 'error' : 'dim',
        });
      }
      const realUsers = items.filter((it) => it.kind === 'user');
      const claimed = new Set();
      for (const loc of localItems) {
        if (!loc || !loc.text) continue;
        const base = {
          key: loc.key || ('local:' + (loc.time || 0) + ':' + String(loc.text).slice(0, 12)),
          time: Number(loc.time) || 0, seq: 0, speakerId: '', memberId: '', memberName: '',
          meta: loc.label ? ('→ ' + loc.label) : '', local: true,
        };
        if (loc.kind === 'error') {
          items.push({ ...base, kind: 'error', speaker: '发送失败', text: String(loc.text), tone: 'error' });
          continue;
        }
        const norm = pNormText(loc.text);
        const targets = Array.isArray(loc.targets) ? loc.targets : [];
        const hit = realUsers.find((it) => !claimed.has(it.key)
          && targets.indexOf(it.memberId) >= 0
          && pNormText(it.text) === norm
          && Math.abs((Number(it.time) || 0) - (Number(loc.time) || 0)) <= 600000);
        if (hit) {
          claimed.add(hit.key);
          continue;
        }
        items.push({ ...base, kind: 'user', speaker: '我', text: String(loc.text), tone: 'user' });
      }
      items.sort((a, b) => (a.time - b.time)
        || ((a.seq || 0) - (b.seq || 0))
        || (String(a.key) < String(b.key) ? -1 : String(a.key) > String(b.key) ? 1 : 0));
      return items;
    }

    /**
     * 两次任务板快照对比 → 系统消息（只报告变化，不造事件）：
     * 新协作任务 / 协作任务状态变化 / 新任务 / 任务状态变化 / 任务改派 / 新审查问题。
     * prev 为 null 时只当基线，不产生消息。
     */
    function pDiffBoards(prev, next, at) {
      const out = [];
      if (!prev) return out;
      if (next && next.available === false) return out;
      const time = Number(at) || Date.now();
      let serial = 0;
      const emit = (text, tone) => {
        serial++;
        out.push({ key: 'b:' + time + ':' + serial, kind: 'system', time, text, tone: tone || 'dim' });
      };
      const nextOrchs = next && Array.isArray(next.orchestrations) ? next.orchestrations : [];
      const prevOrchs = prev && Array.isArray(prev.orchestrations) ? prev.orchestrations : [];
      const prevById = {};
      for (const o of prevOrchs) if (o && o.id) prevById[String(o.id)] = o;
      const seen = new Set();
      for (const orch of nextOrchs) {
        if (!orch || !orch.id) continue;
        const oid = String(orch.id);
        seen.add(oid);
        const before = prevById[oid];
        const title = pText(orch.title) || oid;
        if (!before) {
          emit('任务板：新建协作任务「' + title + '」（' + pText(orch.status) + '）');
          continue;
        }
        if (pText(before.status) !== pText(orch.status)) {
          emit('协作任务「' + title + '」：' + pText(before.status) + ' → ' + pText(orch.status));
        }
        const prevTasks = {};
        for (const t of Array.isArray(before.tasks) ? before.tasks : []) if (t && t.id) prevTasks[String(t.id)] = t;
        const prevFindings = {};
        for (const f of Array.isArray(before.findings) ? before.findings : []) if (f && f.id) prevFindings[String(f.id)] = f;
        for (const task of Array.isArray(orch.tasks) ? orch.tasks : []) {
          if (!task || !task.id) continue;
          const tid = String(task.id);
          const tTitle = pText(task.title) || tid;
          const old = prevTasks[tid];
          if (!old) {
            emit('任务板：新任务 ' + tid + '「' + tTitle + '」（' + (pText(task.role) || '?') + '，' + pText(task.status) + '）');
            continue;
          }
          if (pText(old.status) !== pText(task.status)) {
            emit('任务 ' + tid + '「' + tTitle + '」：' + pText(old.status) + ' → ' + pText(task.status));
          }
          if (pText(old.agent) !== pText(task.agent) && pText(task.agent)) {
            emit('任务 ' + tid + ' 派给 ' + pText(task.agent));
          }
        }
        for (const finding of Array.isArray(orch.findings) ? orch.findings : []) {
          if (!finding || !finding.id) continue;
          const fid = String(finding.id);
          if (prevFindings[fid]) continue;
          const sev = pText(finding.severity) || 'finding';
          const msg = pText(finding.message);
          if (msg) emit('审查问题（' + sev + '）' + (finding.taskId ? '· ' + pText(finding.taskId) : '') + '：' + msg, 'error');
        }
      }
      for (const o of prevOrchs) {
        if (o && o.id && !seen.has(String(o.id))) {
          emit('协作任务「' + (pText(o.title) || String(o.id)) + '」不在任务板列表里了');
        }
      }
      return out;
    }

    const PARALLEL_TEST_API = {
      formatTokens: pFormatTokens,
      tokenTotal: pTokenTotal,
      durationMs: pDurationMs,
      formatDuration: pFormatDuration,
      entryName: pEntryName,
      entryMode: pEntryMode,
      lastTurn: pLastTurn,
      todos: pTodos,
      rootOf: pRootOf,
      buildView: pBuildView,
      targets: pTargets,
      mentionTokens: pMentionTokens,
      resolveTargets: pResolveTargets,
      chatAddress: pChatAddress,
      sendPrompt: pSendPrompt,
      cancelSession: pCancelSession,
      flattenTasks: pFlattenTasks,
      taskForAgent: pTaskForAgent,
      textOfContent: pTextOfContent,
      stripAgentPrefix: pStripAgentPrefix,
      extractItems: pExtractItems,
      buildStream: pBuildStream,
      diffBoards: pDiffBoards,
      formatClock: pFormatClock,
      avatarClass: pAvatarClass,
      errorText: pErrorText,
    };

    /* ---------- 并行会话：群聊窗口样式 ---------- */

    const parallelCSS =
      '.gz-parallel-trigger{display:inline-flex;align-items:center;gap:6px;margin-right:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;padding:4px 9px;font-size:12px;font-family:inherit;cursor:pointer;white-space:nowrap}' +
      '.gz-parallel-trigger:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}' +
      '.gz-parallel-dot{width:8px;height:8px;border-radius:50%;flex:0 0 8px;display:inline-block;background:var(--dsw-alias-label-tertiary);opacity:.55}' +
      '.gz-parallel-dot-on{background:var(--dsw-alias-label-primary);opacity:1;box-shadow:0 0 0 3px rgba(127,127,127,.28)}' +
      '.gz-parallel-dot-done{background:var(--dsw-alias-label-secondary);opacity:.9}' +
      '.gz-parallel-dim{font-size:12px;color:var(--dsw-alias-label-tertiary)}' +
      '.gz-parallel-bad{color:var(--dsw-alias-state-error-primary)}' +
      '.gz-parallel-btn{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:7px;padding:3px 8px;font-size:12px;font-family:inherit;cursor:pointer;white-space:nowrap}' +
      '.gz-parallel-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}' +
      '.gz-parallel-btn:disabled{opacity:.5;cursor:default}' +
      '.gz-parallel-overlay{position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(0,0,0,.4);box-sizing:border-box}' +
      '.gz-parallel-window{width:min(1040px,96vw);height:min(88vh,920px);display:flex;flex-direction:column;border-radius:14px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);box-shadow:0 18px 60px rgba(0,0,0,.35);box-sizing:border-box;font-size:13px;line-height:1.5;overflow:hidden}' +
      '.gz-parallel-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l2)}' +
      '.gz-parallel-title{font-size:15px;font-weight:600}' +
      '.gz-parallel-members{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:8px 14px;border-bottom:1px solid var(--dsw-alias-border-l2);max-height:96px;overflow:auto}' +
      '.gz-parallel-chip{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:3px 8px;font-size:12px;white-space:nowrap;color:var(--dsw-alias-label-primary)}' +
      '.gz-parallel-chip-on{border-color:var(--dsw-alias-label-primary)}' +
      '.gz-parallel-chip-body{cursor:pointer}' +
      '.gz-parallel-chip .gz-parallel-btn{padding:1px 6px;border-radius:6px;font-size:11px}' +
      '.gz-parallel-stream{flex:1;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:8px;padding:12px 16px}' +
      '.gz-parallel-empty{color:var(--dsw-alias-label-tertiary);font-size:13px;margin:auto;text-align:center;padding:20px;line-height:1.7}' +
      '.gz-parallel-compose{border-top:1px solid var(--dsw-alias-border-l2);padding:10px 14px;display:flex;flex-direction:column;gap:8px}' +
      '.gz-parallel-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}' +
      '.gz-parallel-select{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;padding:4px 6px;font-size:12px;font-family:inherit;max-width:320px}' +
      '.gz-parallel-textarea{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;padding:8px 10px;font-size:13px;font-family:inherit;line-height:1.5;width:100%;box-sizing:border-box;resize:vertical;min-height:56px}' +
      '.gz-parallel-send{padding:5px 14px}' +
      '.gz-parallel-ok{font-size:12px;color:var(--dsw-alias-label-secondary)}' +
      '.gz-pc-msg{display:flex;flex-direction:column;gap:2px;max-width:86%;align-self:flex-start;min-width:0}' +
      '.gz-pc-msg-user{align-self:flex-end;align-items:flex-end}' +
      '.gz-pc-head{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-tertiary);flex-wrap:wrap}' +
      '.gz-pc-msg-user .gz-pc-head{flex-direction:row-reverse}' +
      '.gz-pc-who{font-weight:600;color:var(--dsw-alias-label-secondary)}' +
      '.gz-pc-meta{font-size:11px;color:var(--dsw-alias-label-tertiary)}' +
      '.gz-pc-bubble{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:7px 10px;font-size:13px;line-height:1.55;white-space:pre-wrap;word-break:break-word;background:transparent}' +
      '.gz-pc-msg-user .gz-pc-bubble{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}' +
      '.gz-pc-line{display:flex;gap:6px;align-items:baseline;font-size:12px;color:var(--dsw-alias-label-tertiary);padding:1px 2px;white-space:pre-wrap;word-break:break-word}' +
      '.gz-pc-line .gz-pc-text{min-width:0;word-break:break-word}' +
      '.gz-pc-av{width:8px;height:8px;border-radius:50%;flex:0 0 8px;display:inline-block;background:var(--dsw-alias-label-tertiary)}' +
      '.gz-pc-av0{background:#5b8def}.gz-pc-av1{background:#e0703a}.gz-pc-av2{background:#3fa36b}.gz-pc-av3{background:#b06ad6}.gz-pc-av4{background:#d0a215}.gz-pc-av5{background:#2a9d9f}' +
      '.gz-pc-time{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;font-variant-numeric:tabular-nums}' +
      '.gz-pc-progress-name{white-space:nowrap;color:var(--dsw-alias-label-secondary)}';

    try {
      if (typeof document !== 'undefined') {
        const marker = 'guizhou-rewrite/parallel.css';
        if (!document.querySelector('style[data-gz-css="' + marker + '"]')) {
          const tag = document.createElement('style');
          tag.dataset.gzCss = marker;
          tag.textContent = parallelCSS;
          document.head.appendChild(tag);
        }
      }
    } catch (e) {
      /* 注入样式失败只影响外观 */
    }

    /* ---------- 并行会话：群聊窗口组件 ---------- */

    /** 订阅外部快照（sessions.list / uiSession.sessionStatus）；老 React 退回 useState+useEffect。 */
    function pUseStore(subscribe, getSnapshot) {
      if (typeof React.useSyncExternalStore === 'function') return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
      const [value, setValue] = useState(getSnapshot);
      useEffect(() => subscribe(() => setValue(getSnapshot())), [subscribe, getSnapshot]);
      return value;
    }

    function ParallelSessions(props) {
      const ctxSvc = (props && props.gzParallel) || {};
      const sessions = ctxSvc.sessions || null;
      const uiSession = ctxSvc.uiSession || null;
      const rootRequested = props && props.sessionId;

      const [open, setOpen] = useState(false);
      const [now, setNow] = useState(() => Date.now());
      const [targetId, setTargetId] = useState('lead');
      const [sendMode, setSendMode] = useState('queue');
      const [draft, setDraft] = useState('');
      const [busy, setBusy] = useState(false);
      const [notice, setNotice] = useState(null);
      const [board, setBoard] = useState(null);
      const [boardError, setBoardError] = useState('');
      const [boardEvents, setBoardEvents] = useState([]);
      const [localItems, setLocalItems] = useState([]);
      const [bump, setBump] = useState(0);
      const [retainedVersion, setRetainedVersion] = useState(0);
      const textareaRef = useRef(null);
      const streamRef = useRef(null);
      const stickRef = useRef(true);
      const bumpTimerRef = useRef(null);
      const retainedRef = useRef(new Map());
      const boardPrevRef = useRef(null);
      const lastRootRef = useRef(rootRequested);
      const localSeqRef = useRef(1);

      // 切到别的会话 / 子会话时收起并清空窗口内的本地记录，避免把话发错对象。
      useEffect(() => {
        if (lastRootRef.current === rootRequested) return;
        lastRootRef.current = rootRequested;
        setOpen(false);
        setDraft('');
        setNotice(null);
        setTargetId('lead');
        setBoard(null);
        setBoardError('');
        setBoardEvents([]);
        setLocalItems([]);
        boardPrevRef.current = null;
      }, [rootRequested]);

      const listStore = sessions && sessions.list ? sessions.list : null;
      const listSubscribe = useCallback((cb) => {
        if (!listStore || typeof listStore.subscribe !== 'function') return () => {};
        return listStore.subscribe(cb);
      }, [listStore]);
      const listSnapshot = useCallback(
        () => (listStore && typeof listStore.getSnapshot === 'function' ? listStore.getSnapshot() : null),
        [listStore],
      );
      const list = pUseStore(listSubscribe, listSnapshot);

      const statusStore = uiSession && uiSession.sessionStatus ? uiSession.sessionStatus : null;
      const statusSubscribe = useCallback((cb) => {
        if (!statusStore || typeof statusStore.subscribe !== 'function') return () => {};
        return statusStore.subscribe(cb);
      }, [statusStore]);
      const statusSnapshot = useCallback(
        () => (statusStore && typeof statusStore.getSnapshot === 'function' ? statusStore.getSnapshot() : null),
        [statusStore],
      );
      const statuses = pUseStore(statusSubscribe, statusSnapshot);

      const view = useMemo(() => pBuildView({ rootId: rootRequested, list, statuses, now }), [rootRequested, list, statuses, now]);

      const sendableRows = view.rows.filter((r) => r.sendable);
      const targetKnown = targetId === 'lead'
        || (targetId === 'all' && sendableRows.length > 0)
        || view.rows.some((r) => r.id === targetId && r.sendable);
      const activeTarget = targetKnown ? targetId : 'lead';

      // 面板开着时每秒走一次表，用来刷新耗时。
      useEffect(() => {
        if (!open) return undefined;
        setNow(Date.now());
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
      }, [open]);

      // Esc 收起（发送中不打断）。
      useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined;
        const onKey = (event) => {
          if (event.key === 'Escape' && !busy) setOpen(false);
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [open, busy]);

      // 打开/列表变化时，把根会话和每个能看到的后代的投影读一遍（已 ready 的会直接跳过）。
      useEffect(() => {
        if (!open || !sessions || typeof sessions.refreshProjections !== 'function' || !view.rootId) return;
        const ids = [view.rootId];
        for (const row of view.rows) ids.push(row.id);
        for (const id of ids) {
          try {
            const pending = sessions.refreshProjections(id);
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
          } catch (e) {
            /* 单个会话读投影失败不影响面板 */
          }
        }
      }, [open, sessions, list, view.rootId]);

      // 面板开着时保留（retain）根会话和所有本地子代理会话：这样能拿到它们绑定上的 eventSource（日志事件窗口）持续更新。
      useEffect(() => {
        if (!open || !sessions || typeof sessions.retain !== 'function' || !list) return undefined;
        const held = retainedRef.current;
        const wanted = new Map();
        if (view.rootId) wanted.set('lead', { key: 'lead', id: view.rootId, target: view.rootId });
        for (const row of view.rows) {
          if (row.address) wanted.set(row.id, { key: JSON.stringify(row.address), id: row.id, target: row.address });
        }
        let changed = false;
        for (const [id, entry] of Array.from(held.entries())) {
          const next = wanted.get(id);
          if (!next || entry.key !== next.key) {
            try { entry.ref.release(); } catch (e) { /* ignore */ }
            held.delete(id);
            changed = true;
          }
        }
        for (const [id, want] of wanted) {
          if (held.has(id)) continue;
          try {
            const ref = sessions.retain(want.target, { source: 'guizhouParallel' });
            if (ref && ref.ready && typeof ref.ready.catch === 'function') ref.ready.catch(() => {});
            held.set(id, { key: want.key, ref });
            changed = true;
          } catch (e) {
            /* 某个会话 retain 失败就只靠投影和列表数据 */
          }
        }
        if (changed) setRetainedVersion((v) => (v + 1) % 1000000);
        return undefined;
      }, [open, sessions, list, view.rootId]);

      // 订阅每个已 retain 会话的 eventSource（绑定上的日志事件窗口）；事件到来时合并刷新（120ms 合并一次）。
      useEffect(() => {
        if (!open) return undefined;
        const offs = [];
        const poke = () => {
          if (bumpTimerRef.current !== null) return;
          bumpTimerRef.current = setTimeout(() => {
            bumpTimerRef.current = null;
            setBump((x) => (x + 1) % 1000000);
          }, 120);
        };
        for (const entry of retainedRef.current.values()) {
          try {
            const binding = entry.ref.binding;
            const es = binding && binding.eventSource;
            if (es && typeof es.subscribe === 'function') {
              const off = es.subscribe(poke);
              if (typeof off === 'function') offs.push(off);
            }
          } catch (e) {
            /* ignore */
          }
        }
        return () => {
          for (const off of offs) {
            try { off(); } catch (e) { /* ignore */ }
          }
          if (bumpTimerRef.current !== null) {
            clearTimeout(bumpTimerRef.current);
            bumpTimerRef.current = null;
          }
        };
      }, [open, sessions, list, retainedVersion]);

      // 收起重来 / 卸载时放掉所有 retain。
      useEffect(() => {
        if (!open) return undefined;
        return () => {
          for (const entry of Array.from(retainedRef.current.values())) {
            try { entry.ref.release(); } catch (e) { /* ignore */ }
          }
          retainedRef.current.clear();
        };
      }, [open]);

      // 编排任务板：插件 host 路由（读不到就算了）；两次快照的差异变成系统消息。
      useEffect(() => {
        if (!open || !view.rootId) return undefined;
        let alive = true;
        const loadBoard = () => {
          request('/api/parallel/tasks?sessionId=' + encodeURIComponent(view.rootId))
            .then((data) => {
              if (!alive) return;
              const prev = boardPrevRef.current;
              const changes = pDiffBoards(prev, data, Date.now());
              boardPrevRef.current = data;
              setBoard(data);
              setBoardError('');
              if (changes.length > 0) setBoardEvents((list) => list.concat(changes).slice(-120));
            })
            .catch((error) => {
              if (!alive) return;
              boardPrevRef.current = null;
              setBoard(null);
              setBoardError(String((error && error.message) || error));
            });
        };
        loadBoard();
        const timer = setInterval(loadBoard, 4000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [open, view.rootId]);

      // 每个成员的日志事件窗口 → 成员描述（给 pBuildStream 用）。
      const members = useMemo(() => {
        const held = retainedRef.current;
        const out = [];
        const readEntries = (id) => {
          const entry = held.get(id);
          if (!entry) return { entries: [], hasMore: false };
          try {
            const snap = entry.ref.binding.eventSource.getSnapshot();
            return { entries: Array.isArray(snap.entries) ? snap.entries : [], hasMore: !!snap.hasMore };
          } catch (e) {
            return { entries: [], hasMore: false };
          }
        };
        if (view.lead) {
          const got = readEntries('lead');
          out.push({ id: view.lead.id, kind: 'lead', name: 'Lead', label: view.lead.title, entries: got.entries, hasMore: got.hasMore });
        }
        for (const row of view.rows) {
          const got = readEntries(row.id);
          out.push({ id: row.id, kind: 'subagent', name: row.name, label: row.title, entries: got.entries, hasMore: got.hasMore });
        }
        return out;
      }, [view, list, retainedVersion, bump]);

      const stream = useMemo(
        () => pBuildStream({ members, localItems, boardEvents }),
        [members, localItems, boardEvents],
      );
      const anyHasMore = members.some((m) => m.hasMore);

      // 新消息进来时贴底（只有用户本来就在底部时才自动滚）。
      useEffect(() => {
        if (!open) return;
        const el = streamRef.current;
        if (el && stickRef.current) el.scrollTop = el.scrollHeight;
      }, [open, stream, retainedVersion]);

      const refresh = useCallback(() => {
        setNow(Date.now());
        if (!sessions) return;
        try {
          if (typeof sessions.refresh === 'function') {
            const pending = sessions.refresh();
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
          }
        } catch (e) { /* ignore */ }
        if (typeof sessions.refreshProjections === 'function') {
          const ids = [view.rootId].concat(view.rows.map((r) => r.id)).filter(Boolean);
          for (const id of ids) {
            try {
              const pending = sessions.refreshProjections(id);
              if (pending && typeof pending.catch === 'function') pending.catch(() => {});
            } catch (e) { /* ignore */ }
          }
        }
        setNotice({ bad: false, text: '已请求刷新' });
      }, [sessions, view]);

      const loadOlder = useCallback(() => {
        let asked = 0;
        for (const entry of retainedRef.current.values()) {
          try {
            const binding = entry.ref.binding;
            const snap = binding.eventSource.getSnapshot();
            if (snap && snap.hasMore && typeof binding.session.loadOlder === 'function') {
              const pending = binding.session.loadOlder();
              if (pending && typeof pending.catch === 'function') pending.catch(() => {});
              asked++;
            }
          } catch (e) { /* ignore */ }
        }
        setNotice({ bad: false, text: asked > 0 ? ('已请求更早的历史（' + asked + ' 个成员）') : '没有更早的历史了' });
      }, []);

      const send = useCallback(async () => {
        if (busy) return;
        const text = String(draft || '').trim();
        if (!text) {
          setNotice({ bad: true, text: '先写要说的话' });
          return;
        }
        const resolved = pResolveTargets(view, activeTarget, text);
        const picked = resolved.targets;
        if (picked.length === 0) {
          let why = '这个对象不能续聊（一次性 / 外部 / 未知模式）';
          if (resolved.blocked && resolved.blocked.length > 0) why = '不能续聊：' + resolved.blocked.join('、');
          else if (activeTarget === 'all') why = '没有可以续聊的子代理（一次性 / 外部子代理不能收消息）';
          setNotice({ bad: true, text: why });
          return;
        }
        setBusy(true);
        setNotice({ bad: false, text: '发送中…' });
        const results = [];
        const okTargets = [];
        for (const target of picked) {
          try {
            await pSendPrompt(sessions, target, text, sendMode);
            results.push({ ok: true, name: target.name || target.label || '目标', target });
            okTargets.push(target);
          } catch (error) {
            results.push({ ok: false, name: target.name || target.label || '目标', error: pErrorText(error), target });
          }
        }
        const okCount = results.filter((r) => r.ok).length;
        const failed = results.filter((r) => !r.ok);
        const at = Date.now();
        const serial = localSeqRef.current++;
        if (okTargets.length > 0) {
          const names = okTargets.map((x) => (x.kind === 'lead' ? 'Lead' : (x.name || x.label || '子代理')));
          const ids = okTargets.map((x) => x.id);
          setLocalItems((list) => list.concat([{
            key: 'echo:' + at + ':' + serial, kind: 'user', text, time: at, targets: ids, label: names.join('、'),
          }]).slice(-200));
        }
        for (let i = 0; i < failed.length; i++) {
          const f = failed[i];
          setLocalItems((list) => list.concat([{
            key: 'err:' + at + ':' + serial + ':' + i, kind: 'error', time: at + i + 1, targets: [],
            text: '发给 ' + (f.target.kind === 'lead' ? 'Lead' : (f.target.name || f.target.label || '子代理')) + ' 失败：' + f.error,
          }]).slice(-200));
        }
        const who = resolved.source === 'mention'
          ? okTargets.map((x) => (x.kind === 'lead' ? 'Lead' : (x.name || x.label || '子代理'))).join('、')
          : (okTargets.length > 1 ? '全部子代理' : (okTargets[0].kind === 'lead' ? 'Lead' : (okTargets[0].name || okTargets[0].label || '子代理')));
        const out = failed.length === 0
          ? '已发给 ' + who + '（' + okCount + ' 个）'
          : '发给 ' + who + '：成功 ' + okCount + '，失败 ' + failed.length + '。' + failed.map((f) => f.name + '：' + f.error).join('；');
        setBusy(false);
        setNotice({ bad: failed.length > 0, text: out });
        if (failed.length === 0) {
          setDraft('');
          setNow(Date.now());
          stickRef.current = true;
        }
      }, [busy, draft, activeTarget, view, sessions, sendMode]);

      const stopMember = useCallback(async (m) => {
        if (!m || busy) return;
        setBusy(true);
        setNotice({ bad: false, text: '正在停下 ' + (m.name || '目标') + '…' });
        try {
          const target = m.kind === 'lead' ? { kind: 'lead', id: m.id, address: null } : { kind: 'subagent', id: m.id, address: m.address || null };
          await pCancelSession(sessions, target);
          setNotice({ bad: false, text: '已请 ' + (m.name || '目标') + ' 停下' });
        } catch (error) {
          setNotice({ bad: true, text: '停下失败：' + pErrorText(error) });
        } finally {
          setBusy(false);
        }
      }, [busy, sessions]);

      const openAside = useCallback((row) => {
        if (!row || !row.address) return;
        const sidebar = ctxSvc.sidebarRight || null;
        const workspace = ctxSvc.uiWorkspace || null;
        try {
          if (sidebar && typeof sidebar.openResource === 'function') {
            sidebar.openResource(pChatAddress(row.address), { kind: 'subagentchat', preferNewPane: true });
            setOpen(false);
            return;
          }
          if (workspace && typeof workspace.openSession === 'function') {
            workspace.openSession(row.address);
            setOpen(false);
            return;
          }
          setNotice({ bad: true, text: '宿主没有侧栏 / 工作区服务，打不开对话' });
        } catch (error) {
          setNotice({ bad: true, text: '打开失败：' + pErrorText(error) });
        }
      }, [ctxSvc]);

      const counts = view.counts;
      const triggerLabel = counts.total > 0
        ? '并行会话 · ' + counts.total + (counts.running > 0 ? '（' + counts.running + ' 运行中）' : '')
        : '并行会话';
      const trigger = h(
        'button',
        {
          type: 'button',
          className: 'gz-parallel-trigger',
          title: '并行会话：把 Lead 和子代理的工作按时间流排在一个窗口里，直接在里面发言',
          onClick: () => {
            setNow(Date.now());
            setOpen(true);
          },
        },
        h('span', {
          className: 'gz-parallel-dot' + (counts.running > 0 ? ' gz-parallel-dot-on' : ''),
          'aria-hidden': true,
        }),
        h('span', null, triggerLabel),
      );
      if (!open) return trigger;

      const focusCompose = () => {
        if (textareaRef.current && typeof textareaRef.current.focus === 'function') textareaRef.current.focus();
      };
      const addMention = (name) => {
        const clean = String(name || '').trim();
        if (!clean) return;
        const token = '@' + clean + ' ';
        setDraft((d) => {
          const s = String(d || '');
          if (s.indexOf(token) >= 0) return s;
          return (s && !/\s$/.test(s) ? s + ' ' : s) + token;
        });
      };
      const mentionMember = (m) => {
        if (!m) return;
        if (m.kind === 'lead') {
          setTargetId('lead');
          addMention('lead');
          focusCompose();
          return;
        }
        if (!m.sendable) {
          setNotice({ bad: false, text: (m.title || m.name) + ' 不能续聊（一次性 / 外部 / 未知模式）' });
          return;
        }
        setTargetId(m.id);
        addMention(m.name);
        focusCompose();
      };

      const lead = view.lead;
      const head = h(
        'div',
        { key: 'head', className: 'gz-parallel-head' },
        h('span', { className: 'gz-parallel-title' }, '并行会话'),
        lead ? h('span', { className: 'gz-parallel-dim' }, 'Lead：' + lead.title) : null,
        h('span', { className: 'gz-parallel-dim' },
          '子代理 ' + counts.total + ' · 运行中 ' + counts.running + ' · 已完成 ' + counts.completed
          + ' · 空闲 ' + counts.idle + (counts.external > 0 ? ' · 外部 ' + counts.external : '')),
        h('span', { style: { flex: 1 } }),
        anyHasMore ? h('button', { type: 'button', className: 'gz-parallel-btn', disabled: busy, onClick: loadOlder, title: '向主机再拉一页更早的会话日志' }, '加载更早') : null,
        h('button', { type: 'button', className: 'gz-parallel-btn', disabled: busy, onClick: refresh }, '刷新'),
        h('button', { type: 'button', className: 'gz-parallel-btn', disabled: busy, onClick: () => setOpen(false) }, '收起'),
      );

      const chips = [];
      if (lead) {
        const on = activeTarget === 'lead';
        chips.push(h(
          'div',
          { key: 'chip-lead', className: 'gz-parallel-chip' + (on ? ' gz-parallel-chip-on' : '') },
          h('span', { className: 'gz-parallel-dot' + (lead.running ? ' gz-parallel-dot-on' : ''), 'aria-hidden': true }),
          h('span', {
            className: 'gz-parallel-chip-body',
            role: 'button',
            tabIndex: 0,
            title: '点一下把 @lead 写进输入框',
            onClick: () => mentionMember({ kind: 'lead', name: 'lead' }),
          }, 'Lead' + (lead.running ? ' · 运行中' : '')
            + (lead.durationMs !== null && lead.durationMs !== undefined ? ' · ' + pFormatDuration(lead.durationMs) : '')
            + (lead.tokens !== null && lead.tokens !== undefined ? ' · ' + pFormatTokens(lead.tokens) + ' tok' : '')),
          lead.running ? h('button', {
            type: 'button', className: 'gz-parallel-btn', disabled: busy,
            onClick: (event) => { event.stopPropagation(); stopMember({ kind: 'lead', id: lead.id, name: 'Lead' }); },
          }, '停') : null,
        ));
      }
      for (const row of view.rows) {
        const on = activeTarget === row.id;
        const chipName = row.name || row.id;
        const title = row.title || row.label || chipName;
        chips.push(h(
          'div',
          { key: 'chip-' + row.id, className: 'gz-parallel-chip' + (on ? ' gz-parallel-chip-on' : '') },
          h('span', {
            className: 'gz-parallel-dot' + (row.running ? ' gz-parallel-dot-on' : row.completed ? ' gz-parallel-dot-done' : ''),
            'aria-hidden': true,
          }),
          h('span', {
            className: 'gz-parallel-chip-body',
            role: 'button',
            tabIndex: 0,
            title: row.sendable ? ('点一下把 @' + chipName + ' 写进输入框') : (title + '（不可续聊）'),
            onClick: () => mentionMember({ kind: 'subagent', id: row.id, sendable: row.sendable, name: chipName, title }),
          }, chipName + (title && title !== chipName && title !== row.id ? '「' + title + '」' : '')
            + (row.running ? ' · 运行中' : row.completed ? ' · 已完成' : row.state === 'external' ? ' · 外部' : ' · 空闲')
            + (row.durationMs !== null && row.durationMs !== undefined ? ' · ' + pFormatDuration(row.durationMs) : '')
            + (row.tokens !== null && row.tokens !== undefined ? ' · ' + pFormatTokens(row.tokens) + ' tok' : '')),
          row.running && row.address ? h('button', {
            type: 'button', className: 'gz-parallel-btn', disabled: busy,
            onClick: (event) => { event.stopPropagation(); stopMember({ kind: 'subagent', id: row.id, name: row.name, label: row.title, address: row.address }); },
          }, '停') : null,
          row.address ? h('button', {
            type: 'button', className: 'gz-parallel-btn',
            onClick: (event) => { event.stopPropagation(); openAside(row); },
          }, '看对话') : null,
        ));
      }
      const memberStrip = h(
        'div',
        { key: 'members', className: 'gz-parallel-members' },
        chips,
        h('span', { className: 'gz-parallel-dim', style: { marginLeft: 'auto' } }, '点成员插入 @名字；@all 发给全部'),
      );

      const renderItem = (item) => {
        const time = pFormatClock(item.time);
        if (item.kind === 'system' || item.kind === 'error') {
          return h('div', { key: item.key, className: 'gz-pc-line' + (item.tone === 'error' ? ' gz-parallel-bad' : '') },
            time ? h('span', { className: 'gz-pc-time' }, time) : null,
            h('span', { className: 'gz-pc-text' }, item.text));
        }
        if (item.kind === 'progress' || item.kind === 'streaming') {
          return h('div', { key: item.key, className: 'gz-pc-line' + (item.tone === 'error' ? ' gz-parallel-bad' : '') },
            time ? h('span', { className: 'gz-pc-time' }, time) : null,
            h('span', { className: 'gz-pc-av ' + pAvatarClass(item.speakerId || item.memberId), 'aria-hidden': true }),
            h('span', { className: 'gz-pc-progress-name' }, item.speaker),
            h('span', { className: 'gz-pc-text' }, item.text));
        }
        const avatarId = item.kind === 'user' ? item.memberId : (item.speakerId || item.memberId);
        return h('div', { key: item.key, className: 'gz-pc-msg' + (item.kind === 'user' ? ' gz-pc-msg-user' : '') },
          h('div', { className: 'gz-pc-head' },
            h('span', { className: 'gz-pc-av ' + pAvatarClass(avatarId), 'aria-hidden': true }),
            h('span', { className: 'gz-pc-who' }, item.speaker),
            item.meta ? h('span', { className: 'gz-pc-meta' }, item.meta) : null,
            time ? h('span', { className: 'gz-pc-time' }, time) : null),
          h('div', { className: 'gz-pc-bubble' }, item.text + (item.interrupted ? '（被打断）' : '')));
      };
      const visibleItems = stream.length > 240 ? stream.slice(-240) : stream;
      const streamEl = h(
        'div',
        {
          key: 'stream',
          className: 'gz-parallel-stream',
          ref: streamRef,
          onScroll: (event) => {
            const el = event.currentTarget;
            stickRef.current = (el.scrollHeight - el.scrollTop - el.clientHeight) < 48;
          },
        },
        stream.length > 240
          ? h('div', { key: 'trim', className: 'gz-pc-line' }, h('span', { className: 'gz-pc-text' }, '只显示最近 240 条；更早的可以点「加载更早」或「看对话」在侧栏里翻。'))
          : null,
        stream.length === 0
          ? h('div', { key: 'empty', className: 'gz-parallel-empty' },
            '还没有消息。这里会按时间顺序显示：你在这个窗口里发的话、Lead 的回复、各子代理的进度和回复、任务板的状态变化。')
          : visibleItems.map(renderItem),
      );

      const options = [h('option', { key: 'lead', value: 'lead' }, 'Lead（本会话）')];
      if (sendableRows.length > 0) {
        options.push(h('option', { key: 'all', value: 'all' }, '全部可续聊子代理（' + sendableRows.length + ' 个）'));
      }
      for (const row of view.rows) {
        options.push(h('option', { key: row.id, value: row.id, disabled: !row.sendable },
          (row.title || row.name) + (row.sendable ? '' : '（不可续聊）')));
      }
      const mentionHint = ['lead'].concat(sendableRows.length > 0 ? ['all'] : [], view.rows.filter((r) => r.sendable).map((r) => r.name || r.id)).slice(0, 8).map((x) => '@' + x).join(' ');

      const compose = h(
        'div',
        { key: 'compose', className: 'gz-parallel-compose' },
        h(
          'div',
          { className: 'gz-parallel-row' },
          h('span', { className: 'gz-parallel-dim' }, '发给'),
          h('select', {
            className: 'gz-parallel-select',
            value: activeTarget,
            disabled: busy,
            onChange: (event) => setTargetId(event.target.value),
          }, options),
          h('span', { className: 'gz-parallel-dim' }, '方式'),
          h('select', {
            className: 'gz-parallel-select',
            value: sendMode,
            disabled: busy,
            onChange: (event) => setSendMode(event.target.value),
          },
          h('option', { value: 'queue' }, '排队（等它这一轮完）'),
          h('option', { value: 'steer' }, '插入（打断当前一轮）')),
          h('span', { className: 'gz-parallel-dim' }, mentionHint ? ('可 @：' + mentionHint) : ''),
        ),
        h('textarea', {
          ref: textareaRef,
          className: 'gz-parallel-textarea',
          value: draft,
          placeholder: '在中间发言…（Ctrl+Enter 发送；写 @子代理名 直接指定某个人，@all 发给全部，@lead 发给 Lead）',
          onChange: (event) => setDraft(event.target.value),
          onKeyDown: (event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
              event.preventDefault();
              send();
            }
          },
        }),
        h(
          'div',
          { className: 'gz-parallel-row' },
          h('button', {
            type: 'button',
            className: 'gz-parallel-btn gz-parallel-send',
            disabled: busy || !String(draft || '').trim(),
            onClick: () => { send(); },
          }, busy ? '发送中…' : '发送'),
          notice ? h('span', { className: notice.bad ? 'gz-parallel-bad' : 'gz-parallel-ok', role: 'status' }, notice.text) : null,
          boardError ? h('span', { className: 'gz-parallel-dim' }, '任务板读不到：' + boardError) : null,
        ),
      );

      const overlay = h(
        'div',
        {
          className: 'gz-parallel-overlay',
          onMouseDown: (event) => {
            if (event.target === event.currentTarget && !busy) setOpen(false);
          },
        },
        h('div', { className: 'gz-parallel-window', role: 'dialog', 'aria-modal': 'true', 'aria-label': '并行会话' },
          head,
          memberStrip,
          streamEl,
          compose,
        ),
      );

      // 弹层挂到 body（借 react-dom 的 createPortal，DSH 的模块表里自带）；拿不到就原地 fixed 渲染。
      try {
        if (typeof document !== 'undefined') {
          const rd = require('react-dom');
          if (rd && typeof rd.createPortal === 'function') {
            return h(React.Fragment, null, trigger, rd.createPortal(overlay, document.body));
          }
        }
      } catch (e) {
        /* 退回原地渲染 */
      }
      return h(React.Fragment, null, trigger, overlay);
    }

    /** 会话标题栏动作：人格核心切换器 + 并行会话入口（同一个 slot 注册里，不新增注册项）。 */
    function HeaderActions(props) {
      const petSid = (props && props.sessionId) || '';
      // 把「当前 DSH 页面所在会话」告诉桌宠悬浮层（它挂在 shell.overlay，root 作用域拿不到 sessionId）。
      // 这里故意不用 hook（不增加 HeaderActions 的 hook 数，测试里的假 React 按序号计数器才不串）：
      // 下一拍再通知，避免在 render 里直接 setState。
      if (petSid && petSid !== petSessionId) {
        Promise.resolve().then(() => setPetSessionId(petSid));
      }
      return h(
        React.Fragment,
        null,
        h(PersonaSwitcher, props || {}),
        featureFlags.parallel === false ? null : h(ParallelSessions, { sessionId: props && props.sessionId, gzParallel: props && props.gzParallel }),
      );
    }

    /* ================= 桌宠（插件内嵌：DSH 页面里的悬浮层） ================= */
    const PET_BASE = BASE + '/pet/static';
    const PET_STREAM = BASE + '/pet/stream';
    const PET_KEYS = {
      show: 'dsh-whale-toolkit.pet.show',
      pack: 'dsh-whale-toolkit.pet.pack',
      size: 'dsh-whale-toolkit.pet.size',
      pos: 'dsh-whale-toolkit.pet.pos',
      hidden: 'dsh-whale-toolkit.pet.hidden',
      follow: 'dsh-whale-toolkit.pet.follow',
    };
    const PET_SIZES = { small: 300, medium: 400, large: 520 };
    // 被戳时冒的短反应（4–6 句轮换；不暴露私事）
    const PET_REACT_LINES = [
      '别戳啦，痒的。',
      '嗯？我在呢。',
      '又戳我……说正事嘛。',
      '轻点，戳扁了怎么办。',
      '在的在的，有事直说。',
    ];
    // 同一句反应的最短间隔，避免沉默时一直冒字
    const PET_REACT_COOLDOWN_MS = 3000;

    /* ================= 桌宠 · 点击互动（反应池 / 连击状态机 / 情绪阈值，纯函数，__pet 导出可单测） ================= */
    /** 桌宠互动接口前缀：页内浮层（DSH 页面）走 /dsh-whale-toolkit；独立设置页(4390) 若要支持，改这一处。 */
    const PET_API_BASE = BASE;
    const PET_MOOD_TTL_MS = 25000;
    const PET_MOOD_RETRY_MS = 8000;
    /** 连击状态机口径（毫秒 / 连击数）。 */
    const PET_REACT_RULES = {
      windowMs: 2500,   // 2.5 秒内再戳算连击，超过清零
      calmMs: 5000,     // 5 秒没被戳：「刚被戳过」的余温也散掉（冷却一起清）
      cooldownMs: 500,  // 一次反应后 500ms 内只弹动作、不出声
      faintMs: 10000,   // 装死后 10 秒不理人；点一下叫醒
      shyFrom: 3,       // 3–4 下：害羞
      angryFrom: 5,     // 5–6 下：炸毛
      deadFrom: 7,      // ≥7 下：装死
    };
    /** 情绪阈值（GET /api/mood → state.values 0–10 + state.energy 精神/一般/困）。 */
    const PET_MOOD_ANGRY_HIGH = 6; // 炸毛 ≥6 → 炸毛门槛 5→4
    const PET_MOOD_SHY_HIGH = 6;   // 害羞/黏人 ≥6 → 害羞门槛 3→2
    const PET_MOOD_HAPPY_HIGH = 6; // 开心 ≥6 → 普通反应表情偏 happy（否则 surprised）
    const PET_MOOD_TIRED_DEAD_FROM = 5; // 精力=困 → 装死门槛 7→5 + 普通反应走 tired 台词池
    /** 表情默认映射（pack.reactions.expr 没写时用；表情名不在 pack.expressions 里再回落 default）。 */
    const PET_REACT_DEFAULT_EXPR = {
      poke: 'surprised', shy: 'shy', angry: 'angry', dead: 'sleepy',
      double: 'surprised', drag: 'surprised', wake: 'surprised',
    };
    /** 内置默认台词池：pack.reactions.lines 没写这类就用这里的（4–8 句轮换，50 字内）。 */
    const PET_REACT_DEFAULT_LINES = {
      poke: PET_REACT_LINES,
      pokeHead: [
        '别拍头啦，发型要乱了。',
        '头顶不能乱摸！',
        '敲头会变笨的，你赔我。',
        '头发被你戳出个坑了。',
        '咦，摸头杀？……我才不吃这套。',
      ],
      pokeFace: [
        '别捏脸，捏大了你负责啊。',
        '脸是给你戳着玩的吗……',
        '再戳脸我就咬你。',
        '嗯？脸上有什么东西吗。',
        '别闹，我在发呆呢。',
      ],
      pokeBody: [
        '喂，肚子不能随便戳。',
        '痒！别戳腰。',
        '衣服上没藏东西啦。',
        '戳一下抖三抖，满意了吧。',
        '这里又不是按钮。',
      ],
      pokeTail: [
        '尾、尾巴不能碰！',
        '尾巴会自己动的，别戳啦。',
        '咦！戳尾巴很敏感的！',
        '再动我尾巴我甩你了哦。',
        '尾巴可不是给你当玩具的。',
      ],
      tired: [
        '困……别戳了，让我眯一会儿。',
        '唔……再戳就睡着了。',
        '嗯……脑子转不动了，别闹。',
        '好困，戳我也醒不了的……',
        '轻点……我在打盹呢。',
      ],
      shy: [
        '别、别戳那么多下啊……',
        '脸有点烫，你少看两眼。',
        '才没有高兴呢，就是手快了。',
        '你、你戳这么起劲干嘛啦。',
        '再戳下去我要躲起来了。',
        '唔……被你戳得心里毛毛的。',
      ],
      angry: [
        '够了啊！再戳我真炸毛了。',
        '你上瘾了是吧？',
        '再戳我就咬人了！',
        '手拿开，我说真的。',
        '一下两下就算了，你还来！',
        '信不信我把你鼠标线咬断。',
      ],
      dead: [
        '……',
        '……（一动不动）',
        '……别吵，我死了。',
      ],
      wake: [
        '……嗯？谁戳我。',
        '……我又活过来了？',
        '唔……刚才装死呢，别拆穿。',
      ],
      double: [
        '想跟我说什么？',
        '有话快说，我听着呢。',
        '嗯？要跟我讲什么。',
      ],
      drag: [
        '喂喂，轻点拎！',
        '搬我去哪儿呀？',
        '要搬家先跟我说一声嘛。',
        '拎着不晕吗，我自己走。',
      ],
      sayWait: [
        '说啦，等我想想。',
        '收到，等我把这句送过去。',
        '行，传过去了，等它回你。',
        '说好了，等回话吧。',
      ],
      sayDone: [
        '发出去啦。',
        '已经送到啦。',
        '搞定，等它回你。',
      ],
    };
    const PET_REACT_EXPR_KEYS = ['poke', 'shy', 'angry', 'dead', 'double', 'drag', 'wake'];
    const PET_REACT_LINE_KEYS = ['poke', 'pokeHead', 'pokeFace', 'pokeBody', 'pokeTail', 'tired', 'shy', 'angry', 'dead', 'wake', 'double', 'drag', 'sayWait', 'sayDone'];
    // 与 docs/PET.md 第 12 节的服务端浅校验对齐：每类最多 30 句、每句最多 200 字
    const PET_REACT_LINE_MAX = 30;
    const PET_REACT_LINE_LEN = 200;

    /** pet.json 的 reactions → { expr:{}, lines:{} }（宽松解析：不合法/未知键直接忽略，不抛错）。 */
    function petNormReactions(raw) {
      const out = { expr: {}, lines: {} };
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
      const ex = raw.expr && typeof raw.expr === 'object' && !Array.isArray(raw.expr) ? raw.expr : {};
      PET_REACT_EXPR_KEYS.forEach((k) => {
        const v = ex[k];
        if (typeof v !== 'string') return;
        const s = v.trim();
        if (s && s.length <= 40) out.expr[k] = s;
      });
      const ln = raw.lines && typeof raw.lines === 'object' && !Array.isArray(raw.lines) ? raw.lines : {};
      PET_REACT_LINE_KEYS.forEach((k) => {
        const arr = ln[k];
        if (!Array.isArray(arr)) return;
        const lines = [];
        for (let i = 0; i < arr.length && lines.length < PET_REACT_LINE_MAX; i++) {
          const it = arr[i];
          if (typeof it !== 'string') continue;
          const s = it.trim();
          if (!s || s.length > PET_REACT_LINE_LEN) continue;
          if (lines.indexOf(s) >= 0) continue;
          lines.push(s);
        }
        if (lines.length) out.lines[k] = lines;
      });
      return out;
    }
    /** 取某类台词池：pack.reactions.lines[key] 有 → 用它；没写/空 → 内置默认池；未知类别 → poke 默认池。 */
    function petReactionPool(pack, key) {
      const k = typeof key === 'string' && key ? key : 'poke';
      const custom = pack && pack.reactions && pack.reactions.lines ? pack.reactions.lines[k] : null;
      if (Array.isArray(custom) && custom.length) return { key: k, lines: custom, builtin: false };
      if (PET_REACT_DEFAULT_LINES[k] && PET_REACT_DEFAULT_LINES[k].length) return { key: k, lines: PET_REACT_DEFAULT_LINES[k], builtin: true };
      return { key: 'poke', lines: PET_REACT_DEFAULT_LINES.poke, builtin: true };
    }
    /** 情绪读数归一化：{ values:{开心,炸毛,害羞,黏人}（0–10）, energy:'精神'|'一般'|'困' }；拿不到 → 全 0 / 一般。 */
    function petMoodView(mood) {
      const src = mood && typeof mood === 'object' ? mood : {};
      const inner = src.state && typeof src.state === 'object' ? src.state : src;
      const vals = inner.values && typeof inner.values === 'object' ? inner.values : {};
      const n = (k) => { const v = Number(vals[k]); return isFinite(v) ? Math.max(0, Math.min(10, v)) : 0; };
      const energy = inner.energy === '困' || inner.energy === '精神' ? inner.energy : '一般';
      return { values: { 开心: n('开心'), 炸毛: n('炸毛'), 害羞: n('害羞'), 黏人: n('黏人') }, energy };
    }
    /** 按情绪算出这一轮连击的阈值（递进保证 shy < angry < dead）。 */
    function petReactThresholds(mood) {
      const m = petMoodView(mood);
      const t = {
        shy: PET_REACT_RULES.shyFrom,
        angry: PET_REACT_RULES.angryFrom,
        dead: PET_REACT_RULES.deadFrom,
        tired: m.energy === '困',
        warm: m.values.开心 >= PET_MOOD_HAPPY_HIGH,
        mood: m,
      };
      if (m.values.炸毛 >= PET_MOOD_ANGRY_HIGH) t.angry = Math.max(1, PET_REACT_RULES.angryFrom - 1);
      if (m.values.害羞 >= PET_MOOD_SHY_HIGH || m.values.黏人 >= PET_MOOD_SHY_HIGH) t.shy = Math.max(1, PET_REACT_RULES.shyFrom - 1);
      if (t.tired) {
        t.dead = PET_MOOD_TIRED_DEAD_FROM;
        if (t.angry >= t.dead) t.angry = t.dead - 1;
      }
      if (t.angry <= t.shy) t.angry = t.shy + 1;
      if (t.dead <= t.angry) t.dead = t.angry + 1;
      return t;
    }
    /** 反应类型 → 表情键名：pack.reactions.expr → 情绪默认 → 内置默认 → pack 的 default。 */
    function petReactionExpr(pack, reaction, mood) {
      const key = String(reaction || 'poke');
      const ex = (pack && pack.expressions) || {};
      const rx = pack && pack.reactions && pack.reactions.expr ? pack.reactions.expr : {};
      const want = rx[key];
      if (want && ex[want]) return want;
      let name = PET_REACT_DEFAULT_EXPR[key] || 'happy';
      if (key === 'poke' && petMoodView(mood).values.开心 >= PET_MOOD_HAPPY_HIGH) name = 'happy';
      if (ex[name]) return name;
      return petEventExpr(pack, key);
    }
    /** 命中点（画布坐标）落在角色哪个部位：head 上 1/3、face 中 1/3、body 下 1/3；右侧 25%（且不在最上头）算 tail；框外 other。 */
    function petRegionOf(pack, x, y) {
      const body = pack && pack.body;
      if (!body || !(body.w > 0) || !(body.h > 0)) return 'other';
      if (!petIsNum(x) || !petIsNum(y)) return 'other';
      const rx = (x - body.x) / body.w;
      const ry = (y - body.y) / body.h;
      if (rx < 0 || rx > 1 || ry < 0 || ry > 1) return 'other';
      if (rx >= 0.75 && ry >= 0.30) return 'tail';
      if (ry < 1 / 3) return 'head';
      if (ry < 2 / 3) return 'face';
      return 'body';
    }
    /** 上报给后端的 region 只有 head/body/tail/other：face 并进 head。 */
    function petRegionWire(region) {
      if (region === 'face') return 'head';
      if (region === 'head' || region === 'body' || region === 'tail') return region;
      return 'other';
    }
    function petRegionPoolKey(region) {
      if (region === 'head') return 'pokeHead';
      if (region === 'face') return 'pokeFace';
      if (region === 'body') return 'pokeBody';
      if (region === 'tail') return 'pokeTail';
      return 'poke';
    }
    /**
     * 连击状态机（纯函数）。state:{streak,lastAt,lastReactAt,faintUntil}，now 毫秒，mood 见 petMoodView。
     * 返回 { action:'react'|'ignore', reaction:'poke'|'shy'|'angry'|'dead'|'wake'|null, count, streak, cooled, faint, next, thresholds, gap }。
     * - 2.5s 内再戳算连击；5s 没戳连击+冷却全清；冷却 500ms 内只计数不出声（action:'ignore'）
     * - 装死中再点一下 → reaction:'wake'（叫醒，连击归零）
     */
    function petReactStep(state, now, mood) {
      const st0 = state && typeof state === 'object' ? state : {};
      const st = {
        streak: Math.max(0, Math.floor(petNum(st0.streak, 0))),
        lastAt: petNum(st0.lastAt, -1e9),
        lastReactAt: petNum(st0.lastReactAt, -1e9),
        faintUntil: petNum(st0.faintUntil, 0),
      };
      const t = petNum(now, Date.now());
      const th = petReactThresholds(mood);
      const gap = t - st.lastAt;
      if (t < st.faintUntil) {
        const next = { streak: 0, lastAt: t, lastReactAt: t, faintUntil: 0 };
        return { action: 'react', reaction: 'wake', count: 1, streak: 0, cooled: true, faint: false, awake: true, next, thresholds: th, gap };
      }
      if (gap > PET_REACT_RULES.calmMs) { st.streak = 0; st.lastReactAt = -1e9; }
      else if (gap > PET_REACT_RULES.windowMs) { st.streak = 0; }
      st.streak += 1;
      st.lastAt = t;
      if (t - st.lastReactAt < PET_REACT_RULES.cooldownMs) {
        return { action: 'ignore', reaction: null, count: st.streak, streak: st.streak, cooled: false, faint: false, next: st, thresholds: th, gap };
      }
      st.lastReactAt = t;
      const reaction = st.streak >= th.dead ? 'dead' : st.streak >= th.angry ? 'angry' : st.streak >= th.shy ? 'shy' : 'poke';
      const count = st.streak;
      let faint = false;
      if (reaction === 'dead') { st.faintUntil = t + PET_REACT_RULES.faintMs; st.streak = 0; faint = true; }
      return { action: 'react', reaction, count, streak: st.streak, cooled: true, faint, next: st, thresholds: th, gap };
    }
    /** POST /api/pet/interact 的 body：{action, streak, region(head/body/tail/other), sessionId}。 */
    function petInteractBody(action, streak, region, sessionId) {
      const a = action === 'double' || action === 'drag' ? action : 'poke';
      return { action: a, streak: Math.max(1, Math.floor(petNum(streak, 1))), region: petRegionWire(region), sessionId: String(sessionId || '') };
    }
    /** POST /api/pet/say 的 body：{text, sessionId}。 */
    function petSayBody(text, sessionId) {
      return { text: String(text == null ? '' : text).trim(), sessionId: String(sessionId || '') };
    }
    /** 插件接口请求头（写操作带 x-guizhou-request: 1；配了 token 再带 x-guizhou-token）。 */
    function petApiHeaders(hasBody) {
      const headers = { 'x-guizhou-request': '1' };
      if (hasBody) headers['content-type'] = 'application/json';
      const token = currentToken();
      if (token) headers['x-guizhou-token'] = token;
      return headers;
    }
    /** 调插件接口（同 request 的信封约定：{ok:true,data}）；HTTP 错或 ok!==true 抛中文错误。 */
    function petApiFetch(path, options) {
      const opt = options && typeof options === 'object' ? options : {};
      const hasBody = opt.body !== undefined;
      const method = opt.method || (hasBody ? 'POST' : 'GET');
      return fetch(PET_API_BASE + path, {
        method,
        headers: petApiHeaders(hasBody),
        body: hasBody ? JSON.stringify(opt.body) : undefined,
        cache: 'no-store',
      }).catch((e) => {
        throw new Error('请求失败（网络或接口不可用）：' + ((e && e.message) || e));
      }).then((res) => res.json().catch(() => null).then((payload) => {
        if (!res.ok || !payload || payload.ok !== true) throw new Error((payload && payload.error) || ('HTTP ' + res.status));
        return payload.data;
      }));
    }
    const petMoodCache = { at: 0, state: null, pending: null };
    /** GET /api/mood 的返回 → 客户端只留 { values(全部情绪 0–10), energy }；拿不到返回 null。 */
    function petMoodFromPayload(p) {
      if (!p || typeof p !== 'object') return null;
      const st = p.state && typeof p.state === 'object' ? p.state : p;
      if (!st || typeof st !== 'object') return null;
      const vals = st.values && typeof st.values === 'object' ? st.values : null;
      if (!vals) return null;
      const values = {};
      Object.keys(vals).forEach((k) => {
        const v = Number(vals[k]);
        if (isFinite(v)) values[k] = Math.max(0, Math.min(10, v));
      });
      const energy = st.energy === '困' || st.energy === '精神' ? st.energy : '一般';
      return { values, energy };
    }
    /** 读当前情绪状态（缓存 25s；失败 8s 后才重试；永远 resolve，拿不到给 null，不阻塞戳）。 */
    function petLoadMood(force) {
      const now = Date.now();
      if (!force && petMoodCache.at && now - petMoodCache.at < PET_MOOD_TTL_MS) return Promise.resolve(petMoodCache.state || null);
      if (petMoodCache.pending) return petMoodCache.pending;
      petMoodCache.at = now;
      const p = petApiFetch('/api/mood', { method: 'GET' }).then((data) => {
        const st = petMoodFromPayload(data);
        if (st) petMoodCache.state = st;
        else petMoodCache.at = now - PET_MOOD_TTL_MS + PET_MOOD_RETRY_MS;
        return petMoodCache.state || null;
      }).catch(() => {
        petMoodCache.at = now - PET_MOOD_TTL_MS + PET_MOOD_RETRY_MS;
        return petMoodCache.state || null;
      });
      petMoodCache.pending = p;
      const clear = () => { if (petMoodCache.pending === p) petMoodCache.pending = null; };
      p.then(clear, clear);
      return p;
    }
    /** 桌宠跟随的会话选择：空串 = 跟随当前页面的会话。 */
    function petReadFollow() {
      const v = petLocalGet(PET_KEYS.follow, '');
      return typeof v === 'string' ? v.trim() : '';
    }
    function petWriteFollow(id) {
      petLocalSet(PET_KEYS.follow, String(id || '').trim());
    }
    function petFollowTarget(followSel, sid) {
      return String(followSel || '').trim() || String(sid || '').trim() || '';
    }
    function petStreamUrl(follow) {
      return PET_STREAM + '?follow=' + encodeURIComponent(String(follow || ''));
    }
    /** 会话显示名：title || channel || id */
    function petSessionTitle(s) {
      const x = s && typeof s === 'object' ? s : {};
      const raw = String(x.title || '').trim() || String(x.channel || '').trim() || String(x.id || '').trim() || '（未命名）';
      return raw.length > 16 ? raw.slice(0, 15) + '…' : raw;
    }
    /** 设置页下拉用：名字 + 最后活动时间 */
    function petSessionLabel(s) {
      const x = s && typeof s === 'object' ? s : {};
      const full = String(x.title || '').trim() || String(x.channel || '').trim() || String(x.id || '').trim() || '（未命名）';
      const t = Number(x.lastAt);
      if (!isFinite(t) || t <= 0) return full;
      try {
        const d = new Date(t);
        const p2 = (n) => (n < 10 ? '0' + n : '' + n);
        return full + ' · ' + (d.getMonth() + 1) + '-' + d.getDate() + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
      } catch (e) {
        return full;
      }
    }
    const PET_FALLBACK_LIST = [
      { id: 'example', name: '示例 · 小团子' },
    ];
    const PET_FALLBACK_PACK = {
      schema: 'whale-pet-pack/1',
      id: 'example',
      name: '示例 · 小团子',
      canvas: { w: 1392, h: 1200 },
      layers: {
        base: 'assets/base.png',
        handLeft: { src: 'assets/hand_left.png', x: 0, y: 0, w: 1392, h: 1200, pressedOffset: { x: 0, y: 12 } },
        handRight: { src: 'assets/hand_right.png', x: 0, y: 0, w: 1392, h: 1200, pressedOffset: { x: 0, y: 12 } },
      },
      expressions: {
        default: 'assets/expr_default.png',
        happy: 'assets/expr_happy.png',
        angry: 'assets/expr_angry.png',
        surprised: 'assets/expr_surprised.png',
        thinking: 'assets/expr_thinking.png',
        shy: 'assets/expr_shy.png',
        sleepy: 'assets/expr_sleepy.png',
        speechless: 'assets/expr_speechless.png',
      },
      bubble: {
        x: 436, y: 30, w: 520, h: 300,
        background: '#ffffff', borderColor: '#7aa8e8', borderWidth: 4, radius: 28,
        titleColor: '#2b3a55', textColor: '#3a4a60',
        titleSize: 40, fontSize: 32, lineHeight: 1.4,
        padding: '20px 30px 16px', maxChars: 3000, holdMs: 2600,
        shadow: '0 6px 18px rgba(90, 140, 200, 0.18)',
        tail: { x: 230, w: 56, h: 44, fill: '#ffffff', stroke: '#7aa8e8', strokeWidth: 4 },
      },
      speech: {
        x: 1040, y: 50, w: 300, maxH: 300,
        background: '#ffffff', borderColor: '#a9d5c4', borderWidth: 3, radius: 24,
        textColor: '#33474a', fontSize: 30, lineHeight: 1.4,
        padding: '14px 20px', maxChars: 90, holdMs: 4200,
        shadow: '0 4px 14px rgba(90, 150, 140, 0.14)',
      },
      behavior: {
        idleSleepMs: 180000,
        expressions: { idle: 'default', thinking: 'thinking', happy: 'happy', surprised: 'surprised', sleepy: 'sleepy', tool: 'thinking' },
      },
    };

    const petCSS =
      '.dsh-gz-pet{position:fixed;z-index:900;pointer-events:none;overflow:visible;user-select:none;-webkit-user-select:none;font-family:"Microsoft YaHei","PingFang SC",sans-serif;}' +
      '.dsh-gz-pet-stage{position:absolute;left:0;top:0;transform-origin:0 0;pointer-events:none;overflow:visible;perspective:1100px;}' +
      '.dsh-gz-pet-char{position:absolute;left:0;top:0;width:100%;height:100%;z-index:2;transform-origin:50% 88%;transform:translateY(var(--pet-lift,0px)) rotateX(var(--pet-rx,0deg)) rotateY(var(--pet-ry,0deg)) rotateZ(var(--pet-swing,0deg));transition:transform .2s ease-out;pointer-events:none;}' +
      '.dsh-gz-pet.is-hover .dsh-gz-pet-char{--pet-lift:-5px;}' +
      '.dsh-gz-pet.is-pressing .dsh-gz-pet-char{transition:none;}' +
      '.dsh-gz-pet-body{position:absolute;left:0;top:0;width:100%;height:100%;transform-origin:50% 92%;animation:gz-pet-breathe 4.2s ease-in-out infinite;will-change:transform;}' +
      '.dsh-gz-pet-fx{position:absolute;left:0;top:0;width:100%;height:100%;transform-origin:50% 90%;}' +
      '.dsh-gz-pet-fx-poke{animation:gz-pet-poke .5s cubic-bezier(.28,1.4,.42,1) 1;}' +
      '.dsh-gz-pet-fx-jump{animation:gz-pet-jump .62s cubic-bezier(.3,1.15,.4,1) 1;}' +
      '.dsh-gz-pet.is-pressing .dsh-gz-pet-body{animation:none;transform:translateY(1.5%) scale(1.035,.94);transition:transform .09s ease-out;}' +
      '.dsh-gz-pet[data-mood="talk"] .dsh-gz-pet-body{animation:gz-pet-talk .6s ease-in-out infinite alternate;}' +
      '.dsh-gz-pet[data-mood="think"] .dsh-gz-pet-body{animation:gz-pet-think 2.8s ease-in-out infinite;}' +
      '.dsh-gz-pet[data-mood="tool"] .dsh-gz-pet-body{animation:gz-pet-tool .42s ease-in-out infinite alternate;}' +
      '.dsh-gz-pet[data-mood="sleep"] .dsh-gz-pet-body{animation:gz-pet-sleep 6s ease-in-out infinite;}' +
      '.dsh-gz-pet-shadow{position:absolute;z-index:0;left:25%;right:25%;bottom:1.5%;height:5%;border-radius:50%;background:radial-gradient(ellipse at 50% 50%,rgba(40,60,90,.30) 0%,rgba(40,60,90,.12) 45%,rgba(40,60,90,0) 72%);filter:blur(3px);pointer-events:none;}' +
      '.dsh-gz-pet-desk{position:absolute;z-index:1;pointer-events:none;}' +
      '.dsh-gz-pet-sway{position:absolute;left:0;top:0;width:100%;height:100%;transform-origin:50% 94%;animation:gz-pet-sway 3.8s ease-in-out infinite;}' +
      '.dsh-gz-pet-layer{position:absolute;pointer-events:none;-webkit-user-drag:none;user-select:none;image-rendering:auto;-webkit-backface-visibility:hidden;backface-visibility:hidden;}' +
      '.dsh-gz-pet-face{animation:gz-pet-face-in .22s ease-out both;}' +
      '@keyframes gz-pet-breathe{0%,100%{transform:translateY(0) scale(1,1)}50%{transform:translateY(-.6%) scale(1.008,1.012)}}' +
      '@keyframes gz-pet-sway{0%,100%{transform:rotate(-.6deg) translateX(-.15%)}50%{transform:rotate(.6deg) translateX(.15%)}}' +
      '@keyframes gz-pet-talk{from{transform:translateY(0) rotate(0)}to{transform:translateY(-1.3%) rotate(-.8deg)}}' +
      '@keyframes gz-pet-think{0%,100%{transform:rotate(-1.2deg)}50%{transform:rotate(1.2deg)}}' +
      '@keyframes gz-pet-tool{from{transform:translateY(0) rotate(-.7deg)}to{transform:translateY(-1.5%) rotate(.7deg)}}' +
      '@keyframes gz-pet-sleep{0%,100%{transform:translateY(0) scale(1,1)}50%{transform:translateY(1.1%) scale(1.012,.982)}}' +
      '@keyframes gz-pet-poke{0%{transform:translateY(0) scale(1,1)}20%{transform:translateY(1.5%) scale(1.06,.92)}45%{transform:translateY(-3%) scale(.96,1.05)}70%{transform:translateY(.5%) scale(1.02,.98)}100%{transform:translateY(0) scale(1,1)}}' +
      '@keyframes gz-pet-jump{0%{transform:translateY(0) scale(1,1) rotate(0)}15%{transform:translateY(1.5%) scale(1.05,.93) rotate(0)}45%{transform:translateY(-10%) scale(.97,1.04) rotate(180deg)}75%{transform:translateY(-2%) scale(1.02,.98) rotate(330deg)}100%{transform:translateY(0) scale(1,1) rotate(360deg)}}' +
      '@keyframes gz-pet-face-in{from{opacity:.65;transform:scale(1.012)}to{opacity:1;transform:scale(1)}}' +
      '@media (prefers-reduced-motion: reduce){.dsh-gz-pet-char{transition:none;transform:none;}.dsh-gz-pet-sway,.dsh-gz-pet-body,.dsh-gz-pet-fx,.dsh-gz-pet-face{animation:none !important;}}' +
      '.dsh-gz-pet-hit{position:absolute;pointer-events:auto;cursor:grab;touch-action:none;}' +
      '.dsh-gz-pet-hit:active{cursor:grabbing;}' +
      '.dsh-gz-pet-bubble{position:absolute;z-index:10;box-sizing:border-box;border-style:solid;display:flex;flex-direction:column;overflow:visible;opacity:0;transform:translateY(10px);transform-origin:50% 100%;transition:opacity .22s ease,transform .22s ease;pointer-events:none;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;}' +
      '.dsh-gz-pet-bubble.show{opacity:1;transform:translateY(0);}' +
      '.dsh-gz-pet-bubble-head{display:flex;align-items:baseline;gap:6px;font-weight:700;line-height:1.1;margin-bottom:6px;flex:none;}' +
      '.dsh-gz-pet-dots i{font-style:normal;animation:gz-pet-dot 1.4s infinite;opacity:.25;margin-left:2px;}' +
      '.dsh-gz-pet-dots i:nth-child(2){animation-delay:.2s;}' +
      '.dsh-gz-pet-dots i:nth-child(3){animation-delay:.4s;}' +
      '@keyframes gz-pet-dot{0%,60%,100%{opacity:.25}30%{opacity:1}}' +
      '.dsh-gz-pet-bubble-text{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;pointer-events:auto;scrollbar-width:thin;white-space:pre-wrap;word-break:break-word;overscroll-behavior:contain;}' +
      '.dsh-gz-pet-tail{position:absolute;top:calc(100% - 4px);overflow:visible;}' +
      '.dsh-gz-pet-speech{position:absolute;z-index:11;box-sizing:border-box;border-style:solid;white-space:pre-wrap;word-break:break-word;overflow-y:auto;overflow-x:hidden;opacity:0;transform:translateY(6px);transform-origin:0 100%;transition:opacity .18s ease,transform .18s ease;pointer-events:none;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;}' +
      '.dsh-gz-pet-speech.show{opacity:1;transform:translateY(0);}' +
      '.dsh-gz-pet-hint{position:absolute;left:50%;top:-22px;transform:translateX(-50%);white-space:nowrap;padding:2px 8px;border-radius:10px;background:rgba(255,255,255,.85);border:1px solid #c9d8ea;color:#2b3a55;font-size:11px;pointer-events:none;}' +
      '.dsh-gz-pet-menu{position:fixed;z-index:100000;min-width:170px;max-width:280px;max-height:calc(100vh - 16px);overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;background:rgba(255,255,255,.98);border:1px solid #c9d8ea;border-radius:10px;box-shadow:0 8px 22px rgba(60,90,130,.25);padding:6px;font-size:13px;color:#2b3a55;pointer-events:auto;user-select:none;}' +
      '.dsh-gz-pet-menu-title{color:#8a99ad;font-size:11px;padding:4px 8px 2px;}' +
      '.dsh-gz-pet-menu-row{display:flex;gap:6px;flex-wrap:wrap;padding:2px 6px 6px;}' +
      '.dsh-gz-pet-menu button{border:1px solid #c9d8ea;background:#f7fbff;border-radius:6px;color:#2b3a55;font-size:12px;cursor:pointer;padding:4px 8px;font-family:inherit;}' +
      '.dsh-gz-pet-menu button.on{background:#dcecff;border-color:#8fb8e8;font-weight:700;}' +
      '.dsh-gz-pet-menu .dsh-gz-pet-hide{width:calc(100% - 12px);margin:2px 6px 4px;text-align:left;color:#b83a3a;}' +
      '.dsh-gz-pet-menu-status{color:#8a99ad;font-size:11px;padding:0 8px 4px;line-height:1.4;word-break:break-all;}' +
      '.dsh-gz-pet-menu-status.bad{color:#b83a3a;}' +
      '.dsh-gz-pet-say{position:absolute;z-index:20;box-sizing:border-box;display:flex;flex-direction:column;gap:4px;padding:8px 10px;background:#fff;border:1px solid #9cc3ea;border-radius:12px;box-shadow:0 6px 18px rgba(90,140,200,.22);pointer-events:auto;user-select:text;-webkit-user-select:text;font-family:"Microsoft YaHei","PingFang SC",sans-serif;}' +
      '.dsh-gz-pet-say-row{display:flex;gap:6px;align-items:center;margin:0;}' +
      '.dsh-gz-pet-say-input{flex:1 1 auto;min-width:0;box-sizing:border-box;border:1px solid #c9d8ea;border-radius:8px;padding:4px 8px;font-size:12px;line-height:1.4;color:#2b3a55;background:#fff;outline:none;font-family:inherit;pointer-events:auto;user-select:text;-webkit-user-select:text;}' +
      '.dsh-gz-pet-say-input:focus{border-color:#7aa8e8;}' +
      '.dsh-gz-pet-say-input:disabled{background:#f5f8fc;color:#8a99ad;}' +
      '.dsh-gz-pet-say-row button{flex:none;border:1px solid #8fb8e8;background:#dcecff;border-radius:8px;color:#2b3a55;font-size:12px;padding:4px 10px;cursor:pointer;font-family:inherit;}' +
      '.dsh-gz-pet-say-row button:disabled{opacity:.6;cursor:default;}' +
      '.dsh-gz-pet-say-err{font-size:11px;line-height:1.3;color:#b83a3a;white-space:normal;word-break:break-word;}' +
      '.dsh-gz-pet-restore{position:fixed;z-index:900;right:18px;bottom:18px;padding:6px 14px;border-radius:16px;border:1px solid #9cc3ea;background:rgba(255,255,255,.92);color:#2b3a55;font-family:"Microsoft YaHei","PingFang SC",sans-serif;font-size:12px;box-shadow:0 4px 14px rgba(60,90,130,.18);cursor:pointer;pointer-events:auto;user-select:none;}' +
      '.dsh-gz-pet-restore:hover{background:#eef6ff;border-color:#7aa8e8;}';
    try {
      if (typeof document !== 'undefined' && !document.querySelector('style[data-gz-css="whale-toolkit/pet.css"]')) {
        const tag = document.createElement('style');
        tag.dataset.gzCss = 'whale-toolkit/pet.css';
        tag.textContent = petCSS;
        (document.head || document.documentElement).appendChild(tag);
      }
    } catch (e) {
      /* 注入样式失败只影响外观 */
    }

    function petLocalGet(key, fallback) {
      try {
        const v = localStorage.getItem(key);
        return v === null || v === undefined ? fallback : v;
      } catch (e) {
        return fallback;
      }
    }
    function petLocalSet(key, value) {
      try {
        localStorage.setItem(key, String(value));
      } catch (e) {
        /* 无痕模式 */
      }
      try {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') window.dispatchEvent(new Event('whale-toolkit-pet-change'));
      } catch (e) {
        /* ignore */
      }
    }

    function petIsNum(v) { return typeof v === 'number' && isFinite(v); }
    function petIsStr(v) { return typeof v === 'string' && v.length > 0; }
    function petNum(v, d) { return petIsNum(v) ? v : d; }
    function petStr(v, d) { return petIsStr(v) ? v : d; }
    function petNormPath(p) { return String(p || '').replace(/\\/g, '/').replace(/^\.\//, ''); }
    function petSafePath(p) {
      if (typeof p !== 'string' || !p.trim()) return null;
      const s = petNormPath(p).trim();
      if (s.charAt(0) === '/' || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) || s.indexOf('..') >= 0 || s.indexOf('\0') >= 0) return null;
      return s;
    }
    /** 角色实际渲染框（canvas 坐标）：pack.body 没有就退回 base 层矩形。 */
    function petRect(v, cv, fallback) {
      const f = fallback || { x: 0, y: 0, w: cv.w, h: cv.h };
      if (!v || typeof v !== 'object') return { x: f.x || 0, y: f.y || 0, w: f.w || cv.w, h: f.h || cv.h };
      return { x: petNum(v.x, f.x || 0), y: petNum(v.y, f.y || 0), w: petNum(v.w, f.w || cv.w), h: petNum(v.h, f.h || cv.h) };
    }
    function petLayer(v, cv, fallback) {
      if (typeof v === 'string') {
        const src = petSafePath(v);
        const f = fallback || { x: 0, y: 0, w: cv.w, h: cv.h };
        return src ? { src, x: f.x, y: f.y, w: f.w, h: f.h, pressedSrc: null } : null;
      }
      if (!v || typeof v !== 'object' || typeof v.src !== 'string') return null;
      const src = petSafePath(v.src);
      if (!src) return null;
      return {
        src,
        x: petNum(v.x, 0), y: petNum(v.y, 0),
        w: petNum(v.w, cv.w), h: petNum(v.h, cv.h),
        pressedSrc: petIsStr(v.pressedSrc) ? petSafePath(v.pressedSrc) : null,
      };
    }
    function petNormPack(raw) {
      const r = raw && typeof raw === 'object' ? raw : {};
      const cv = r.canvas && typeof r.canvas === 'object'
        ? { w: Math.round(petNum(r.canvas.w, 1392)), h: Math.round(petNum(r.canvas.h, 1200)) }
        : { w: 1392, h: 1200 };
      const li = r.layers && typeof r.layers === 'object' ? r.layers : {};
      const layers = { base: petLayer(li.base, cv), handLeft: petLayer(li.handLeft, cv), handRight: petLayer(li.handRight, cv), desk: petLayer(li.desk, cv) };
      const expressions = {};
      // 字符串写的表情图 = 叠在 base 上的一整张图：跟 base 用同一个矩形，
      // 别铺满整块 canvas（canvas 比图高时会把立绘纵向拉长）。
      const exprBox = layers.base || { x: 0, y: 0, w: cv.w, h: cv.h };
      if (r.expressions && typeof r.expressions === 'object') {
        Object.keys(r.expressions).forEach((k) => {
          const layer = petLayer(r.expressions[k], cv, exprBox);
          if (layer) expressions[k] = layer;
        });
      }
      const b = r.bubble && typeof r.bubble === 'object' ? r.bubble : {};
      const ti = b.tail && typeof b.tail === 'object' ? b.tail : {};
      const bw = petNum(b.w, Math.round(cv.w * 0.48));
      const bh = petNum(b.h, Math.round(cv.h * 0.31));
      const bubble = {
        x: petNum(b.x, 0), y: petNum(b.y, 0), w: bw, h: bh,
        background: petStr(b.background, '#ffffff'), borderColor: petStr(b.borderColor, '#9cc3ea'),
        borderWidth: petNum(b.borderWidth, 4), radius: petNum(b.radius, 30),
        titleColor: petStr(b.titleColor, '#2b3a55'), textColor: petStr(b.textColor, '#3a4a60'),
        titleSize: petNum(b.titleSize, 42), fontSize: petNum(b.fontSize, 34), lineHeight: petNum(b.lineHeight, 1.44),
        padding: petStr(b.padding, '22px 34px 18px'), maxChars: petNum(b.maxChars, 700), holdMs: petNum(b.holdMs, 2600),
        shadow: petStr(b.shadow, '0 6px 18px rgba(90, 140, 200, 0.18)'),
        tail: {
          x: petNum(ti.x, Math.round((bw - petNum(ti.w, 60)) / 2)),
          w: petNum(ti.w, 60), h: petNum(ti.h, 46),
          fill: petStr(ti.fill, petStr(b.background, '#ffffff')),
          stroke: petStr(ti.stroke, petStr(b.borderColor, '#9cc3ea')),
          strokeWidth: petNum(ti.strokeWidth, 4),
        },
      };
      const sp = r.speech && typeof r.speech === 'object' ? r.speech : {};
      const speech = {
        x: petNum(sp.x, cv.w - 340), y: petNum(sp.y, 40), w: petNum(sp.w, 330), maxH: petNum(sp.maxH, 330),
        background: petStr(sp.background, '#ffffff'), borderColor: petStr(sp.borderColor, '#f3b7c6'),
        borderWidth: petNum(sp.borderWidth, 3), radius: petNum(sp.radius, 26),
        textColor: petStr(sp.textColor, '#4a3b46'), fontSize: petNum(sp.fontSize, 31), lineHeight: petNum(sp.lineHeight, 1.4),
        padding: petStr(sp.padding, '16px 22px'), maxChars: petNum(sp.maxChars, 170), holdMs: petNum(sp.holdMs, 4200),
        shadow: petStr(sp.shadow, '0 4px 14px rgba(200, 120, 150, 0.16)'),
      };
      const beh = r.behavior && typeof r.behavior === 'object' ? r.behavior : {};
      const be = beh.expressions && typeof beh.expressions === 'object' ? beh.expressions : {};
      const behavior = {
        idleSleepMs: petNum(beh.idleSleepMs, 180000),
        expressions: {
          idle: petStr(be.idle, 'default'),
          thinking: petStr(be.thinking, 'thinking'),
          happy: petStr(be.happy, 'happy'),
          surprised: petStr(be.surprised, 'surprised'),
          sleepy: petStr(be.sleepy, 'sleepy'),
          tool: petStr(be.tool, petStr(be.thinking, 'thinking')),
        },
      };
      const sprites = {};
      if (r.sprites && typeof r.sprites === 'object') {
        Object.keys(r.sprites).forEach((k) => {
          const from = petSafePath(k);
          const to = petSafePath(r.sprites[k]);
          if (from && to) sprites[from] = to;
        });
      }
      return {
        schema: 'whale-pet-pack/1',
        id: petStr(r.id, 'example'),
        name: petStr(r.name, petStr(r.id, '桌宠')),
        canvas: cv, layers, expressions, bubble, speech, behavior,
        reactions: petNormReactions(r.reactions),
        displayScale: petNum(r.displayScale, 1),
        body: petRect(r.body, cv, layers.base || { x: 0, y: 0, w: cv.w, h: cv.h }),
        hit: petHitDeclared(r.hit),
        sprites,
        base: '',
      };
    }
    /** 显示尺寸：宽度按预设 × 包自带 displayScale，高度按 canvas 比例算（整个 stage 等比缩放，不拉伸）。 */
    function petStageMetrics(pack, sizeKey) {
      const cv = pack && pack.canvas && pack.canvas.w > 0 && pack.canvas.h > 0 ? pack.canvas : { w: 1392, h: 1200 };
      const base = PET_SIZES[sizeKey] || PET_SIZES.medium;
      const raw = petNum(pack && pack.displayScale, 1);
      const ds = raw >= 0.4 && raw <= 2.5 ? raw : 1;
      const width = Math.round(base * ds);
      const scale = width / cv.w;
      const height = Math.round(cv.h * scale);
      return { width, height, scale, displayScale: ds };
    }
    function petLayerView(pack, name, pressed) {
      const l = pack && pack.layers && pack.layers[name];
      if (!l) return null;
      return { src: pressed && l.pressedSrc ? l.pressedSrc : l.src, x: l.x, y: l.y, w: l.w, h: l.h };
    }
    function petExprLayer(pack, name) {
      const ex = (pack && pack.expressions) || {};
      if (name && ex[name]) return ex[name];
      return ex.default || null;
    }
    function petEventExpr(pack, name) {
      const map = (pack && pack.behavior && pack.behavior.expressions) || {};
      const ex = (pack && pack.expressions) || {};
      const want = map[name];
      if (want && ex[want]) return want;
      if (ex[name]) return name;
      if (ex.default) return 'default';
      const keys = Object.keys(ex);
      return keys.length ? keys[0] : null;
    }
    function petAssetUrl(pack, rel) {
      const base = pack && pack.base ? pack.base : '';
      const raw = String(rel || '');
      const mapped = pack && pack.sprites && pack.sprites[raw] ? pack.sprites[raw] : raw;
      return PET_BASE + '/' + base + mapped.split('/').map(encodeURIComponent).join('/');
    }
    /** 把 '22px 34px 18px' 这类 CSS 长度按 k 缩放，并给个最小 px（气泡/说话泡内边距用）。 */
    function petScaleCss(s, k, minPx) {
      const min = typeof minPx === 'number' ? minPx : 0;
      return String(s == null ? '' : s).replace(/(-?\d*\.?\d+)px/g, (m, n) => {
        const v = Math.max(min, Number(n) * k);
        return (Math.round(v * 100) / 100) + 'px';
      });
    }
    /** 气泡/说话泡按真实 CSS 像素排（不参与 transform 缩放，字号下限 13/12.5）；
     *  位置锚在角色本体（pack.body）头顶正上方 8px；思考泡/说话泡横向拉长（宽度跟着文字走，
     *  可以超出舞台宽度、最多 screenW-16 / 900px），高度保持矮（约 2–4 行，最长文本最多占屏高 42%）。 */
    function petTextMetrics(pack, scale, opts) {
      const cv = pack.canvas;
      const o = opts && typeof opts === 'object' ? opts : {};
      const screenW = petNum(o.screenW, 1280);
      const screenH = petNum(o.screenH, 800);
      const bText = typeof o.bubbleText === 'string' ? o.bubbleText : '';
      const sText = typeof o.speechText === 'string' ? o.speechText : '';
      const stageW = Math.round(cv.w * scale);
      const stageH = Math.round(cv.h * scale);
      const b = pack.bubble;
      const sp = pack.speech;
      const body = pack.body && pack.body.w > 0 && pack.body.h > 0 ? pack.body : { x: 0, y: 0, w: cv.w, h: cv.h };
      const headTop = Math.round(body.y * scale);
      const headCx = Math.round((body.x + body.w / 2) * scale);
      const gap = 8;
      const anchorBottom = Math.max(0, stageH - headTop + gap);
      const titleSize = Math.max(13, Math.round(b.titleSize * scale));
      const fontB = Math.max(13, Math.round(b.fontSize * scale));
      const lineB = fontB * (b.lineHeight || 1.44);
      const maxBubbleW = Math.max(180, Math.min(screenW - 16, 900));
      const needB = Math.ceil((bText.length + 4) * fontB / 3) + 32;
      const bubbleW = Math.max(120, Math.min(maxBubbleW, Math.round(Math.max(stageW, 420, needB))));
      // 限高：更矮的上限（260px 或屏高 30%），超出在内部滚动（横向加宽、字号不变）
      const bubbleMaxH = Math.max(96, Math.min(260, Math.round(screenH * 0.30)));
      const bubbleLeft = Math.round(headCx - bubbleW / 2);
      const tailW = Math.max(18, Math.round(b.tail.w * scale));
      const tailH = Math.max(12, Math.round(b.tail.h * scale));
      const tailX = Math.max(8, Math.min(Math.round(headCx - bubbleLeft - tailW / 2), bubbleW - tailW - 8));
      const fontS = Math.max(12.5, Math.round(sp.fontSize * scale * 2) / 2);
      const lineS = fontS * (sp.lineHeight || 1.4);
      const maxSpeechW = Math.max(160, Math.min(screenW - 16, 380));
      const needS = Math.ceil((sText.length + 2) * fontS / 2) + 28;
      const speechW = Math.max(140, Math.min(maxSpeechW, Math.round(Math.max(Math.round(sp.w * scale), 200, needS))));
      const speechMaxH = Math.max(90, Math.min(220, Math.round(screenH * 0.28)));
      return {
        stageW, stageH, headTop, headCx, gap,
        bubble: {
          left: bubbleLeft,
          bottom: anchorBottom,
          width: bubbleW,
          maxH: bubbleMaxH,
          borderWidth: Math.max(1, Math.round(b.borderWidth * scale)),
          radius: Math.max(8, Math.round(b.radius * scale)),
          titleSize,
          fontSize: fontB,
          padding: petScaleCss(b.padding, scale, 6),
          tailX, tailW, tailH,
          tailStroke: Math.max(1, Math.round(b.tail.strokeWidth * scale)),
        },
        speech: {
          left: Math.round(headCx - speechW / 2),
          bottom: anchorBottom,
          width: speechW,
          maxH: speechMaxH,
          borderWidth: Math.max(1, Math.round(sp.borderWidth * scale)),
          radius: Math.max(8, Math.round(sp.radius * scale)),
          fontSize: fontS,
          padding: petScaleCss(sp.padding, scale, 5),
        },
      };
    }
    /* ---- 命中区域（点击/拖拽/悬停）：只覆盖角色轮廓，透明处点击穿透 ----
     * 画布坐标下的矩形并集（pack.hit 可手写；不写就按 base 图不透明像素自动算）。
     * 页内浮层把命中矩形转成 CSS clip-path: path(...) 贴在命中 div 上，
     * 被裁掉的透明区域不接收鼠标事件，点下去会穿透到下面的页面。
     * 独立桌面窗口（不在本仓库）也可以按同一套 hit/body 字段自己算命中。 */
    function petHitRectOk(r) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) return false;
      return ['x', 'y', 'w', 'h'].every((k) => petIsNum(r[k])) && r.w > 0 && r.h > 0;
    }
    /** pet.json 里的 hit（{x,y,w,h} 或 {rects:[...]}）→ 画布坐标矩形数组；没写/不合法返回 null。 */
    function petHitDeclared(h) {
      if (!h || typeof h !== 'object' || Array.isArray(h)) return null;
      const clean = (r) => ({ x: r.x, y: r.y, w: r.w, h: r.h });
      if (Array.isArray(h.rects)) {
        const rects = h.rects.filter(petHitRectOk).map(clean);
        return rects.length ? rects : null;
      }
      return petHitRectOk(h) ? [clean(h)] : null;
    }
    /** 矩形并集的外接框（画布坐标）。 */
    function petRectsBox(rects) {
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      (rects || []).forEach((r) => {
        if (!petHitRectOk(r)) return;
        x1 = Math.min(x1, r.x); y1 = Math.min(y1, r.y);
        x2 = Math.max(x2, r.x + r.w); y2 = Math.max(y2, r.y + r.h);
      });
      if (!isFinite(x1) || !isFinite(y1) || x2 <= x1 || y2 <= y1) return null;
      return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    }
    /** 不透明小格蒙版（cols×rows，行优先 0/1）→ 命中矩形（画布坐标）：行内合并连续格，纵向合并同跨度的行。 */
    function petHitRectsFromMask(cells, cols, rows, box) {
      const c = Math.max(0, Math.floor(petNum(cols, 0)));
      const r = Math.max(0, Math.floor(petNum(rows, 0)));
      const b = box && petIsNum(box.w) && petIsNum(box.h) && box.w > 0 && box.h > 0 ? box : null;
      if (!b || !c || !r || !cells || cells.length < c * r) return [];
      const cw = b.w / c, ch = b.h / r;
      const active = new Map();
      const out = [];
      const close = (a) => out.push({ x: b.x + a.c0 * cw, y: b.y + a.r0 * ch, w: (a.c1 - a.c0) * cw, h: (a.r1 - a.r0) * ch });
      for (let row = 0; row < r; row++) {
        const seen = new Set();
        let col = 0;
        while (col < c) {
          if (!cells[row * c + col]) { col++; continue; }
          const c0 = col;
          while (col < c && cells[row * c + col]) col++;
          const key = c0 + ':' + col;
          seen.add(key);
          const a = active.get(key);
          if (a) a.r1 = row + 1;
          else active.set(key, { c0, c1: col, r0: row, r1: row + 1 });
        }
        for (const [key, a] of [...active]) {
          if (!seen.has(key)) { active.delete(key); close(a); }
        }
      }
      for (const a of active.values()) close(a);
      out.sort((p, q) => (p.y - q.y) || (p.x - q.x) || (p.h - q.h));
      return out;
    }
    /** 命中矩形 → CSS clip-path 的 path("...") 字符串（相对 box 左上角，已按 scale 换成 CSS 像素）。 */
    function petHitPath(rects, box, scale) {
      const s = petIsNum(scale) && scale > 0 ? scale : 1;
      const ox = box && petIsNum(box.x) ? box.x : 0;
      const oy = box && petIsNum(box.y) ? box.y : 0;
      const f = (n) => Math.round(n * 100) / 100;
      const parts = [];
      for (const rect of rects || []) {
        if (!petHitRectOk(rect)) continue;
        const x1 = f((rect.x - ox) * s), y1 = f((rect.y - oy) * s);
        const x2 = f((rect.x + rect.w - ox) * s), y2 = f((rect.y + rect.h - oy) * s);
        if (x2 <= x1 || y2 <= y1) continue;
        parts.push('M' + x1 + ' ' + y1 + 'H' + x2 + 'V' + y2 + 'H' + x1 + 'Z');
      }
      return parts.length ? 'path("' + parts.join(' ') + '")' : '';
    }
    /** 点 (x,y) 在不在命中矩形并集里（画布坐标，给独立窗口/测试用）。 */
    function petHitTest(rects, x, y) {
      if (!petIsNum(x) || !petIsNum(y)) return false;
      for (const r of rects || []) {
        if (!petHitRectOk(r)) continue;
        if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return true;
      }
      return false;
    }
    /** 命中区域初始值（纯函数）：写了 hit 用它；没写先用 body（角色本体框）→ base 层框 → canvas 兜底，
     *  auto=true 表示浏览器里读完 base 图透明像素后会换成更贴轮廓的矩形。 */
    function petHitInit(pack) {
      const cv = (pack && pack.canvas) || { w: 1392, h: 1200 };
      const declared = pack && Array.isArray(pack.hit) && pack.hit.length ? pack.hit : null;
      if (declared) {
        const box = petRectsBox(declared);
        if (box) return { box, rects: declared, clip: true, auto: false };
      }
      const body = pack && pack.body;
      if (body && petIsNum(body.w) && petIsNum(body.h) && body.w > 0 && body.h > 0) {
        const rect = { x: petNum(body.x, 0), y: petNum(body.y, 0), w: body.w, h: body.h };
        return { box: rect, rects: [rect], clip: false, auto: true };
      }
      const bl = pack && pack.layers && pack.layers.base;
      if (bl && petIsNum(bl.w) && petIsNum(bl.h) && bl.w > 0 && bl.h > 0) {
        const rect = { x: petNum(bl.x, 0), y: petNum(bl.y, 0), w: bl.w, h: bl.h };
        return { box: rect, rects: [rect], clip: false, auto: true };
      }
      const rect = { x: 0, y: 0, w: petNum(cv.w, 1392), h: petNum(cv.h, 1200) };
      return { box: rect, rects: [rect], clip: false, auto: true };
    }
    /** 读 base 图的不透明像素，压成 cols×rows 的 0/1 蒙版；拿不到 canvas/图片（老浏览器、测试环境）回调 null。 */
    function petLoadHitCells(pack, cols, rows, done) {
      if (typeof Image !== 'function' || typeof document === 'undefined' || typeof document.createElement !== 'function') {
        done(null);
        return () => {};
      }
      const base = pack && pack.layers && pack.layers.base;
      if (!base || !(base.w > 0) || !(base.h > 0)) { done(null); return () => {}; }
      let cancelled = false;
      const img = new Image();
      img.onload = () => {
        if (cancelled) return;
        try {
          const canvas = document.createElement('canvas');
          canvas.width = cols; canvas.height = rows;
          const ctx = canvas.getContext && canvas.getContext('2d');
          if (!ctx || typeof ctx.drawImage !== 'function' || typeof ctx.getImageData !== 'function') { done(null); return; }
          ctx.clearRect(0, 0, cols, rows);
          if ('imageSmoothingEnabled' in ctx) ctx.imageSmoothingEnabled = true;
          if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, cols, rows);
          const data = ctx.getImageData(0, 0, cols, rows).data;
          const cells = new Uint8Array(cols * rows);
          for (let i = 0; i < cols * rows; i++) cells[i] = data[i * 4 + 3] >= 24 ? 1 : 0;
          if (!cancelled) done({ cols, rows, cells, box: { x: base.x, y: base.y, w: base.w, h: base.h } });
        } catch (e) {
          if (!cancelled) done(null);
        }
      };
      img.onerror = () => { if (!cancelled) done(null); };
      try { img.src = petAssetUrl(pack, base.src); } catch (e) { done(null); return () => {}; }
      return () => { cancelled = true; };
    }

    function petPackUrl(id, file) {
      return PET_BASE + '/packs/' + encodeURIComponent(id) + '/' + file;
    }
    function petFallbackPack() {
      const pack = petNormPack(PET_FALLBACK_PACK);
      pack.base = 'packs/example/';
      return pack;
    }
    function loadPetPack(id) {
      const want = /^[a-z0-9][a-z0-9_-]{0,31}$/.test(String(id || '')) ? String(id) : 'example';
      return fetch(petPackUrl(want, 'pet.json'), { cache: 'no-store' }).then((res) => {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      }).then((raw) => {
        const pack = petNormPack(raw);
        if (!pack.layers.base) throw new Error('角色包缺 base 图层');
        pack.id = want;
        pack.base = 'packs/' + encodeURIComponent(want) + '/';
        return pack;
      });
    }

    /** 桌宠状态机：和 workspace 版 app.js 同一套口径（思考/说话/工具/表情/空闲困）。 */
    function createPetEngine(setUi) {
      const st = { expr: null, bubbleOn: false, bubbleTitle: '', bubbleBuf: '', bubbleKind: '', speechOn: false, speechBuf: '', speechDone: false, speechKind: '', lastEventAt: Date.now(), leftDown: false, rightDown: false, sleeping: false, action: '', actionSeq: 0, pokeCount: 0, lastPokeAt: -1e9, lastFidgetAt: -1e9, react: { streak: 0, lastAt: -1e9, lastReactAt: -1e9, faintUntil: 0 }, reactInfo: { streak: 0, reaction: null, region: 'other' } };
      const timers = { bubble: null, bubbleClear: null, speech: null, exprBack: null };
      let pack = null;
      let emitTimer = null;
      let lineCursor = {};
      function snapshot() {
        return { expr: st.expr, bubbleOn: st.bubbleOn, bubbleTitle: st.bubbleTitle, bubbleText: st.bubbleBuf, bubbleKind: st.bubbleKind, speechOn: st.speechOn, speechText: st.speechBuf, leftDown: st.leftDown, rightDown: st.rightDown, sleeping: st.sleeping, action: st.action, actionSeq: st.actionSeq };
      }
      function emit(now) {
        if (now) {
          if (emitTimer) { clearTimeout(emitTimer); emitTimer = null; }
          setUi(snapshot());
          return;
        }
        if (emitTimer) return;
        emitTimer = setTimeout(() => { emitTimer = null; setUi(snapshot()); }, 40);
      }
      function evName(key) { return petEventExpr(pack, key); }
      function setExpr(name) {
        if (!pack || !name || st.expr === name) return;
        st.expr = name;
        emit();
      }
      function showBubble(kind, title) {
        st.bubbleKind = kind;
        st.bubbleTitle = title;
        st.bubbleOn = true;
      }
      function hideBubble() {
        st.bubbleOn = false;
        clearTimeout(timers.bubbleClear);
        timers.bubbleClear = setTimeout(() => { if (!st.bubbleOn) { st.bubbleBuf = ''; emit(); } }, 300);
        emit();
      }
      function armBubbleHold() {
        clearTimeout(timers.bubble);
        timers.bubble = setTimeout(() => { if (st.bubbleOn) hideBubble(); }, pack ? pack.bubble.holdMs : 2600);
      }
      function pushReasoning(delta) {
        if (!delta || !pack) return;
        if (!st.bubbleOn || st.bubbleKind !== 'reasoning') {
          if (st.bubbleKind !== 'reasoning') st.bubbleBuf = '';
          showBubble('reasoning', '思考中');
        }
        st.bubbleBuf += delta;
        if (st.bubbleBuf.length > pack.bubble.maxChars) st.bubbleBuf = st.bubbleBuf.slice(-pack.bubble.maxChars);
        st.bubbleBuf = st.bubbleBuf.replace(/^\s+/, '');
        armBubbleHold();
        emit();
      }
      function pushTool(name, phase) {
        if (phase !== 'start' || !pack) return;
        showBubble('tool', '调用工具');
        st.bubbleBuf = (name || '工具') + ' …';
        armBubbleHold();
        emit();
      }
      function hideSpeech() {
        st.speechOn = false;
        clearTimeout(timers.speech);
        timers.speech = setTimeout(() => { if (!st.speechOn) { st.speechBuf = ''; st.speechDone = false; st.speechKind = ''; emit(); } }, 300);
        emit();
      }
      /** 反应台词池里取下一句（每类池自己的轮换游标，按出现顺序循环）。 */
      function nextLine(poolKey) {
        const pool = petReactionPool(pack, poolKey);
        const cur = lineCursor[pool.key] || 0;
        lineCursor[pool.key] = cur + 1;
        return pool.lines[cur % pool.lines.length];
      }
      /** 冒一句短话（戳/拖/说话泡用；不是流式正文，正文来了会顶掉）。 */
      function sayLine(line, ms) {
        if (!line) return;
        st.speechKind = 'react';
        st.speechDone = false;
        st.speechBuf = String(line);
        st.speechOn = true;
        clearTimeout(timers.speech);
        timers.speech = setTimeout(hideSpeech, Math.max(600, petNum(ms, 2600)));
        emit();
      }
      /** 从台词池取一句冒出来（sayWait / sayDone 等），返回说出口的那句。 */
      function sayPool(poolKey, ms) {
        if (!pack) return '';
        const line = nextLine(poolKey || 'sayWait');
        sayLine(line, ms || 2800);
        return line;
      }
      function pushSpeech(delta) {
        if (!delta || !pack) return;
        const max = Math.max(20, Math.floor(pack.speech.maxChars));
        // 上一句是反应台词（不是流式正文）→ 清掉，别把正文接在台词后面
        if (st.speechKind !== 'stream') { st.speechBuf = ''; st.speechDone = false; st.speechKind = 'stream'; }
        // 说话泡只留开头（第一段/前 N 字）：到上限截断并加「…」，后面来的增量不再追加，绝不取尾巴
        if (!st.speechDone) {
          const next = (st.speechBuf + delta).replace(/^\s+/, '');
          if (next.length > max) {
            st.speechBuf = next.slice(0, Math.max(1, max - 1)).replace(/\s+$/, '') + '…';
            st.speechDone = true;
          } else {
            st.speechBuf = next;
          }
        }
        st.speechOn = true;
        clearTimeout(timers.speech);
        timers.speech = setTimeout(hideSpeech, pack.speech.holdMs);
        emit();
      }
      function flashExpr(name, ms, backName) {
        if (!name || !pack) return;
        setExpr(name);
        clearTimeout(timers.exprBack);
        timers.exprBack = setTimeout(() => {
          if (pack && Date.now() - st.lastEventAt < pack.behavior.idleSleepMs) setExpr(backName || evName('happy'));
        }, ms);
      }
      /** 从候选表情里挑一个包真有的（表情图不同的）；都没有就返回 null。 */
      function pickExpr(names, excludeSrc) {
        const ex = (pack && pack.expressions) || {};
        const hit = [];
        names.forEach((k) => {
          if (ex[k] && ex[k].src && ex[k].src !== excludeSrc) hit.push(k);
        });
        return hit.length ? hit[Math.floor(Math.random() * hit.length)] : null;
      }
      /** 被戳：连击状态机（petReactStep）。opts:{ region, mood }。返回这次有没有反应（弹一下、出字或换表情）。 */
      function poke(opts) {
        if (!pack) return false;
        const o = opts && typeof opts === 'object' ? opts : {};
        const now = Date.now();
        const region = typeof o.region === 'string' && o.region ? o.region : 'other';
        const mood = o.mood || null;
        const step = petReactStep(st.react, now, mood);
        st.react = step.next;
        st.lastEventAt = now;
        st.sleeping = false;
        st.action = 'poke';
        st.actionSeq += 1;
        st.reactInfo = { streak: step.count || 0, reaction: step.reaction || null, region };
        if (step.action === 'ignore') { emit(); return false; }
        const reaction = step.reaction || 'poke';
        const tired = !!(step.thresholds && step.thresholds.tired);
        const poolKey = reaction === 'poke' ? (tired ? 'tired' : petRegionPoolKey(region)) : reaction;
        const line = nextLine(poolKey);
        const exprName = petReactionExpr(pack, reaction, mood);
        if (reaction === 'dead') {
          // 装死：表情停在 sleepy，只回一句极短的；10 秒内点一下叫醒（reaction:'wake'）
          clearTimeout(timers.exprBack);
          sayLine(line, 2400);
          if (exprName) setExpr(exprName);
        } else {
          sayLine(line, 2600);
          const holdMs = reaction === 'angry' ? 1800 : reaction === 'shy' ? 1600 : reaction === 'wake' ? 1000 : 1200;
          if (exprName) flashExpr(exprName, holdMs);
        }
        emit();
        return true;
      }
      /** 双击：跳一下 / 转个圈（表情走 reactions.expr.double，默认 surprised）。 */
      function jump() {
        if (!pack) return;
        st.lastEventAt = Date.now();
        st.sleeping = false;
        st.action = 'jump';
        st.actionSeq += 1;
        const pick = petReactionExpr(pack, 'double', null);
        if (pick) flashExpr(pick, 1100);
        emit();
      }
      /** 拖拽松手：闪一下「被拎起来」的表情（reactions.expr.drag，默认 surprised）。 */
      function drag() {
        if (!pack) return;
        st.lastEventAt = Date.now();
        st.sleeping = false;
        const pick = petReactionExpr(pack, 'drag', null);
        if (pick) flashExpr(pick, 1000);
        emit();
      }
      /** 待机小动作：闲着时随机闪一下别的表情；静态包（只有一张图）自动没有。 */
      function fidget() {
        if (!pack) return false;
        const now = Date.now();
        if (now - st.lastFidgetAt < 2200) return false;
        const idle = evName('idle');
        const idleSrc = pack.expressions[idle] ? pack.expressions[idle].src : '';
        if (st.speechOn || st.bubbleOn || st.expr !== idle || st.sleeping) return false;
        const pick = pickExpr(['thinking', 'surprised', 'shy', 'happy'], idleSrc);
        if (!pick) return false;
        st.lastFidgetAt = now;
        flashExpr(pick, 700 + Math.floor(Math.random() * 400), idle);
        return true;
      }
      function handle(ev) {
        if (!ev || !ev.type || !pack) return;
        st.lastEventAt = Date.now();
        if (st.sleeping) { st.sleeping = false; setExpr(evName('happy')); }
        switch (ev.type) {
          case 'reasoning':
            pushReasoning(ev.text || '');
            setExpr(evName('thinking'));
            break;
          case 'text':
            if (ev.text) { pushSpeech(ev.text); setExpr(evName('happy')); }
            break;
          case 'tool':
            pushTool(ev.name, ev.phase);
            setExpr(evName('tool'));
            break;
          case 'turn':
            if (ev.phase === 'start') {
              st.bubbleBuf = '';
              hideSpeech();
              setExpr(evName('thinking'));
              emit();
            } else if (ev.phase === 'end') {
              armBubbleHold();
              if (!st.speechOn) setExpr(evName('happy'));
            }
            break;
          case 'user':
            flashExpr(evName('surprised'), 1300);
            break;
          default:
            break;
        }
      }
      function tick() {
        if (!pack) return;
        if (!st.sleeping && Date.now() - st.lastEventAt >= pack.behavior.idleSleepMs) {
          st.sleeping = true;
          setExpr(evName('sleepy'));
          hideSpeech();
          emit();
        }
      }
      function reset() {
        clearTimeout(timers.bubble); clearTimeout(timers.bubbleClear); clearTimeout(timers.speech); clearTimeout(timers.exprBack);
        st.bubbleOn = false; st.bubbleBuf = ''; st.bubbleTitle = ''; st.bubbleKind = '';
        st.speechOn = false; st.speechBuf = ''; st.speechDone = false; st.speechKind = '';
        st.leftDown = false; st.rightDown = false;
        st.sleeping = false; st.action = '';
        st.react = { streak: 0, lastAt: -1e9, lastReactAt: -1e9, faintUntil: 0 };
        st.reactInfo = { streak: 0, reaction: null, region: 'other' };
        lineCursor = {};
        st.lastEventAt = Date.now();
        st.expr = pack ? evName('idle') : null;
        emit(true);
      }
      function setPack(next) {
        pack = next || null;
        reset();
      }
      function setHands(leftDown, rightDown) {
        if (st.leftDown === !!leftDown && st.rightDown === !!rightDown) return;
        st.leftDown = !!leftDown;
        st.rightDown = !!rightDown;
        emit();
      }
      function dispose() {
        clearTimeout(timers.bubble); clearTimeout(timers.bubbleClear); clearTimeout(timers.speech); clearTimeout(timers.exprBack); clearTimeout(emitTimer);
        emitTimer = null;
      }
      return { setPack, getPack: () => pack, handle, tick, reset, setHands, poke, jump, drag, say: sayLine, sayPool, reactInfo: () => st.reactInfo, fidget, dispose };
    }

    // 当前会话 id（由 HeaderActions 报进来）：桌宠只跟这个会话 + 它的子代理。
    let petSessionId = '';
    const petSessionListeners = new Set();
    function setPetSessionId(id) {
      const next = String(id || '');
      if (next === petSessionId) return;
      petSessionId = next;
      petSessionListeners.forEach((fn) => { try { fn(next); } catch (e) { /* ignore */ } });
    }
    function usePetSessionId() {
      const [sid, setSid] = useState(petSessionId);
      useEffect(() => {
        const fn = (v) => setSid(v);
        petSessionListeners.add(fn);
        fn(petSessionId);
        return () => { petSessionListeners.delete(fn); };
      }, []);
      return sid;
    }

    function PetOverlay() {
      const [enabled, setEnabled] = useState(() => featureFlags.pet !== false && petLocalGet(PET_KEYS.show, '0') === '1');
      // 桌宠模块 / 功能开关有没有开：模块停用（或 pet.enabled=false）时浮层整个不显示、也不连 SSE
      const [moduleOn, setModuleOn] = useState(() => featureFlags.pet !== false);
      const active = enabled && moduleOn;
      const [packId, setPackId] = useState(() => petLocalGet(PET_KEYS.pack, 'example'));
      const [sizeKey, setSizeKey] = useState(() => petLocalGet(PET_KEYS.size, 'medium'));
      const [pack, setPack] = useState(null);
      const [packList, setPackList] = useState(PET_FALLBACK_LIST);
      const [hitShape, setHitShape] = useState(null);
      const [ui, setUi] = useState({ expr: null, bubbleOn: false, bubbleTitle: '', bubbleText: '', bubbleKind: '', speechOn: false, speechText: '', leftDown: false, rightDown: false, sleeping: false, action: '', actionSeq: 0 });
      const [hover, setHover] = useState(false);
      const [pressing, setPressing] = useState(false);
      const [pos, setPos] = useState(() => {
        try {
          const raw = localStorage.getItem(PET_KEYS.pos);
          const p = raw ? JSON.parse(raw) : null;
          return p && isFinite(p.x) && isFinite(p.y) ? { x: Number(p.x), y: Number(p.y) } : null;
        } catch (e) {
          return null;
        }
      });
      const [menu, setMenu] = useState(null);
      const [hiddenTab, setHiddenTab] = useState(() => petLocalGet(PET_KEYS.show, '0') !== '1' && petLocalGet(PET_KEYS.hidden, '0') === '1');
      const [desk, setDesk] = useState(null);
      const [deskBusy, setDeskBusy] = useState(false);
      const [followSel, setFollowSel] = useState(() => petReadFollow());
      const [sessionOpts, setSessionOpts] = useState([]);
      const [sayBox, setSayBox] = useState(null);
      const sid = usePetSessionId();
      // 选了指定会话就只看它（+子代理），空串 = 跟随当前页面会话
      const follow = petFollowTarget(followSel, sid);
      const engineRef = useRef(null);
      if (!engineRef.current) engineRef.current = createPetEngine(setUi);
      const wrapRef = useRef(null);
      const posRef = useRef(pos);
      posRef.current = pos;
      const dragRef = useRef(null);
      const menuRef = useRef(null);
      const clickTimerRef = useRef(null);
      const inertiaRef = useRef(0);
      const moodRef = useRef(null);

      // 开关 / 形态 / 大小：设置页或右键菜单改了都能马上生效（同窗口用自定义事件，跨标签页用 storage）
      useEffect(() => {
        const sync = () => {
          const on = featureFlags.pet !== false && petLocalGet(PET_KEYS.show, '0') === '1';
          if (on) {
            try { localStorage.removeItem(PET_KEYS.hidden); } catch (e) { /* ignore */ }
          }
          setEnabled(on);
          setHiddenTab(!on && petLocalGet(PET_KEYS.hidden, '0') === '1');
          setPackId(petLocalGet(PET_KEYS.pack, 'example'));
          setSizeKey(petLocalGet(PET_KEYS.size, 'medium'));
          setFollowSel(petReadFollow());
        };
        window.addEventListener('whale-toolkit-pet-change', sync);
        window.addEventListener('storage', sync);
        return () => {
          window.removeEventListener('whale-toolkit-pet-change', sync);
          window.removeEventListener('storage', sync);
        };
      }, []);

      useEffect(() => {
        let cancelled = false;
        request('/pet/status').then((s) => { if (!cancelled) setModuleOn(!!(s && s.enabled)); }).catch(() => {});
        return () => { cancelled = true; };
      }, []);

      // 右键菜单打开时查一次桌面桌宠窗口状态
      useEffect(() => {
        if (!menu || !enabled) return undefined;
        let cancelled = false;
        request('/api/pet/desktop').then((s) => { if (!cancelled) setDesk(s || null); }).catch(() => {});
        request('/api/sessions?limit=50').then((d) => {
          if (cancelled) return;
          const list = d && Array.isArray(d.sessions) ? d.sessions.filter((s) => s && typeof s.id === 'string') : [];
          setSessionOpts(list);
        }).catch(() => {});
        return () => { cancelled = true; };
      }, [menu, enabled]);

      const showInDsh = () => {
        petLocalSet(PET_KEYS.hidden, '0');
        petLocalSet(PET_KEYS.show, '1');
        setMenu(null);
      };
      const hideInDsh = () => {
        petLocalSet(PET_KEYS.hidden, '1');
        petLocalSet(PET_KEYS.show, '0');
        setMenu(null);
      };
      const openDeskWindow = async () => {
        if (deskBusy) return;
        setDeskBusy(true);
        const server = (typeof location !== 'undefined' && location.origin) || '';
        try {
          const r = await request('/api/pet/desktop/open', { body: { sessionId: follow || '', server } });
          setDesk(r || { running: true });
          setMenu(null);
        } catch (e) {
          setDesk((d) => Object.assign({}, d || {}, { running: false, error: String((e && e.message) || e) }));
        } finally {
          setDeskBusy(false);
        }
      };
      const closeDeskWindow = async (backToDsh) => {
        if (deskBusy) return;
        setDeskBusy(true);
        try {
          await request('/api/pet/desktop/close', { body: {} });
          setDesk({ running: false });
          if (backToDsh) {
            petLocalSet(PET_KEYS.hidden, '0');
            petLocalSet(PET_KEYS.show, '1');
          }
          setMenu(null);
        } catch (e) {
          setDesk((d) => Object.assign({}, d || {}, { error: String((e && e.message) || e) }));
        } finally {
          setDeskBusy(false);
        }
      };

      useEffect(() => () => { engineRef.current.dispose(); }, []);

      useEffect(() => {
        if (!active) return undefined;
        let cancelled = false;
        loadPetPack(packId).catch(() => petFallbackPack()).then((next) => { if (!cancelled) setPack(next); });
        return () => { cancelled = true; };
      }, [active, packId]);

      useEffect(() => {
        if (!active) return undefined;
        let cancelled = false;
        fetch(PET_BASE + '/packs/index.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((idx) => {
          if (cancelled || !idx || !Array.isArray(idx.packs)) return;
          const list = idx.packs.filter((p) => p && typeof p.id === 'string').map((p) => ({ id: p.id, name: p.name || p.id }));
          if (list.length) setPackList(list);
        }).catch(() => {});
        return () => { cancelled = true; };
      }, [active]);

      // 情绪数值 + 精力档（GET /api/mood，缓存 25s）：拿不到就退回默认阈值，不报错、不卡戳
      useEffect(() => {
        if (!active) return undefined;
        let stopped = false;
        const pull = (force) => {
          petLoadMood(force).then((st) => { if (!stopped && st) moodRef.current = st; }).catch(() => {});
        };
        pull(true);
        const t = setInterval(() => pull(false), PET_MOOD_TTL_MS);
        return () => { stopped = true; clearInterval(t); };
      }, [active]);

      useEffect(() => {
        const eng = engineRef.current;
        if (!active || !pack) { eng.setPack(null); return undefined; }
        eng.setPack(pack);
        return () => { eng.setPack(null); };
      }, [active, pack]);

      // 命中区域：包里写了 hit 就直接用；没写就读 base 图的不透明像素（48 列小蒙版 → 矩形并集 → clip-path），
      // 透明处不接收鼠标事件（点下去穿透到页面）；读不到像素（无 canvas / 图没加载）就用 body 框兜底。
      useEffect(() => {
        if (!active || !pack) { setHitShape(null); return undefined; }
        setHitShape(null);
        if (pack.hit && pack.hit.length) return undefined;
        const baseLayer = pack.layers && pack.layers.base;
        if (!baseLayer) return undefined;
        const cols = 48;
        const rows = Math.max(8, Math.min(64, Math.round(cols * (baseLayer.h / Math.max(1, baseLayer.w)))));
        const stop = petLoadHitCells(pack, cols, rows, (res) => {
          if (!res) return;
          const rects = petHitRectsFromMask(res.cells, res.cols, res.rows, res.box);
          if (rects.length) setHitShape({ pack, box: res.box, rects, clip: true });
        });
        return () => { try { stop(); } catch (e) { /* ignore */ } };
      }, [active, pack]);

      // 同源 SSE：跟随选中的会话（+它的子代理）；空串=跟随当前页面会话，拿不到就不连
      // 切换会话时 effect 重建：cleanup 里 engine.reset() 先清空气泡/说话状态再重连
      useEffect(() => {
        if (!active || !pack || !follow) return undefined;
        let es = null;
        let retry = null;
        let stopped = false;
        engineRef.current.reset();
        const open = () => {
          if (stopped) return;
          try {
            es = new EventSource(petStreamUrl(follow));
          } catch (e) {
            retry = setTimeout(open, 3000);
            return;
          }
          es.onmessage = (ev) => {
            let data = null;
            try { data = JSON.parse(ev.data); } catch (e) { return; }
            engineRef.current.handle(data);
          };
          es.onerror = () => {
            if (stopped) return;
            if (es && es.readyState === 2) {
              try { es.close(); } catch (e) { /* ignore */ }
              es = null;
              retry = setTimeout(open, 3000);
            }
          };
        };
        open();
        return () => {
          stopped = true;
          if (retry) clearTimeout(retry);
          if (es) { try { es.close(); } catch (e) { /* ignore */ } }
          engineRef.current.reset();
        };
      }, [active, pack, follow]);

      useEffect(() => {
        if (!active || !pack) return undefined;
        const t = setInterval(() => engineRef.current.tick(), 5000);
        return () => clearInterval(t);
      }, [active, pack]);

      // 键鼠联动（只在有按下态的形态：有 pressedSrc 的左右手才跟真键盘鼠标走）
      useEffect(() => {
        if (!active || !pack) return undefined;
        const hl = pack.layers && pack.layers.handLeft;
        const hr = pack.layers && pack.layers.handRight;
        if (!((hl && hl.pressedSrc) || (hr && hr.pressedSrc))) return undefined;
        let anyKey = false;
        let lbutton = false;
        let rbutton = false;
        const apply = () => engineRef.current.setHands(anyKey || lbutton, anyKey || rbutton);
        const onKeyDown = (e) => { if (e && e.repeat) return; anyKey = true; apply(); };
        const onKeyUp = () => { anyKey = false; apply(); };
        const onMouseDown = (e) => { if (e && e.button === 0) lbutton = true; else if (e && e.button === 2) rbutton = true; apply(); };
        const onMouseUp = (e) => { if (e && e.button === 0) lbutton = false; else if (e && e.button === 2) rbutton = false; apply(); };
        const onBlur = () => { anyKey = false; lbutton = false; rbutton = false; apply(); };
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('keyup', onKeyUp, true);
        window.addEventListener('mousedown', onMouseDown, true);
        window.addEventListener('mouseup', onMouseUp, true);
        window.addEventListener('blur', onBlur);
        return () => {
          window.removeEventListener('keydown', onKeyDown, true);
          window.removeEventListener('keyup', onKeyUp, true);
          window.removeEventListener('mousedown', onMouseDown, true);
          window.removeEventListener('mouseup', onMouseUp, true);
          window.removeEventListener('blur', onBlur);
          engineRef.current.setHands(false, false);
        };
      }, [active, pack]);

      useEffect(() => {
        if (!menu) return undefined;
        const close = (e) => {
          if (menuRef.current && e && e.target && menuRef.current.contains(e.target)) return;
          setMenu(null);
        };
        window.addEventListener('mousedown', close, true);
        return () => window.removeEventListener('mousedown', close, true);
      }, [menu]);

      // 拆掉时清掉单击计时和拖拽惯性
      useEffect(() => () => {
        if (clickTimerRef.current) { clearTimeout(clickTimerRef.current); clickTimerRef.current = null; }
        if (inertiaRef.current) {
          try { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(inertiaRef.current); } catch (e) { /* ignore */ }
          clearTimeout(inertiaRef.current);
          inertiaRef.current = 0;
        }
      }, []);

      // 3D 跟随鼠标：轻微 rotateX/rotateY（拖拽时不抖）
      useEffect(() => {
        if (!active) return undefined;
        let raf = 0;
        let last = null;
        const applyTilt = () => {
          raf = 0;
          const el = wrapRef.current;
          if (!el || !last) return;
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) return;
          const nx = Math.max(-1, Math.min(1, (last.clientX - (r.left + r.width / 2)) / ((window.innerWidth || 1280) / 2)));
          const ny = Math.max(-1, Math.min(1, (last.clientY - (r.top + r.height / 2)) / ((window.innerHeight || 800) / 2)));
          el.style.setProperty('--pet-ry', (nx * 6).toFixed(2) + 'deg');
          el.style.setProperty('--pet-rx', (-ny * 4).toFixed(2) + 'deg');
        };
        const onMove = (e) => {
          if (dragRef.current) return;
          last = e;
          if (typeof window.requestAnimationFrame === 'function') {
            if (!raf) raf = window.requestAnimationFrame(applyTilt);
          } else {
            applyTilt();
          }
        };
        const reset = () => {
          const el = wrapRef.current;
          if (!el) return;
          el.style.setProperty('--pet-rx', '0deg');
          el.style.setProperty('--pet-ry', '0deg');
        };
        window.addEventListener('pointermove', onMove, { passive: true });
        window.addEventListener('blur', reset);
        return () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('blur', reset);
          if (raf && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(raf);
        };
      }, [active]);

      // 待机小动作：4.5–9 秒随机闪一下别的表情（只有多表情的包才动；静态立绘包内部自动 no-op）
      useEffect(() => {
        if (!active || !pack) return undefined;
        const keys = Object.keys((pack && pack.expressions) || {});
        if (keys.length < 2) return undefined;
        let stopped = false;
        let t = null;
        const schedule = () => {
          t = setTimeout(() => {
            t = null;
            if (stopped) return;
            try {
              if (typeof document === 'undefined' || !document.hidden) engineRef.current.fidget();
            } catch (e) { /* ignore */ }
            schedule();
          }, 4500 + Math.floor(Math.random() * 4500));
        };
        schedule();
        return () => {
          stopped = true;
          if (t) clearTimeout(t);
        };
      }, [active, pack]);

      if (!moduleOn) return null;
      if (!enabled || !pack) {
        // 从桌宠右键菜单点「隐藏」后留一个角标把桌宠叫回来（设置页的桌宠开关也能重新打开）
        if (enabled || !hiddenTab) return null;
        const restore = h('button', { className: 'dsh-gz-pet-restore', onClick: showInDsh, title: '把桌宠叫回来' }, '显示桌宠');
        try {
          if (typeof document !== 'undefined') {
            const rd = require('react-dom');
            if (rd && typeof rd.createPortal === 'function') return rd.createPortal(restore, document.body);
          }
        } catch (e) { /* 退回原地渲染 */ }
        return restore;
      }

      const cv = pack.canvas;
      const metrics = petStageMetrics(pack, sizeKey);
      const width = metrics.width;
      const scale = metrics.scale;
      const height = metrics.height;
      const wrapStyle = pos ? { left: pos.x + 'px', top: pos.y + 'px' } : { right: '18px', bottom: '18px' };
      const base = petLayerView(pack, 'base', false);
      const face = petExprLayer(pack, ui.expr);
      const handL = petLayerView(pack, 'handLeft', ui.leftDown);
      const handR = petLayerView(pack, 'handRight', ui.rightDown);
      const deskLayer = petLayerView(pack, 'desk', false);
      const b = pack.bubble;
      const sp = pack.speech;
      const viewportW = (typeof window !== 'undefined' && window.innerWidth) || 1280;
      const viewportH = (typeof window !== 'undefined' && window.innerHeight) || 800;
      const tm = petTextMetrics(pack, scale, { screenW: viewportW, screenH: viewportH, bubbleText: ui.bubbleText, speechText: ui.speechText });
      const wrapLeftPx = pos ? pos.x : (viewportW - 18 - width);
      const wrapTopPx = pos ? pos.y : (viewportH - 18 - height);
      const clampLeftPx = (l, w) => Math.max(8, Math.min(wrapLeftPx + l, Math.max(8, viewportW - 8 - w))) - wrapLeftPx;
      const bubbleLeftPx = clampLeftPx(tm.bubble.left, tm.bubble.width);
      const speechLeftPx = clampLeftPx(tm.speech.left, tm.speech.width);
      const bubbleTailLeft = Math.max(8, Math.min(tm.bubble.tailX + (bubbleLeftPx - tm.bubble.left), Math.max(8, tm.bubble.width - tm.bubble.tailW - 8)));
      const availTopPx = Math.max(80, wrapTopPx + tm.stageH - tm.bubble.bottom - 8);
      const bubbleMaxHPx = Math.max(70, Math.min(tm.bubble.maxH, availTopPx));
      const speechMaxHPx = Math.max(70, Math.min(tm.speech.maxH, availTopPx));
      // 角色层按真实 CSS 像素摆（不再用 transform: scale 缩小大图）：配 2x 缩小版 sprites 更清晰
      const layerStyle = (layer) => ({ left: (layer.x * scale) + 'px', top: (layer.y * scale) + 'px', width: (layer.w * scale) + 'px', height: (layer.h * scale) + 'px', objectFit: 'contain', objectPosition: 'center bottom' });
      // 点击/拖拽命中：贴合角色轮廓的矩形（包里写了 hit 用它；否则 base 透明像素算出来的 clip-path；兜底 body 框）
      const hit = hitShape && hitShape.pack === pack ? hitShape : petHitInit(pack);
      const hitStyle = { left: hit.box.x * scale + 'px', top: hit.box.y * scale + 'px', width: hit.box.w * scale + 'px', height: hit.box.h * scale + 'px' };
      if (hit.clip) {
        const hitClip = petHitPath(hit.rects, hit.box, scale);
        if (hitClip) { hitStyle.clipPath = hitClip; hitStyle.WebkitClipPath = hitClip; }
      }
      const mood = ui.speechOn ? 'talk' : (ui.bubbleOn ? (ui.bubbleKind === 'tool' ? 'tool' : 'think') : (ui.sleeping ? 'sleep' : 'idle'));
      // 同一时间只显示一个气泡：说话泡优先，思考泡让位；两个都锚在本体头顶上方
      const showSpeech = !!ui.speechOn;
      const showBubble = !showSpeech && !!ui.bubbleOn;
      // 双击弹出来的小输入框：挂在 wrap 里（hit div 之外，不受 clip-path 影响），pointer-events:auto 单独打开
      const sayEl = sayBox
        ? (() => {
            const sayW = 248;
            const sayLeft = clampLeftPx(tm.speech.left, sayW);
            const ph = petReactionPool(pack, 'double').lines[0] || '想跟我说什么？';
            return h(
              'div',
              { className: 'dsh-gz-pet-say', style: { left: sayLeft + 'px', bottom: tm.speech.bottom + 'px', width: sayW + 'px' } },
              h(
                'form',
                { className: 'dsh-gz-pet-say-row', onSubmit: (ev) => { ev.preventDefault(); submitSay(); } },
                h('input', {
                  className: 'dsh-gz-pet-say-input',
                  type: 'text',
                  value: sayBox.text || '',
                  placeholder: ph,
                  maxLength: 2000,
                  disabled: !!sayBox.busy,
                  autoFocus: true,
                  spellCheck: false,
                  'aria-label': '发一句话给当前会话',
                  onChange: (ev) => {
                    const v = ev && ev.target ? ev.target.value : '';
                    setSayBox((cur) => (cur ? { text: v, busy: cur.busy, err: '' } : cur));
                  },
                  onKeyDown: (ev) => {
                    if (ev && ev.key === 'Escape') {
                      ev.preventDefault();
                      if (ev.stopPropagation) ev.stopPropagation();
                      closeSay();
                    }
                  },
                }),
                h('button', { type: 'submit', disabled: !!sayBox.busy }, sayBox.busy ? '发送中…' : '发送'),
              ),
              sayBox.err ? h('div', { className: 'dsh-gz-pet-say-err' }, sayBox.err) : null,
            );
          })()
        : null;

      const stopInertia = () => {
        if (!inertiaRef.current) return;
        const id = inertiaRef.current;
        inertiaRef.current = 0;
        try { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id); } catch (e) { /* ignore */ }
        clearTimeout(id);
      };
      const savePos = () => {
        if (!posRef.current) return;
        try { localStorage.setItem(PET_KEYS.pos, JSON.stringify(posRef.current)); } catch (err) { /* ignore */ }
      };
      const setSwing = (deg) => {
        const el = wrapRef.current;
        if (el) el.style.setProperty('--pet-swing', deg.toFixed(2) + 'deg');
      };
      const moveTo = (x, y) => {
        const el = wrapRef.current;
        if (!el) return;
        const w = el.offsetWidth;
        const h = el.offsetHeight;
        const nx = Math.max(0, Math.min((window.innerWidth || 1280) - w, x));
        const ny = Math.max(0, Math.min((window.innerHeight || 800) - h, y));
        const next = { x: Math.round(nx), y: Math.round(ny) };
        posRef.current = next;
        setPos(next);
      };
      // 命中点 → 部位（画布坐标；body 框纵向三段 + 右侧 25% 尾巴）
      const regionAt = (clientX, clientY) => {
        const el = wrapRef.current;
        if (!el || !pack) return 'other';
        let rect;
        try { rect = el.getBoundingClientRect(); } catch (err) { return 'other'; }
        const s = scale > 0 ? scale : 1;
        return petRegionOf(pack, (clientX - rect.left) / s, (clientY - rect.top) / s);
      };
      const currentStreak = () => {
        try {
          const info = engineRef.current && typeof engineRef.current.reactInfo === 'function' ? engineRef.current.reactInfo() : null;
          return info && info.streak ? info.streak : 0;
        } catch (err) { return 0; }
      };
      // 互动记进 mood（后端按 owner|action 30 秒防刷）：fire-and-forget，接口不通也不影响桌宠
      const reportInteract = (action, streak, region) => {
        try {
          const body = petInteractBody(action, streak, region, follow || '');
          petApiFetch('/api/pet/interact', { method: 'POST', body }).catch(() => {});
        } catch (err) { /* ignore */ }
      };
      const openSay = () => setSayBox((cur) => (cur ? cur : { text: '', busy: false, err: '' }));
      const closeSay = () => setSayBox(null);
      const submitSay = () => {
        const box = sayBox;
        if (!box || box.busy) return;
        const text = String(box.text || '').trim();
        if (!text) { setSayBox({ text: box.text || '', busy: false, err: '先写点什么再发。' }); return; }
        setSayBox({ text: box.text, busy: true, err: '' });
        petApiFetch('/api/pet/say', { method: 'POST', body: petSayBody(text, follow || '') }).then((out) => {
          if (out && out.ok === false) throw new Error(out.error || '没发出去');
          setSayBox(null);
          try { engineRef.current.sayPool('sayWait', 2800); } catch (err) { /* ignore */ }
        }).catch((err) => {
          setSayBox((cur) => ({ text: cur ? cur.text : box.text, busy: false, err: '没发出去：' + String((err && err.message) || err) }));
        });
      };
      const onHitPointerDown = (e) => {
        if (e.button !== 0) return;
        const el = wrapRef.current;
        if (!el) return;
        stopInertia();
        const rect = el.getBoundingClientRect();
        dragRef.current = {
          dx: e.clientX - rect.left, dy: e.clientY - rect.top,
          startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY,
          lastT: Date.now(), vx: 0, vy: 0, moved: false,
          region: regionAt(e.clientX, e.clientY),
        };
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        setPressing(true);
        setMenu(null);
        e.preventDefault();
      };
      const onHitPointerMove = (e) => {
        const d = dragRef.current;
        if (!d) return;
        const el = wrapRef.current;
        if (!el) return;
        if (!d.moved && (Math.abs(e.clientX - d.startX) > 4 || Math.abs(e.clientY - d.startY) > 4)) {
          d.moved = true;
          setPressing(false);
        }
        const now = Date.now();
        const dt = Math.max(1, now - d.lastT);
        d.vx = (e.clientX - d.lastX) / dt;
        d.vy = (e.clientY - d.lastY) / dt;
        d.lastX = e.clientX; d.lastY = e.clientY; d.lastT = now;
        if (!d.moved) return;
        moveTo(e.clientX - d.dx, e.clientY - d.dy);
        setSwing(Math.max(-9, Math.min(9, d.vx * 22)));
      };
      const endDrag = (e, cancelled) => {
        const d = dragRef.current;
        if (!d) return;
        dragRef.current = null;
        setPressing(false);
        try { e.currentTarget.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        if (cancelled) { savePos(); setSwing(0); return; }
        if (!d.moved) {
          // 单击等 230ms：期间来第二下就是双击（跳一下 + 打开输入框发一句话），否则算被戳一下
          setSwing(0);
          if (clickTimerRef.current) {
            clearTimeout(clickTimerRef.current);
            clickTimerRef.current = null;
            try { engineRef.current.jump(); } catch (err) { /* ignore */ }
            openSay();
            reportInteract('double', currentStreak(), d.region);
          } else {
            clickTimerRef.current = setTimeout(() => {
              clickTimerRef.current = null;
              let acted = false;
              try { acted = engineRef.current.poke({ region: d.region, mood: moodRef.current }); } catch (err) { /* ignore */ }
              // 只有真起了反应（不是冷却里只弹动作的那下）才记一次互动，带总连击数
              if (acted) {
                let info = null;
                try { info = engineRef.current.reactInfo ? engineRef.current.reactInfo() : null; } catch (err) { info = null; }
                reportInteract('poke', info && info.streak ? info.streak : 1, d.region);
              }
              petLoadMood(false).then((st) => { if (st) moodRef.current = st; }).catch(() => {});
            }, 230);
          }
          return;
        }
        // 拖动松手：记一次 drag + 闪一下被拎起来的表情
        reportInteract('drag', currentStreak(), d.region);
        try { engineRef.current.drag(); } catch (err) { /* ignore */ }
        const el = wrapRef.current;
        const stale = Date.now() - d.lastT > 120;
        let vx = stale ? 0 : d.vx;
        let vy = stale ? 0 : d.vy;
        if (!el || (Math.abs(vx) + Math.abs(vy) < 0.08)) { setSwing(0); savePos(); return; }
        // 惯性按真实帧间隔积分：vx/vy 是 px/ms，衰减按 60Hz 的 0.9/帧 折算，
        // 120Hz / 低帧率下拖拽甩出的距离和停下时间才和 60Hz 一致（原来固定 ×16ms 会帧率越快滑得越远）。
        let lastFrameTs = 0;
        const step = (ts) => {
          inertiaRef.current = 0;
          const dt = Number.isFinite(ts) && lastFrameTs ? Math.min(50, Math.max(1, ts - lastFrameTs)) : 16;
          lastFrameTs = Number.isFinite(ts) ? ts : 0;
          const decay = Math.pow(0.9, dt / 16);
          vx *= decay; vy *= decay;
          if (Math.abs(vx) + Math.abs(vy) < 0.05 || !wrapRef.current) { setSwing(0); savePos(); return; }
          const cur = posRef.current || { x: 0, y: 0 };
          moveTo(cur.x + vx * dt, cur.y + vy * dt);
          setSwing(Math.max(-9, Math.min(9, vx * 22)));
          if (typeof window.requestAnimationFrame === 'function') inertiaRef.current = window.requestAnimationFrame(step);
          else inertiaRef.current = setTimeout(() => step(0), 16);
        };
        if (typeof window.requestAnimationFrame === 'function') inertiaRef.current = window.requestAnimationFrame(step);
        else inertiaRef.current = setTimeout(() => step(0), 16);
      };
      const onHitPointerUp = (e) => endDrag(e, false);
      const onHitPointerCancel = (e) => endDrag(e, true);
      const onHitContextMenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const mw = 236;
        const mh = Math.max(140, ((typeof window !== 'undefined' && window.innerHeight) || 800) - 8);
        setMenu({ x: Math.max(4, Math.min(e.clientX, window.innerWidth - mw - 4)), y: Math.max(4, Math.min(e.clientY, window.innerHeight - mh - 4)) });
      };

      const overlay = h(
        'div',
        { className: 'dsh-gz-pet' + (hover ? ' is-hover' : '') + (pressing ? ' is-pressing' : ''), 'data-mood': mood, ref: wrapRef, style: { width: width + 'px', height: height + 'px', ...wrapStyle } },
        enabled && !follow ? h('div', { className: 'dsh-gz-pet-hint' }, '未定位到当前会话') : null,
        h(
          'div',
          { className: 'dsh-gz-pet-stage', style: { width: (cv.w * scale) + 'px', height: (cv.h * scale) + 'px' } },
          h('div', { className: 'dsh-gz-pet-shadow', key: 'shadow' }),
          deskLayer ? h('img', { key: 'desk', className: 'dsh-gz-pet-layer dsh-gz-pet-desk', src: petAssetUrl(pack, deskLayer.src), style: layerStyle(deskLayer), draggable: false, alt: '' }) : null,
          h(
            'div',
            { className: 'dsh-gz-pet-char', key: 'char' },
            h(
              'div',
              { className: 'dsh-gz-pet-sway', key: 'sway' },
              h(
                'div',
                { className: 'dsh-gz-pet-body', key: 'body' },
                h(
                  'div',
                  { className: 'dsh-gz-pet-fx' + (ui.action ? ' dsh-gz-pet-fx-' + ui.action : ''), key: 'fx' + (ui.actionSeq || 0) },
                  base ? h('img', { key: 'base', className: 'dsh-gz-pet-layer', src: petAssetUrl(pack, base.src), style: layerStyle(base), draggable: false, alt: '' }) : null,
                  face ? h('img', { key: 'face-' + (ui.expr || 'none'), className: 'dsh-gz-pet-layer dsh-gz-pet-face', src: petAssetUrl(pack, face.src), style: layerStyle(face), draggable: false, alt: '' }) : null,
                  handL ? h('img', { key: 'handL', className: 'dsh-gz-pet-layer', src: petAssetUrl(pack, handL.src), style: layerStyle(handL), draggable: false, alt: '' }) : null,
                  handR ? h('img', { key: 'handR', className: 'dsh-gz-pet-layer', src: petAssetUrl(pack, handR.src), style: layerStyle(handR), draggable: false, alt: '' }) : null,
                ),
              ),
            ),
          ),
          h(
            'div',
            {
              className: 'dsh-gz-pet-bubble' + (showBubble ? ' show' : ''),
              style: {
                left: bubbleLeftPx + 'px', bottom: tm.bubble.bottom + 'px', width: tm.bubble.width + 'px', maxHeight: bubbleMaxHPx + 'px',
                background: b.background, borderColor: b.borderColor, borderWidth: tm.bubble.borderWidth + 'px',
                borderRadius: tm.bubble.radius + 'px', padding: tm.bubble.padding, boxShadow: b.shadow,
              },
            },
            h(
              'div',
              { className: 'dsh-gz-pet-bubble-head', style: { color: b.titleColor, fontSize: tm.bubble.titleSize + 'px' } },
              h('span', { key: 'title' }, ui.bubbleTitle || '思考中'),
              h('span', { key: 'dots', className: 'dsh-gz-pet-dots' }, h('i', { key: 1 }, '.'), h('i', { key: 2 }, '.'), h('i', { key: 3 }, '.')),
            ),
            h('div', { className: 'dsh-gz-pet-bubble-text', style: { color: b.textColor, fontSize: tm.bubble.fontSize + 'px', lineHeight: String(b.lineHeight) } }, ui.bubbleText),
            h(
              'svg',
              { className: 'dsh-gz-pet-tail', viewBox: '0 0 60 46', preserveAspectRatio: 'none', style: { left: bubbleTailLeft + 'px', width: tm.bubble.tailW + 'px', height: tm.bubble.tailH + 'px' } },
              h('path', { d: 'M2 0 L30 44 L58 0 Z', fill: b.tail.fill }),
              h('path', { d: 'M2 0 L30 44 L58 0', fill: 'none', stroke: b.tail.stroke, strokeWidth: tm.bubble.tailStroke, strokeLinejoin: 'round' }),
            ),
          ),
          h(
            'div',
            {
              className: 'dsh-gz-pet-speech' + (showSpeech ? ' show' : ''),
              style: {
                left: speechLeftPx + 'px', bottom: tm.speech.bottom + 'px', width: tm.speech.width + 'px', maxHeight: speechMaxHPx + 'px',
                background: sp.background, borderColor: sp.borderColor, borderWidth: tm.speech.borderWidth + 'px',
                borderRadius: tm.speech.radius + 'px', padding: tm.speech.padding, color: sp.textColor,
                fontSize: tm.speech.fontSize + 'px', lineHeight: String(sp.lineHeight), boxShadow: sp.shadow,
              },
            },
            ui.speechText,
          ),
        ),
        h('div', {
          className: 'dsh-gz-pet-hit',
          style: hitStyle,
          onPointerDown: onHitPointerDown,
          onPointerMove: onHitPointerMove,
          onPointerUp: onHitPointerUp,
          onPointerCancel: onHitPointerCancel,
          onPointerEnter: () => { setHover(true); try { engineRef.current.fidget(); } catch (err) { /* ignore */ } },
          onPointerLeave: () => setHover(false),
          onContextMenu: onHitContextMenu,
        }),
        sayEl,
      );

      const menuEl = menu
        ? h(
            'div',
            {
              className: 'dsh-gz-pet-menu',
              ref: menuRef,
              style: { left: menu.x + 'px', top: menu.y + 'px' },
              onContextMenu: (e) => e.preventDefault(),
            },
            h('div', { className: 'dsh-gz-pet-menu-title' }, '形态 / 皮肤'),
            h('div', { className: 'dsh-gz-pet-menu-row' }, packList.map((p) => h('button', {
              key: p.id,
              className: packId === p.id ? 'on' : '',
              onClick: () => { petLocalSet(PET_KEYS.pack, p.id); setMenu(null); },
            }, p.name))),
            h('div', { className: 'dsh-gz-pet-menu-title' }, '大小'),
            h('div', { className: 'dsh-gz-pet-menu-row' }, [['small', '小'], ['medium', '中'], ['large', '大']].map((pair) => h('button', {
              key: pair[0],
              className: sizeKey === pair[0] ? 'on' : '',
              onClick: () => { petLocalSet(PET_KEYS.size, pair[0]); setMenu(null); },
            }, pair[1]))),
            h('div', { className: 'dsh-gz-pet-menu-title' }, '显示会话'),
            h('div', { className: 'dsh-gz-pet-menu-row' },
              h('button', { key: 'follow-cur', className: followSel ? '' : 'on', onClick: () => { petWriteFollow(''); setMenu(null); } }, '跟随当前'),
              sessionOpts.slice(0, 8).map((s) => h('button', {
                key: 'follow-' + s.id,
                className: followSel === s.id ? 'on' : '',
                title: petSessionLabel(s),
                onClick: () => { petWriteFollow(s.id); setMenu(null); },
              }, petSessionTitle(s))),
            ),
            h('div', { className: 'dsh-gz-pet-menu-title' }, '显示（DSH 页面里）'),
            h('div', { className: 'dsh-gz-pet-menu-row' },
              h('button', { key: 'show-dsh', className: 'on', onClick: showInDsh }, '在 DSH 里显示'),
              h('button', { key: 'hide-dsh', onClick: hideInDsh }, '隐藏桌宠'),
            ),
            h('div', { className: 'dsh-gz-pet-menu-title' }, '桌面桌宠（独立窗口）'),
            h('div', { className: 'dsh-gz-pet-menu-status' + (desk && desk.error ? ' bad' : '') }, desk && desk.error ? ('操作失败：' + desk.error) : (desk && desk.running ? ('窗口开着' + (desk.pid ? ' · PID ' + desk.pid : '')) : '窗口没开')),
            h('div', { className: 'dsh-gz-pet-menu-row' },
              h('button', { key: 'desk-open', disabled: deskBusy, onClick: openDeskWindow }, '打开窗口'),
              h('button', { key: 'desk-close', disabled: deskBusy || !(desk && desk.running), onClick: () => closeDeskWindow(false) }, '关闭窗口'),
              h('button', { key: 'desk-back', disabled: deskBusy, onClick: () => closeDeskWindow(true) }, '回到 DSH 里显示'),
            ),
          )
        : null;

      const content = h(React.Fragment, null, overlay, menuEl);
      try {
        if (typeof document !== 'undefined') {
          const rd = require('react-dom');
          if (rd && typeof rd.createPortal === 'function') return rd.createPortal(content, document.body);
        }
      } catch (e) {
        /* 退回原地渲染 */
      }
      return content;
    }

    function apply(ctx) {
      const slots = (ctx && ctx.get ? ctx.get('slots') : undefined) || (ctx && ctx.slots);
      if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return;
      // 服务在每次用时现查（ctx.get 不要求 inject 声明），拿不到就由组件降级显示。
      const lookup = (name) => {
        try {
          if (ctx && typeof ctx.get === 'function') return ctx.get(name) || null;
          return (ctx && ctx[name]) || null;
        } catch (e) {
          return null;
        }
      };
      const gzParallel = {
        get sessions() { return lookup('sessions'); },
        get uiSession() { return lookup('uiSession'); },
        get sidebarRight() { return lookup('sidebarRight'); },
        get uiWorkspace() { return lookup('uiWorkspace'); },
      };
      // 并行会话窗口的功能开关：页面加载时读一次 /api/status；只在真实浏览器里读（测试环境没有 window 就跳过）
      try {
        if (typeof window !== 'undefined' && typeof fetch === 'function') {
          request('/api/status')
            .then((data) => {
              const mods = (data && data.modules) || [];
              const p = mods.find((m) => m.id === 'parallel');
              if (p) featureFlags.parallel = p.state === 'started';
              const pet = mods.find((m) => m.id === 'pet');
              if (pet) featureFlags.pet = pet.state === 'started';
            })
            .catch(() => {});
        }
      } catch (e) {
        /* 读不到就保持默认（显示入口） */
      }
      const mount = (name, options, component) => {
        try {
          slots.inject(name, () => slots.register(options, component));
        } catch (e) {
          /* 宿主没有这个 slot 就跳过 */
        }
      };
      mount('settings.section', { name: 'settings.section', id: 'guizhou', order: 52, label: () => '鲸鱼工具箱' }, () => h(Panel));
      mount('plugins.bundle.config', { name: 'plugins.bundle.config', key: 'dsh-whale-toolkit' }, () => h(Panel));
      mount('conversation.session.header.actions', { name: 'conversation.session.header.actions', id: 'guizhou-persona', order: 41 }, (p) => h(HeaderActions, { sessionId: p && p.sessionId, gzParallel }));
      // 桌宠悬浮层：挂在 shell.overlay（root 作用域）；开关/形态/大小都在设置页「桌宠」或桌宠右键菜单里
      mount('shell.overlay', { name: 'shell.overlay', id: 'whale-toolkit-pet', order: 900 }, () => h(PetOverlay));
    }

    return {
      inject,
      apply,
      __parallel: PARALLEL_TEST_API,
      __pet: {
        normalizePack: petNormPack,
        eventExpr: petEventExpr,
        exprLayer: petExprLayer,
        layerView: petLayerView,
        createEngine: createPetEngine,
        stageMetrics: petStageMetrics,
        textMetrics: petTextMetrics,
        hitDeclared: petHitDeclared,
        rectsBox: petRectsBox,
        hitRectsFromMask: petHitRectsFromMask,
        hitPath: petHitPath,
        hitTest: petHitTest,
        hitInit: petHitInit,
        reactLines: PET_REACT_LINES,
        normReactions: petNormReactions,
        reactExpr: petReactionExpr,
        reactPool: petReactionPool,
        reactStep: petReactStep,
        reactThresholds: petReactThresholds,
        reactRules: PET_REACT_RULES,
        reactDefaults: PET_REACT_DEFAULT_LINES,
        reactDefaultExpr: PET_REACT_DEFAULT_EXPR,
        moodView: petMoodView,
        moodFromPayload: petMoodFromPayload,
        regionOf: petRegionOf,
        regionWire: petRegionWire,
        regionPoolKey: petRegionPoolKey,
        interactBody: petInteractBody,
        sayBody: petSayBody,
        apiBase: PET_API_BASE,
        moodTtl: PET_MOOD_TTL_MS,
        followTarget: petFollowTarget,
        streamUrl: petStreamUrl,
        readFollow: petReadFollow,
        writeFollow: petWriteFollow,
        sessionTitle: petSessionTitle,
        sessionLabel: petSessionLabel,
        keys: PET_KEYS,
        sizes: PET_SIZES,
      },
    };
  },
});
