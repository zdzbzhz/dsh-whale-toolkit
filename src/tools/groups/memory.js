/** 工具组（由 definitions.js 的 createToolDefinitions 用 helper 对象装配）。 */
import { fmtTime, truncate } from '../../util/text.js';

export function buildMemoryTools(h) {
  const { defineTool, svc, ownerOf, sidOf, sourceOf, appConfig, requireMemory, markConsulted, kickExpand, isCoreTopic, disabledCardFor } = h;
  return [
    defineTool(
      'guizhou_memory_search',
      '搜索长期记忆（事实层）。先用它查主题/条目，再按需用 guizhou_memory_read 读全文。只在当前 owner 的记忆里查；人格核心与记忆冲突时以人格核心为准。',
      {
        query: { type: 'string', description: '要查的关键词或一句话' },
        limit: { type: 'integer', description: '返回条数（1–20，默认 8）' },
        include_superseded: { type: 'boolean', description: '是否包含已被取代的旧条目（默认 false）' },
      },
      ['query'],
      async (args, exec) => {
        const memory = requireMemory(exec);
        const rows = await memory.searchAsync(ownerOf(exec), String(args.query ?? ''), {
          limit: Number(args.limit) || 8,
          includeSuperseded: args.include_superseded === true,
          touch: true,
        });
        markConsulted(exec, rows.map((r) => r.topic));
        if (rows.length === 0) return '没有找到相关记忆。';
        return rows
          .map(
            (r) =>
              `- ${r.id} · ${r.topic}${r.key ? ` · key=${r.key}` : ''} · ${fmtTime(r.updatedAt).slice(0, 10)} · score=${r.score.toFixed(2)}${r.hotness ? ` · 热=${Number(r.hotness).toFixed(2)}` : ''}\n  ${r.snippet || truncate(r.text, 200)}`,
          )
          .join('\n');
      },
    ),

    defineTool(
      'guizhou_memory_read',
      '读某个 topic 的全部生效记忆（含已取代/已删除留痕）。不传 topic 时返回主题列表。',
      { topic: { type: 'string', description: '主题名，如 称呼 / 偏好 / 供应商' } },
      [],
      (args, exec) => {
        const memory = requireMemory(exec);
        const owner = ownerOf(exec);
        const topic = String(args.topic ?? '').trim();
        if (!topic) {
          const topics = memory.listTopics(owner);
          if (!topics.length) return '还没有任何记忆主题。';
          const hot = new Map(memory.usageOf(owner).topics.map((x) => [x.topic, x.hotness]));
          const lines = ['（常驻 core.md 用 guizhou_memory_read(topic="core") 读；改写用 guizhou_memory_rewrite，追加用 guizhou_memory_append）'];
          lines.push(...topics.map((t) => `- ${t.topic}（生效 ${t.active} / 取代 ${t.superseded}，${fmtTime(t.updatedAt).slice(0, 10)}${hot.get(t.topic) ? `，热 ${hot.get(t.topic)}` : ''}）`));
          return lines.join('\n');
        }
        if (isCoreTopic(topic)) {
          const core = memory.getCore(owner);
          return core.trim() ? `# core.md（每轮常驻；可用 guizhou_core_read / guizhou_core_append / guizhou_core_rewrite 维护）\n\n${core}` : 'core.md 还是空的。';
        }
        const data = memory.read(owner, topic, { includeSuperseded: true });
        markConsulted(exec, [data.topic]);
        try {
          memory.bumpUsage(owner, data.topic, 'read', 1);
        } catch {
          /* ignore */
        }
        const lines = [];
        if (data.items.length) {
          lines.push(`# ${topic}（生效 ${data.items.length} 条）`);
          for (const item of data.items) {
            lines.push(`- ${item.id}${item.key ? ` · key=${item.key}` : ''} · ${fmtTime(item.updatedAt)}${item.related && item.related.length ? ` · 检索词：${item.related.join(' ')}` : ''}\n  ${item.text}`);
          }
        } else {
          lines.push(`# ${topic}（没有生效条目）`);
        }
        if (data.superseded.length) {
          lines.push('\n已取代（留痕）：');
          for (const item of data.superseded) lines.push(`- ${item.id} → 被 ${item.supersededBy} 取代 · ${fmtTime(item.updatedAt)}\n  ${item.text}`);
        }
        if (data.tombstones && data.tombstones.length) {
          lines.push('\n已删除（墓碑）：');
          for (const t of data.tombstones) lines.push(`- ${t.id} · ${fmtTime(t.deletedAt)} · ${t.reason || ''}\n  ${t.text}`);
        }
        return lines.join('\n');
      },
    ),

    defineTool(
      'guizhou_memory_append',
      '等价 soul-md 的 memory_append：往一份记忆追加一块。topic 省略或 core/core.md → 追加到常驻 core.md（带日期标题，可给 section）；给了 topic → 往该 topic 的生效条目里追加一条（不取代旧条目、除非完全重复）。',
      {
        content: { type: 'string', description: '要追加的正文' },
        section: { type: 'string', description: '小节标题（可选，写进 core.md 的日期标题或 topic 条目前）' },
        topic: { type: 'string', description: '省略或 core/core.md = core.md；否则为 topic 名' },
      },
      ['content'],
      (args, exec) => {
        const memory = requireMemory(exec);
        const owner = ownerOf(exec);
        const content = String(args.content ?? '');
        if (!content.trim()) return 'content 不能为空。';
        const topic = String(args.topic ?? '').trim();
        try {
          if (isCoreTopic(topic)) {
            const out = memory.appendCore(owner, String(args.section ?? ''), content);
            return `已追加到 core.md（${out.chars} 字 / ${out.bytes} 字节）。`;
          }
          const section = String(args.section ?? '').trim();
          const text = section ? `${section}\n${content}` : content;
          const out = memory.remember({ ownerId: owner, topic, text, source: sourceOf(exec, svc('session')), sessionId: sidOf(exec) });
          if (out.action === 'unchanged') return `topic「${topic}」里已有相同内容（${out.id}），未重复追加。`;
          if (out.action === 'superseded') return `已追加到 topic「${topic}」（${out.id}，同时取代 ${out.supersedes}）。`;
          return `已追加到 topic「${topic}」（${out.id}）。`;
        } catch (error) {
          return `追加失败：${error?.message ?? error}`;
        }
      },
    ),

    defineTool(
      'guizhou_memory_rewrite',
      '等价 soul-md 的 memory_rewrite：整篇重写一份记忆。topic 省略或 core/core.md → 重写常驻 core.md（旧版自动备份）；给了 topic → 用 content 替换该 topic 的生效内容（旧条目留痕为已取代；content 为空字符串 = 清空该 topic）。',
      {
        content: { type: 'string', description: '新的完整正文（Markdown）；空字符串 = 清空' },
        topic: { type: 'string', description: '省略或 core/core.md = core.md；否则为 topic 名' },
      },
      ['content'],
      (args, exec) => {
        const memory = requireMemory(exec);
        const owner = ownerOf(exec);
        const content = String(args.content ?? '');
        const topic = String(args.topic ?? '').trim();
        try {
          if (isCoreTopic(topic)) {
            const out = memory.setCore(owner, content);
            return `core.md 已重写（${out.chars} 字 / ${out.bytes} 字节），旧版已备份。`;
          }
          if (!content.trim()) {
            const out = memory.rewriteTopic({ owner, topic, content: '' });
            return `topic「${topic}」已清空（${out.cleared} 条转入墓碑）。`;
          }
          const out = memory.rewriteTopic({ owner, topic, content, source: sourceOf(exec, svc('session')), sessionId: sidOf(exec) });
          return `topic「${topic}」已重写（${out.bytes} 字节）${out.superseded ? `，取代旧条目 ${out.superseded} 条` : ''}${out.action === 'unchanged' ? '（内容相同）' : ''}。`;
        } catch (error) {
          return `重写失败：${error?.message ?? error}`;
        }
      },
    ),

    defineTool(
      'guizhou_memory_write',
      '写一条长期记忆（事实层）。会先去重；同 key 或高度相似的新文本会「取代」旧条目（旧条目留痕不删，不重复存）。重要约定、偏好、状态变化、发生过的事才写；日常琐事不写。',
      {
        text: { type: 'string', description: '要记住的正文，简洁、自包含' },
        topic: { type: 'string', description: '主题名（默认 general），如 称呼 / 偏好 / 供应商' },
        key: { type: 'string', description: '可选：会变的事实的唯一键（同一 key 再写就是更新）' },
        importance: { type: 'number', description: '重要性 0.1–5（默认 1，越大越靠前）' },
      },
      ['text'],
      (args, exec) => {
        const memory = requireMemory(exec);
        const out = memory.remember({
          ownerId: ownerOf(exec),
          topic: String(args.topic ?? 'general'),
          key: args.key ?? null,
          text: String(args.text ?? ''),
          source: sourceOf(exec, svc('session')),
          importance: Number(args.importance) || 1,
          sessionId: sidOf(exec),
        });
        if (out.action !== 'unchanged') kickExpand(exec, memory);
        if (out.action === 'unchanged') return `已经记过同样的内容（${out.id}），没有重复写。`;
        if (out.action === 'superseded') return `已写入 ${out.id}，并取代旧条目 ${out.supersedes}（原因：${out.reason}）。`;
        return `已写入 ${out.id}。`;
      },
    ),

    defineTool(
      'guizhou_memory_supersede',
      '显式取代一条记忆：用新文本换掉旧条目，旧条目留痕不删。',
      {
        id: { type: 'string', description: '要被取代的条目 id' },
        text: { type: 'string', description: '新的说法（正文）' },
      },
      ['id', 'text'],
      (args, exec) => {
        const memory = requireMemory(exec);
        const old = memory.get(String(args.id ?? ''));
        if (!old) return `找不到条目 ${args.id}。`;
        if (old.ownerId !== ownerOf(exec)) return '不能取代别的 owner 的记忆。';
        const out = memory.supersede(old.id, { text: String(args.text ?? ''), source: sourceOf(exec, svc('session')) });
        return out.action === 'unchanged' ? `内容相同，未改动（${out.id}）。` : `已用 ${out.id} 取代 ${old.id}。`;
      },
    ),

    defineTool(
      'guizhou_memory_delete',
      '删除一条记忆（写墓碑留痕，不再参与检索/注入）。用户明确要求忘记某事时用。',
      {
        id: { type: 'string', description: '要删除的条目 id' },
        reason: { type: 'string', description: '删除原因（简单一句）' },
      },
      ['id'],
      (args, exec) => {
        const memory = requireMemory(exec);
        const old = memory.get(String(args.id ?? ''));
        if (!old) return `找不到条目 ${args.id}。`;
        if (old.ownerId !== ownerOf(exec)) return '不能删除别的 owner 的记忆。';
        const out = memory.forget(old.id, { reason: String(args.reason ?? 'model-request') });
        return out.action === 'unchanged' ? `条目 ${old.id} 早已删除。` : `已删除 ${old.id}（墓碑保留）。`;
      },
    ),

    defineTool(
      'guizhou_memory_expand',
      '用当前模型给记忆补充检索词（扩词），提高以后被搜到的概率。没接模型时返回失败提示。',
      {
        topic: { type: 'string', description: '只扩某个 topic（留空 = 所有）' },
        limit: { type: 'integer', description: '最多处理多少条（默认 12）' },
        force: { type: 'boolean', description: '已有检索词也重新生成' },
      },
      [],
      async (args, exec) => {
        const memory = requireMemory(exec);
        const res = await memory.expandRelated({
          owner: ownerOf(exec),
          topic: args.topic ? String(args.topic) : null,
          limit: Number(args.limit) || 12,
          force: args.force === true,
          agent: exec?.agent,
        });
        return res?.message || (res?.ok ? `扩词 ${res.expanded} 条` : '扩词失败');
      },
    ),

    defineTool(
      'guizhou_memory_distill',
      '用当前模型从一段文本/当前会话里提炼值得长期记住的事实并写入（受 model 建议约束）。source 留空时取当前会话最近几条消息。',
      {
        source: { type: 'string', description: '要提炼的原文；留空 = 当前会话最近消息' },
        topic: { type: 'string', description: '默认 topic（模型可另给）' },
        max_items: { type: 'integer', description: '最多提炼几条（默认 8）' },
        apply: { type: 'boolean', description: '是否直接写入（默认 true）' },
      },
      [],
      async (args, exec) => {
        const memory = requireMemory(exec);
        let source = String(args.source ?? '').trim();
        let sid = null;
        if (!source) {
          sid = sidOf(exec);
          const session = svc('session');
          if (sid && session) {
            const msgs = session.messagesOf(sid).slice(-8);
            source = msgs.map((m) => `${m.role === 'user' ? '用户' : '助手'}：${truncate(m.content, 400)}`).join('\n');
          }
        }
        if (!source) return '没有可提炼的原文（传 source 或先对话）。';
        const res = await memory.distill({
          owner: ownerOf(exec),
          source,
          topic: args.topic ? String(args.topic) : 'general',
          apply: args.apply !== false,
          maxItems: Number(args.max_items) || 8,
          agent: exec?.agent,
          sessionId: sid,
        });
        if (!res?.ok) return `提炼失败：${res?.message || '未知错误'}`;
        const lines = [`提炼出 ${res.candidates.length} 条候选：`];
        for (const c of res.candidates) lines.push(`- [${c.topic}${c.key ? ` / ${c.key}` : ''}] ${c.text}`);
        if (res.applied) lines.push(`写入：新增 ${res.applied.inserted} / 取代 ${res.applied.superseded} / 未变 ${res.applied.unchanged}`);
        if (sid) markConsulted(exec, res.candidates.map((c) => c.topic));
        return lines.join('\n');
      },
    ),

    defineTool(
      'guizhou_memory_embed',
      '给记忆条目建向量（可插拔 embeddings provider：local-hash/ollama/openai；未启用时返回提示）。建好后记忆搜索会融合向量相似度。',
      {
        limit: { type: 'integer', description: '最多处理多少条（默认 50）' },
        force: { type: 'boolean', description: '已有向量也重建' },
      },
      [],
      async (args, exec) => {
        const memory = requireMemory(exec);
        if (typeof memory.embedItems !== 'function') return '当前版本没有向量能力。';
        const res = await memory.embedItems({ owner: ownerOf(exec), limit: Number(args.limit) || 50, force: args.force === true });
        return res.ok ? res.message || `已建向量 ${res.embedded} 条` : `未建向量：${res.message || '失败'}`;
      },
    ),

    defineTool(
      'guizhou_now_set',
      '更新「现在」层：当前在做什么、悬着什么（now.md）。人看，跨会话读回会带上。',
      { text: { type: 'string', description: '现在状态，几句即可（建议 ≤300 字）' } },
      ['text'],
      (args, exec) => {
        const memory = requireMemory(exec);
        const out = memory.setNow(ownerOf(exec), String(args.text ?? ''));
        return `now.md 已更新（${out.chars} 字）。`;
      },
    ),

    defineTool('guizhou_core_read', '读常驻核心记忆 core.md（每轮都会注入的规则性内容）。', {}, [], (_args, exec) => {
      const memory = requireMemory(exec);
      const text = memory.getCore(ownerOf(exec));
      return text.trim() || 'core.md 还是空的。';
    }),

    defineTool(
      'guizhou_core_append',
      '往常驻核心记忆 core.md 追加一节（带日期标题）。适合写「以后每轮都要遵守」的规则。',
      {
        section: { type: 'string', description: '小节标题（如 硬规矩）' },
        content: { type: 'string', description: '正文' },
      },
      ['content'],
      (args, exec) => {
        const memory = requireMemory(exec);
        const out = memory.appendCore(ownerOf(exec), String(args.section ?? ''), String(args.content ?? ''));
        return `core.md 已追加（现在 ${out.chars} 字 / ${out.bytes} 字节）。`;
      },
    ),

    defineTool(
      'guizhou_core_rewrite',
      '整篇重写常驻核心记忆 core.md（旧内容会自动备份）。',
      { text: { type: 'string', description: '新的 core.md 正文' } },
      ['text'],
      (args, exec) => {
        const memory = requireMemory(exec);
        const out = memory.setCore(ownerOf(exec), String(args.text ?? ''));
        return `core.md 已重写（${out.chars} 字 / ${out.bytes} 字节），旧版已备份。`;
      },
    ),
  ];
}
