/** 工具组（由 definitions.js 的 createToolDefinitions 用 helper 对象装配）。 */
export function buildPersonaTools(h) {
  const { defineTool, svc, ownerOf, sidOf, sourceOf, appConfig, requireMemory, markConsulted, kickExpand, isCoreTopic, disabledCardFor } = h;
  return [
    defineTool(
      'guizhou_cross_session_search',
      '检索别的会话里说过的话（跨会话原文片段）。返回带会话 id / 日期的片段；只是线索，需要时再核对。',
      {
        query: { type: 'string', description: '要检索的问题或关键词' },
        limit: { type: 'integer', description: '返回条数（1–10，默认 5）' },
      },
      ['query'],
      (args, exec) => {
        const recall = svc('recall');
        if (!recall) return '跨会话召回模块未启用。';
        const rows = recall.search(ownerOf(exec), String(args.query ?? ''), { limit: Number(args.limit) || 5 });
        if (!rows.length) return '没有找到相关的历史会话片段。';
        return rows.map((r, i) => `[${i + 1}] ${r.date} · 会话 ${r.sessionId} · ${r.speaker}：${r.snippet}`).join('\n');
      },
    ),

    defineTool('guizhou_persona_read', '读当前会话生效的人格核心（规则层，只读）。', {}, [], (_args, exec) => {
      const persona = svc('persona');
      if (!persona) return '人格核心模块未启用。';
      const card = persona.resolve(exec?.agent);
      if (!card) return '当前没有生效的人格核心。';
      return `【${card.name} · v${card.version} · 来源 ${card.source}】\n\n${card.body}`;
    }),

    defineTool('guizhou_persona_list', '列出可用的人格核心（id / 名称 / 版本）。', {}, [], () => {
      const persona = svc('persona');
      if (!persona) return '人格核心模块未启用。';
      const cards = persona.list();
      if (!cards.length) return '还没有人格核心。';
      return cards.map((c) => `- ${c.id} · ${c.name} · v${c.version}${c.description ? ` · ${c.description}` : ''}`).join('\n');
    }),

    defineTool(
      'guizhou_persona_select',
      '给当前会话切换人格核心（只影响当前会话；不改卡的内容）。传空字符串恢复跟随默认。',
      { persona_id: { type: 'string', description: '人格核心 id；空字符串恢复默认' } },
      ['persona_id'],
      (args, exec) => {
        const persona = svc('persona');
        if (!persona) return '人格核心模块未启用。';
        const sid = exec?.agent?.session?.id;
        if (!sid) return '当前没有会话 id，不能按会话选卡。';
        const want = String(args.persona_id ?? '').trim();
        persona.select(`session:${sid}`, want);
        if (want === 'none') return '当前会话已设为「不用人格核心」（none）。';
        const card = persona.resolve(exec.agent);
        return card ? `当前会话已切到「${card.name}」（v${card.version}）。` : '当前会话已恢复默认（仍然没有生效的卡）。';
      },
    ),

    defineTool(
      'guizhou_soul_update',
      '改写当前会话生效的人格核心正文（对齐 soul-md 的 soul_update）：版本 +1、旧版进历史。用于把稳定下来的性格/说话方式折进人格核心。当前设置不允许时会拒绝。',
      {
        content: { type: 'string', description: '人格核心新的完整正文（Markdown）' },
        name: { type: 'string', description: '可选：显示名' },
        note: { type: 'string', description: '修改说明（进历史）' },
      },
      ['content'],
      (args, exec) => {
        const persona = svc('persona');
        if (!persona) return '人格核心模块未启用。';
        if (persona.config.allowAiEdit === false) return '当前设置不允许模型改人格核心（persona.allowAiEdit=false）。';
        const card = persona.resolve(exec?.agent);
        if (!card) return '当前没有生效的人格核心。';
        const content = String(args.content ?? '').trim();
        if (!content) return 'content 不能为空。';
        const bytes = Buffer.byteLength(content, 'utf8');
        const maxBytes = Number(persona.config.soulMaxBytes) || 65536;
        if (bytes > maxBytes) return `超过人格核心上限 ${maxBytes} 字节（现在 ${bytes}）。`;
        const saved = persona.save({ id: card.id, name: args.name ? String(args.name) : card.name, body: content, note: String(args.note ?? 'soul_update') });
        return `已更新人格核心「${saved.name}」到 v${saved.version}（旧版已进历史）。`;
      },
    ),
  ];
}
