/**
 * 写作工具组（whale_write_*，鲸鱼工具箱 0.2 第二个能力块）：9 个工具。
 * 写作提升 = 体检(critique) → 诊断/改法示范(rewrite_hint) → 改 → 再审；迭代记录(progress)。
 * 只做「结构、存储、规则检查」：不内置样文、不内置模型、不调用 LLM；需要模型判断的地方返回 modelRequests。
 * 存储：<dataDir>/writing/<项目名>/{style.json, outline.md, bible.md, check.log, critiques/}
 */
import { createWritingService } from '../../services/writing.js';

function invalid(message, hint) {
  return { ok: false, code: 'E_INVALID_ARG', message, ...(hint ? { hint } : {}) };
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isInteger(value) {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
}

async function guard(fn) {
  try {
    return await fn();
  } catch (error) {
    return {
      ok: false,
      code: error?.code ?? 'E_ERROR',
      message: String(error?.message ?? error),
      ...(error?.hint ? { hint: error.hint } : {}),
    };
  }
}

export function buildWritingTools(h) {
  const { defineTool, appConfig } = h;

  const svc = () => {
    const live = typeof h.svc === 'function' ? h.svc('writing') : null;
    if (live && typeof live.learnStyle === 'function') return live;
    if (h.writingService && typeof h.writingService.learnStyle === 'function') return h.writingService;
    const dataDir = String(appConfig?.dataDir ?? h.dataRoot ?? '').trim();
    if (!dataDir) throw Object.assign(new Error('写作工具缺少 dataDir（appConfig.dataDir / dataRoot）'), { code: 'E_NO_DATA_DIR' });
    return createWritingService({ dataDir });
  };

  const requireTextArgs = (args) => {
    if (args.text !== undefined && args.text !== null && typeof args.text !== 'string') return 'text 必须是字符串';
    if (args.path !== undefined && args.path !== null && typeof args.path !== 'string') return 'path 必须是字符串';
    if (args.filePath !== undefined && args.filePath !== null && typeof args.filePath !== 'string') return 'filePath 必须是字符串';
    if (!isNonEmptyString(args.text) && !isNonEmptyString(args.path) && !isNonEmptyString(args.filePath)) {
      return '需要 text（正文）或 path（文件路径）之一（filePath 与 path 同义）';
    }
    return null;
  };

  const pickPath = (args) => (isNonEmptyString(args.path) ? args.path : args.filePath);

  const projectError = (args) => (isNonEmptyString(args.project) ? null : '缺少参数 project（项目名）');

  return [
    defineTool(
      'whale_write_style_learn',
      '（可选，不是必需）喂样文（text 正文 或 path 文件路径）→ 生成文风档案：句长分布、高频词、标点习惯、对白占比、人称、段落长度；存到 <dataDir>/writing/<项目名>/style.json。纯统计、不调用模型。不提供样文也能用其他写作工具。',
      {
        project: { type: 'string', description: '项目名（决定存储目录 writing/<项目名>/）' },
        text: { type: 'string', description: '样文正文（与 path 二选一）' },
        path: { type: 'string', description: '样文文件路径（与 text 二选一，UTF-8）' },
        filePath: { type: 'string', description: '同 path（旧参数名，二选一）' },
      },
      ['project'],
      (args) => {
        const bad = projectError(args) ?? requireTextArgs(args);
        if (bad) return invalid(bad);
        return guard(() => svc().learnStyle({ project: args.project, text: args.text, path: pickPath(args), filePath: args.filePath }));
      },
    ),

    defineTool(
      'whale_write_style_show',
      '读项目的文风档案（<dataDir>/writing/<项目名>/style.json，可选功能）；没学过会返回 E_NOT_FOUND（不影响 critique/rewrite_hint/progress/polish）。',
      { project: { type: 'string', description: '项目名' } },
      ['project'],
      (args) => {
        const bad = projectError(args);
        if (bad) return invalid(bad);
        return guard(() => svc().readStyleProfile(args.project));
      },
    ),

    defineTool(
      'whale_write_outline',
      '按题材（genre）和目标字数（wordCount）生成大纲模板，存 <dataDir>/writing/<项目名>/outline.md。只有结构、节拍和占位（【待填】），不写正文。',
      {
        project: { type: 'string', description: '项目名' },
        genre: { type: 'string', description: '题材：通用/悬疑/言情/科幻/奇幻/武侠/现实/恐怖/历史（可写近似名）' },
        wordCount: { type: 'integer', description: '目标字数（100–2000000，默认 8000）' },
        chapterWords: { type: 'integer', description: '每章目标字数（300–20000，默认 3000）' },
        title: { type: 'string', description: '大纲标题（默认用项目名）' },
      },
      ['project'],
      (args) => {
        const bad = projectError(args);
        if (bad) return invalid(bad);
        if (args.genre !== undefined && args.genre !== null && typeof args.genre !== 'string') return invalid('genre 必须是字符串');
        if (args.title !== undefined && args.title !== null && typeof args.title !== 'string') return invalid('title 必须是字符串');
        if (args.wordCount !== undefined && args.wordCount !== null && (!isInteger(args.wordCount) || args.wordCount < 100 || args.wordCount > 2_000_000)) {
          return invalid('wordCount 必须是 100–2000000 的整数');
        }
        if (args.chapterWords !== undefined && args.chapterWords !== null && (!isInteger(args.chapterWords) || args.chapterWords < 300 || args.chapterWords > 20_000)) {
          return invalid('chapterWords 必须是 300–20000 的整数');
        }
        return guard(() => svc().createOutline({
          project: args.project,
          genre: args.genre,
          wordCount: args.wordCount,
          chapterWords: args.chapterWords,
          title: args.title,
        }));
      },
    ),

    defineTool(
      'whale_write_bible',
      '设定集管理：角色 / 地点 / 时间线 / 关系（还有线索），存 <dataDir>/writing/<项目名>/bible.md。action=show 读全部；add 新增条目（重名报 E_EXISTS）；set 新增或合并字段；remove 删除条目。条目是 ### 名字，字段是 - 字段：值（fields 对象，或 content 写进「说明」）。',
      {
        project: { type: 'string', description: '项目名' },
        action: { type: 'string', description: 'show（默认）/ add / set / remove' },
        section: { type: 'string', description: 'characters(角色) / locations(地点) / timeline(时间线) / relations(关系) / clues(线索)' },
        name: { type: 'string', description: '条目名（角色名、地点名、事件名；关系写成 A→B）' },
        fields: { type: 'object', additionalProperties: true, description: '字段对象（字段名 → 值；数组会用顿号连接）' },
        content: { type: 'string', description: '快捷写法：写进条目的「说明」字段' },
      },
      ['project', 'action'],
      (args) => {
        const bad = projectError(args);
        if (bad) return invalid(bad);
        if (!isNonEmptyString(args.action)) return invalid('缺少 action（show / add / set / remove）');
        if (args.fields !== undefined && args.fields !== null && (typeof args.fields !== 'object' || Array.isArray(args.fields))) {
          return invalid('fields 必须是对象（字段名 → 值）');
        }
        if (args.section !== undefined && args.section !== null && typeof args.section !== 'string') return invalid('section 必须是字符串');
        if (args.name !== undefined && args.name !== null && typeof args.name !== 'string') return invalid('name 必须是字符串');
        if (args.content !== undefined && args.content !== null && typeof args.content !== 'string') return invalid('content 必须是字符串');
        return guard(() => svc().bibleAction({
          project: args.project,
          action: args.action,
          section: args.section,
          name: args.name,
          fields: args.fields,
          content: args.content,
        }));
      },
    ),

    defineTool(
      'whale_write_check',
      '连续性检查：对照设定集查名字（正名/别名/未登记）、时间线顺序、线索埋设回收；返回问题清单，并把每次检查追加到 <dataDir>/writing/<项目名>/check.log。规则判不了的语义连续性问题放在 modelRequests 里交主会话。',
      {
        project: { type: 'string', description: '项目名' },
        text: { type: 'string', description: '要检查的正文（与 path 二选一）' },
        path: { type: 'string', description: '正文文件路径（与 text 二选一）' },
        filePath: { type: 'string', description: '同 path（旧参数名，二选一）' },
        names: { type: 'array', items: { type: 'string' }, description: '额外检查的名字清单（会核对是否登记、正文是否出现）' },
      },
      ['project'],
      (args) => {
        const bad = projectError(args) ?? requireTextArgs(args);
        if (bad) return invalid(bad);
        if (args.names !== undefined && args.names !== null) {
          if (!Array.isArray(args.names) || args.names.some((n) => typeof n !== 'string')) return invalid('names 必须是字符串数组');
        }
        return guard(() => svc().checkContinuity({
          project: args.project,
          text: args.text,
          path: pickPath(args),
          filePath: args.filePath,
          names: args.names,
        }));
      },
    ),

    defineTool(
      'whale_write_polish',
      '给润色清单：每条引原句 + 理由（长句、重复字、叹号密度、高频词密度、对白占比、人称、句长均值）。有 style.json 按档案比较；没有也能用，退化成通用规则（长句>45 字，与 critique 统一；叹号>5 个/千字；重复词≥3 次，和 repeat_word 同一套过滤）。不直接改写，改写请求放 modelRequests 交主会话。',
      {
        project: { type: 'string', description: '项目名' },
        text: { type: 'string', description: '要润色的正文（与 path 二选一）' },
        path: { type: 'string', description: '正文文件路径（与 text 二选一）' },
        filePath: { type: 'string', description: '同 path（旧参数名，二选一）' },
        limit: { type: 'integer', description: '最多返回多少条（1–50，默认 20）' },
        ignoreWords: { type: 'array', items: { type: 'string' }, description: '可选：重复词白名单（专名/主题词），不报这些词的重复' },
      },
      ['project'],
      (args) => {
        const bad = projectError(args) ?? requireTextArgs(args);
        if (bad) return invalid(bad);
        if (args.limit !== undefined && args.limit !== null && (!isInteger(args.limit) || args.limit < 1 || args.limit > 50)) {
          return invalid('limit 必须是 1–50 的整数');
        }
        if (args.ignoreWords !== undefined && args.ignoreWords !== null && (!Array.isArray(args.ignoreWords) || args.ignoreWords.some((w) => typeof w !== 'string'))) {
          return invalid('ignoreWords 必须是字符串数组');
        }
        return guard(() => svc().polish({
          project: args.project,
          text: args.text,
          path: pickPath(args),
          filePath: args.filePath,
          limit: args.limit,
          ignoreWords: args.ignoreWords,
        }));
      },
    ),

    defineTool(
      'whale_write_critique',
      '写作体检（教练循环第一步，纯规则不调模型）：输入 project + text 或 path（也接受 filePath），机械层 15 维：长句、句长节奏、重复词/重复字、套话/口水词、形容词副词密度、对白占比、段落长度、连续同主语、同义重复、被动句、感叹号连用、视角标记、环境描写（环境句占比/背景板/纯景堆叠/空泛细节）、AI 味/金句腔（ai_flavor：对白三连短句口号、格言句式、排比短句、升华词扎堆、段尾点题，全部 info 的启发式）；输出 维度×发现（引原句+位置），自动写 <dataDir>/writing/<项目名>/critiques/round-<n>.md 并记 critiques/ledger.json。语义层（人物动机/场景/结构/逻辑硬伤）规则判不了，标【待评】交主会话补评；补评结果可用 semantic 入参回写（落 ledger 和报告）。可选 minChars/maxChars/targetChars 做篇幅检查；ignoreWords 给重复词白名单。Top 项用于优先改。',
      {
        project: { type: 'string', description: '项目名（决定存储目录 writing/<项目名>/）' },
        text: { type: 'string', description: '要体检的稿子正文（与 path 二选一）' },
        path: { type: 'string', description: '稿子文件路径（与 text 二选一，UTF-8）' },
        filePath: { type: 'string', description: '同 path（旧参数名，二选一）' },
        top: { type: 'integer', description: 'Top 优先改返回几条（1–10，默认 3，便于一轮只改 Top3）' },
        label: { type: 'string', description: '可选：本轮备注/标签（写进报告和 ledger）' },
        ignoreWords: { type: 'array', items: { type: 'string' }, description: '可选：重复词白名单（专名/主题词），不报这些词的重复' },
        minChars: { type: 'integer', description: '可选：篇幅下限（去空白字符数），低于则 length.status = under' },
        maxChars: { type: 'integer', description: '可选：篇幅上限，超过则 length.status = over' },
        targetChars: { type: 'integer', description: '可选：目标字数（按 ±10% 区间判 ok/under/over）' },
        semantic: { type: 'object', additionalProperties: true, description: '可选：主会话四项语义补评（通过 / 问题+建议），如 { motivation: "通过", scene: { status: "问题", issue: "…", suggestion: "…" }, structure: "通过", logic: "通过" }；不传保持【待评】' },
      },
      ['project'],
      (args) => {
        const bad = projectError(args) ?? requireTextArgs(args);
        if (bad) return invalid(bad);
        if (args.top !== undefined && args.top !== null && (!isInteger(args.top) || args.top < 1 || args.top > 10)) {
          return invalid('top 必须是 1–10 的整数');
        }
        if (args.label !== undefined && args.label !== null && typeof args.label !== 'string') return invalid('label 必须是字符串');
        if (args.ignoreWords !== undefined && args.ignoreWords !== null && (!Array.isArray(args.ignoreWords) || args.ignoreWords.some((w) => typeof w !== 'string'))) {
          return invalid('ignoreWords 必须是字符串数组');
        }
        for (const [key, label] of [['minChars', 'minChars'], ['maxChars', 'maxChars'], ['targetChars', 'targetChars']]) {
          const v = args[key];
          if (v !== undefined && v !== null && (!isInteger(v) || v < 1 || v > 10_000_000)) return invalid(`${label} 必须是 1–10000000 的整数`);
        }
        if (args.minChars && args.maxChars && args.minChars > args.maxChars) return invalid('minChars 不能大于 maxChars');
        if (args.semantic !== undefined && args.semantic !== null && (typeof args.semantic !== 'object' || Array.isArray(args.semantic))) {
          return invalid('semantic 必须是对象（四项语义补评：motivation / scene / structure / logic）');
        }
        return guard(() => svc().critique({
          project: args.project,
          text: args.text,
          path: pickPath(args),
          filePath: args.filePath,
          top: args.top,
          label: args.label,
          semantic: args.semantic,
          ignoreWords: args.ignoreWords,
          minChars: args.minChars,
          maxChars: args.maxChars,
          targetChars: args.targetChars,
        }));
      },
    ),

    defineTool(
      'whale_write_rewrite_hint',
      '改法示范规则库：不给 category 时列出全部问题类别（key/中文名/原则）；给 category（支持中文名，如 长句/套话/视角/环境/金句/AI 味）返回该类的原则、改法清单（删/换/拆/并/改视角/加动作/留潜台词/反衬/呼应…）和改稿自查清单；再给 quote（原句）会生成给主会话的 rewrite_suggestion 请求（要 2–3 种改法 + 为什么更强）。环境描写（environment）的招式围绕「用环境侧面衬托角色行为」；AI 味/金句腔（ai_flavor）的招式是拆排比/删总结句/换口语/加具体动作物件/改细节不喊道理/留废话口癖/改问句或半截话。纯规则不调模型，主会话再据此示范改写。',
      {
        category: { type: 'string', description: '问题类别（critique 的 key 或中文名，如 long_sentence / 长句 / cliche / 套话）；不传则列出全部类别' },
        quote: { type: 'string', description: '可选：要改的原句；给了就生成 rewrite_suggestion 请求' },
      },
      [],
      (args) => {
        if (args.category !== undefined && args.category !== null && typeof args.category !== 'string') return invalid('category 必须是字符串');
        if (args.quote !== undefined && args.quote !== null && typeof args.quote !== 'string') return invalid('quote 必须是字符串');
        return guard(() => svc().rewriteHint({ category: args.category, quote: args.quote }));
      },
    ),

    defineTool(
      'whale_write_progress',
      '写作迭代记录：对比项目多轮 whale_write_critique（读 critiques/ledger.json）——每类问题第几轮出现、有没有复发（出现→消失→再出现）、上一轮 Top 项修了没（按类别计数下降 + 引文是否还在综合判定：已改写 / 已减轻 / 仍存在，依据写在每条后面）、每轮问题密度/字数的进步曲线；写 critiques/progress.md。还没有体检记录时返回 E_NOT_FOUND。',
      { project: { type: 'string', description: '项目名' } },
      ['project'],
      (args) => {
        const bad = projectError(args);
        if (bad) return invalid(bad);
        return guard(() => svc().progress({ project: args.project }));
      },
    ),
  ];
}
