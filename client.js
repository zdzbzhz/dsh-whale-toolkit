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
      ['persona', '人格核心'],
      ['memory', '记忆'],
      ['mood', '情绪'],
      ['core', '核心'],
      ['modules', '模块'],
      ['settings', '参数'],
      ['debug', '调试'],
    ];

    function labeled(label, node) {
      return h('label', { style: theme.field }, h('span', { style: theme.dim }, label), node);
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
        const facts = [
          '版本 ' + status.version,
          '数据目录 ' + status.paths.dataDir,
          'owner ' + status.config.ownerId,
          '记忆 ' + (status.memory ? status.memory.active + ' 生效 / ' + status.memory.superseded + ' 取代 / ' + status.memory.deleted + ' 删除' : '—'),
          '会话 ' + (status.session ? status.session.sessions : '—') + ' / 消息 ' + (status.session ? status.session.messages : '—'),
          '索引 ' + (status.retrieval ? status.retrieval.chunks : '—') + ' 块',
          '轨迹 ' + (status.traces ? status.traces.total + ' / 用上 ' + status.traces.consumed : '—'),
          status.recovered ? '已从备份恢复 ' + status.recovered : '',
          status.quarantined ? '检测到坏档（已隔离）' : '',
        ].filter(Boolean);
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h('div', { style: theme.line }, facts.map((f, i) => h('span', { key: i, style: theme.dim }, f))),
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
                const res = await request('/api/self-update/run', { body: {} });
                setUpdateInfo(res);
                setNote(res.message || '未执行');
              }),
            }, '执行更新（按配置）'),
          ),
          updateInfo ? h('div', { style: theme.dim }, JSON.stringify(updateInfo)) : null,
          status.autoMemory ? h('div', { style: theme.dim }, '自动记忆：' + JSON.stringify(status.autoMemory)) : null,
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            (status.modules || []).map((m) => h('div', { key: m.id, style: theme.dim }, m.id + ' · v' + m.version + ' · ' + m.state + ' · ' + m.description)),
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
                : h('button', {
                    style: theme.button,
                    disabled: busy,
                    onClick: () => run(async () => {
                      await request('/api/modules/toggle', { body: { id: m.id, enabled: !(m.enabled && m.state === 'started') } });
                      await loadStatus();
                    }),
                  }, m.state === 'started' ? '停用' : '启用'),
            ),
          ),
        );
      }

      function settingsPane() {
        if (!status || !settingsSchema) return h('div', { style: theme.dim }, '加载中…');
        return h(
          'div',
          { style: theme.box },
          h('div', { style: theme.title }, '运行参数（写 dataDir/config.json；多数即时生效，端口/dataDir 需重启）'),
          h(
            'div',
            { style: theme.line, 'data-gz-form': formId },
            settingsSchema.map((field) => {
              const value = readPath(status.config, field.key);
              const node =
                field.type === 'bool'
                  ? h('select', { style: theme.entry, 'data-gz-key': field.key, 'data-gz-type': field.type, 'data-gz-was': value ? 'true' : 'false', defaultValue: value ? 'true' : 'false' },
                      h('option', { value: 'true' }, '开'), h('option', { value: 'false' }, '关'))
                  : h('input', {
                      style: theme.entry,
                      type: field.type === 'num' ? 'number' : 'text',
                      step: field.type === 'num' ? 'any' : undefined,
                      'data-gz-key': field.key,
                      'data-gz-type': field.type,
                      'data-gz-was': String(value == null ? '' : value),
                      defaultValue: String(value == null ? '' : value),
                    });
              return labeled(field.label, node);
            }),
          ),
          h('button', {
            style: theme.button,
            disabled: busy,
            onClick: () => run(async () => {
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
            }),
          }, '保存参数'),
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

      let body;
      if (tab === 'status') body = statusPane();
      else if (tab === 'persona') body = personaPane();
      else if (tab === 'memory') body = memoryPane();
      else if (tab === 'mood') body = moodPane();
      else if (tab === 'core') body = corePane();
      else if (tab === 'modules') body = modulesPane();
      else if (tab === 'settings') body = settingsPane();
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
      return h(
        React.Fragment,
        null,
        h(PersonaSwitcher, props || {}),
        h(ParallelSessions, { sessionId: props && props.sessionId, gzParallel: props && props.gzParallel }),
      );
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
    }

    return { inject, apply, __parallel: PARALLEL_TEST_API };
  },
});
