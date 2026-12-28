/**
 * 记忆模块共用的常量、LLM 提示词与行转换小工具（无状态）。
 */

export const DEFAULTS = {
  injectIndex: true,
  indexMaxChars: 1200,
  archiveAfterDays: 180,
  dedupeSimilarity: 0.88,
  maxItemChars: 2000,
  coreMaxChars: 8000,
  coreMaxBytes: 65536,
  mdBackupKeep: 20,
  hotWeight: 0.1,
  hotHalfLifeDays: 30,
  moodWeight: 0.3,
};

export const EXPAND_SYSTEM_PROMPT =
  '你负责给长期记忆补充检索词。下面每行一条记忆，格式「编号|内容」。\n' +
  '请为每条想出：以后别人提到哪些说法时，就该想起这一条。用空格分隔的中文检索词。\n' +
  '只输出每行「编号|词 词 词」，不要解释、不要多余文字。\n' +
  '只留具体、特别的词（称呼、职业、地名、具体事物、专门说法）；\n' +
  '不要「承诺 称呼 陪伴 约定 爱 关系 情绪 温柔 重要 事情 情况 时候 感觉 想法」这类空泛大词；\n' +
  '每条 3~8 个词，每个词 1~6 个字。\n例：\n1|她最喜欢蓝色的衣服\n2|她胃不好要喝温水\n→\n1|蓝色 衣服 裙子\n2|胃 温水 肠胃';

export const JUDGE_SYSTEM_PROMPT =
  '你是长期记忆的守门人。判断这一段对话里有没有值得长期记住的事实：重要约定、偏好、身份信息、状态变化、发生过的重要事件。\n' +
  '日常琐事（吃了什么、天气、寒暄）、一次性的事、猜测、助手自己编的话，一律不记。\n' +
  '只输出 JSON，不要解释、不要代码围栏：{"shouldRemember": true/false, "items": [{"text": "一句完整、自包含的陈述", "topic": "主题（2~6字）", "key": "可选的唯一事实键（会变的事实用，如 称呼 / 供应商A价格）", "importance": 0.1~5}]}。\n' +
  'shouldRemember=false 时 items 必须是 []。';

export const DISTILL_SYSTEM_PROMPT =
  '你是长期记忆整理助手。只从给定片段里挑出值得长期记住的事实：重要约定、偏好、身份信息、状态变化、发生过的重要事件；日常琐事、寒暄、一次性的内容不记。\n' +
  '输出严格是 JSON 数组，每个元素：{"text":"一句完整、自包含的陈述","topic":"主题（2~6字）","key":"可选的唯一事实键（会变的事实用，如 称呼 / 供应商A价格）","importance":0.1~5}。\n' +
  '没有值得记的就输出 []。不要输出解释或代码围栏。';

export function parseJsonObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

export function metaOf(row) {
  try {
    return row?.meta ? parseJsonObject(row.meta) : {};
  } catch {
    return {};
  }
}

export function relatedOf(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string' && x.trim()) : [];
  } catch {
    return String(value)
      .split(/[\s,，]+/)
      .map((x) => x.trim())
      .filter(Boolean);
  }
}

export function itemFromRow(row) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    topic: row.topic,
    key: row.key ?? null,
    text: row.text,
    layer: row.layer,
    source: row.source ?? '',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    supersededBy: row.superseded_by ?? null,
    archived: Number(row.archived) === 1,
    score: Number(row.score || 0),
    meta: row.meta ?? null,
    related: relatedOf(row.related),
    deletedAt: row.deleted_at ? Number(row.deleted_at) : null,
    deletedReason: row.deleted_reason ?? null,
  };
}

export function tombstoneFromRow(row) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    topic: row.topic ?? '',
    key: row.key ?? null,
    text: row.text,
    source: row.source ?? '',
    deletedAt: Number(row.deleted_at),
    reason: row.reason ?? '',
  };
}
