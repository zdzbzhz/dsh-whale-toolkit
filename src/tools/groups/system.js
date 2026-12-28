/** 工具组（由 definitions.js 的 createToolDefinitions 用 helper 对象装配）。 */
import { fmtTime } from '../../util/text.js';
import { formatNowLine } from '../../services/recall.js';
import { EMOTION_IDS, CUES, ENERGY_LEVELS } from '../../services/mood.js';

export function buildSystemTools(h) {
  const { defineTool, svc, ownerOf, sidOf, sourceOf, appConfig, requireMemory, markConsulted, kickExpand, isCoreTopic, disabledCardFor } = h;
  return [
    defineTool(
      'guizhou_traces',
      '看最近的召回轨迹：每次注入了什么片段、模型回答里是否像是用上了（启发式）。',
      { limit: { type: 'integer', description: '返回条数（1–50，默认 10）' } },
      [],
      (args, exec) => {
        const traces = svc('traces');
        if (!traces) return 'traces 服务未启用。';
        const rows = traces.list(ownerOf(exec), Number(args.limit) || 10);
        if (!rows.length) return '还没有召回轨迹。';
        return rows.map((t) => `- #${t.id} ${fmtTime(t.createdAt)} · ${t.status} · 会话 ${t.sessionId || '—'} · query：「${truncate(t.query, 60)}」· ${t.items.length} 段`).join('\n');
      },
    ),

    defineTool(
      'guizhou_time',
      '看现在的日期时间（按配置时区，默认 Asia/Shanghai；含星期）。时间只放在动态上下文/按需工具里，不进 system prompt 静态前缀。',
      {},
      [],
      () => {
        const tz = appConfig.recall?.timeZone || 'Asia/Shanghai';
        const line = formatNowLine(tz, Date.now());
        const d = new Date();
        return `${line}（时区 ${tz}）\nISO：${d.toISOString()}\nUnix(ms)：${d.getTime()}`;
      },
    ),

    defineTool('guizhou_update_check', '检查鲸鱼工具箱自己有没有新版（只读；不会执行更新）。', {}, [], async () => {
      const su = svc('selfUpdate');
      if (!su) return '自更新模块未启用。';
      const res = await su.check();
      return JSON.stringify(res);
    }),

    defineTool(
      'guizhou_mood',
      '记下一次「聊出来的情绪事件」：只写发生了什么、什么情绪、来由（最好引原话）。不要写数字，也看不到、不需要当前分值；插件在后台换算分值、耦合与衰减，不会返回任何数值，也不需要你据此改变说话方式。同一件事只记一次。action：event（默认，记事件）| coax（被哄/被解释）| sleep（睡一觉）| energy（报精力档）。',
      {
        event: { type: 'string', description: '发生了什么（一句话，最好带对话原话）' },
        emotion: { type: 'string', enum: [...EMOTION_IDS], description: '主情绪（15 个之一；action=coax/sleep 可省）' },
        intensity: { type: 'string', enum: ['small', 'big'], description: '小事 small（默认，+1~2）/ 大事 big（+3~5）' },
        reason: { type: 'string', description: '来由：为什么有这种情绪' },
        cue: { type: 'string', enum: [...CUES], description: '可选场景：被夸/被哄/被冷落/被凶/做错事/心虚被补好/被回应/被忽略' },
        action: { type: 'string', enum: ['event', 'coax', 'sleep', 'energy'], description: '默认 event；coax=被哄/被解释；sleep=睡一觉；energy=报精力档' },
        energy: { type: 'string', enum: [...ENERGY_LEVELS], description: '精力档：精神 / 一般 / 困（action=energy 时必填，或随事件一起报）' },
      },
      [],
      (args, exec) => {
        const mood = svc('mood');
        if (!mood) return '情绪模块未启用。';
        if (mood.config?.enabled === false) return '情绪模块现在关着，不用记。';
        let res;
        try {
          res = mood.record({
            ownerId: ownerOf(exec),
            sessionId: sidOf(exec),
            action: args.action ? String(args.action) : 'event',
            event: args.event ? String(args.event) : '',
            emotion: args.emotion ? String(args.emotion) : null,
            intensity: args.intensity === 'big' ? 'big' : 'small',
            reason: args.reason ? String(args.reason) : '',
            cue: args.cue ? String(args.cue) : null,
            energy: args.energy ? String(args.energy) : null,
            source: 'tool',
          });
        } catch (error) {
          return `没记下：${error?.message ?? error}`;
        }
        if (!res || !res.ok) return '没记下（参数不齐或未开启），不用管。';
        if (res.reason === 'dedupe') return '这件事已经记过，不用重复记。';
        return '记下了。';
      },
    ),

    defineTool('guizhou_status', '看鲸鱼工具箱自己的状态：模块、记忆条数、core 字数、会话/消息/索引、trace、自更新版本。', {}, [], (_args, exec) => {
      const persona = svc('persona');
      const memory = svc('memory');
      const session = svc('session');
      const retrieval = svc('retrieval');
      const traces = svc('traces');
      const owner = ownerOf(exec);
      const lines = [`owner: ${owner}`];
      if (memory) {
        lines.push(`记忆: ${JSON.stringify(memory.stats())}；主题 ${memory.listTopics(owner).length} 个；core ${memory.getCore(owner).length} 字`);
        const hot = memory.usageOf(owner).topics.slice(0, 5);
        if (hot.length) lines.push(`最热主题: ${hot.map((t) => `${t.topic}(热${t.hotness})`).join('、')}`);
        lines.push(`索引模式: ${memory.config.indexMode || 'all'}；向量: ${memory.embedder && memory.embedder.enabled ? memory.embedder.provider : '未启用'}`);
      }
      if (session) lines.push(`会话/消息: ${JSON.stringify(session.stats())}`);
      if (retrieval) lines.push(`索引: ${JSON.stringify(retrieval.stats(owner))}`);
      if (traces) lines.push(`召回轨迹: ${JSON.stringify(traces.stats(owner))}`);
      if (persona) {
        const card = persona.resolve(exec?.agent);
        lines.push(`人格核心: ${card ? `${card.name} v${card.version}${disabledCardFor(exec) ? '（已关闭记忆）' : ''}` : '无'}`);
      }
      const mood = svc('mood');
      if (mood) lines.push(`情绪模块: ${mood.config?.enabled === false ? '关' : '开'}（数值只在后台，不进提示词）`);
      const su = svc('selfUpdate');
      if (su) lines.push(`版本: ${su.current().version}`);
      return lines.join('\n');
    }),
  ];
}
