/**
 * 可插拔向量 provider（默认关；embeddings.enabled 是总开关）：
 *   local-hash（本地词面哈希向量，非语义）/ ollama（/api/embed）/ openai（/embeddings 兼容）。
 * 总开关关着 → provider 实际是 none，不调用任何 embedding 模型/服务（检索走关键词、真实化走字面）。
 * 总开关开着但没选来源（provider=none/空）→ 按 local-hash 兜底（词面哈希，不联网）。
 * 网络失败/超时都返回 {ok:false}，检索自动退回关键词。
 */
import { uniqueTerms } from '../util/text.js';

/** 本地词面哈希向量：词项哈希到一个维度并带符号，最后 L2 归一。 */
export function hashEmbed(text, dim = 256) {
  const size = Math.max(8, Math.floor(Number(dim) || 256));
  const vector = new Array(size).fill(0);
  const terms = uniqueTerms(text);
  if (terms.length === 0) return vector;
  for (const term of terms) {
    let h = 0x811c9dc5;
    for (let i = 0; i < term.length; i += 1) {
      h ^= term.codePointAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    const bucket = h % size;
    const signed = (h >>> 9) & 1 ? 1 : -1;
    vector[bucket] += signed;
  }
  let squares = 0;
  for (const x of vector) squares += x * x;
  const norm = Math.sqrt(squares) || 1;
  return vector.map((x) => x / norm);
}

export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  if (aa === 0 || bb === 0) return 0;
  return dot / Math.sqrt(aa * bb);
}

async function postJson(fetchImpl, url, payload, timeoutMs, extraHeaders = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('当前环境没有 fetch');
  const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 15000)) : undefined;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : '?'}`);
  return res.json();
}

export function createEmbedder(config = {}, { fetchImpl = globalThis.fetch, logger = null } = {}) {
  const options = {
    enabled: false,
    provider: 'none',
    endpoint: '',
    model: '',
    apiKey: '',
    dim: 256,
    batchSize: 16,
    timeoutMs: 15000,
    ...config,
  };
  const requested = String(options.provider || 'none');
  // 总开关开着但没选来源 → local-hash 兜底；总开关关掉 → none（一个模型/服务都不调）。
  const provider = options.enabled ? (requested === 'none' || requested === '' ? 'local-hash' : requested) : 'none';

  async function embed(input) {
    const texts = (Array.isArray(input) ? input : [input]).map((t) => String(t ?? ''));
    if (texts.length === 0) return { ok: true, vectors: [] };
    try {
      if (provider === 'local-hash') return { ok: true, vectors: texts.map((t) => hashEmbed(t, options.dim)) };
      if (provider === 'ollama') {
        const base = String(options.endpoint || 'http://127.0.0.1:11434').replace(/\/+$/, '');
        const json = await postJson(fetchImpl, `${base}/api/embed`, { model: options.model || 'nomic-embed-text', input: texts }, options.timeoutMs);
        const vectors = Array.isArray(json?.embeddings) ? json.embeddings : json?.embedding ? [json.embedding] : [];
        if (vectors.length !== texts.length) throw new Error('ollama embeddings 数量不匹配');
        return { ok: true, vectors };
      }
      if (provider === 'openai') {
        const base = String(options.endpoint || 'http://127.0.0.1:8080/v1').replace(/\/+$/, '');
        const headers = options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {};
        const json = await postJson(fetchImpl, `${base}/embeddings`, { model: options.model || 'text-embedding-3-small', input: texts }, options.timeoutMs, headers);
        const rows = Array.isArray(json?.data) ? json.data.slice().sort((x, y) => (x.index ?? 0) - (y.index ?? 0)) : [];
        const vectors = rows.map((r) => r?.embedding).filter((v) => Array.isArray(v));
        if (vectors.length !== texts.length) throw new Error('embeddings 数量不匹配');
        return { ok: true, vectors };
      }
      return { ok: false, message: '向量检索未启用（embeddings.enabled/provider）', vectors: [] };
    } catch (error) {
      logger?.warn?.(`[embeddings] ${provider} 调用失败，退回关键词检索: ${error?.message ?? error}`);
      return { ok: false, message: String(error?.message ?? error), vectors: [] };
    }
  }

  return {
    enabled: provider !== 'none',
    provider,
    dim: Number(options.dim) || 256,
    model: String(options.model || ''),
    options,
    embed,
  };
}

/** 是不是真语义模型（ollama / OpenAI 兼容）；local-hash 只是没配真模型时的本地兜底。 */
export function isRealEmbeddingProvider(provider) {
  return provider === 'ollama' || provider === 'openai';
}

/**
 * 真模型配置时，语义匹配必须走真向量；local-hash 只在明确选了 local-hash（没配真模型）时兜底。
 * 传入 embedder → 返回 true 表示“该用真向量”。
 */
export function useRealEmbedding(embedder) {
  return !!(embedder && embedder.enabled && isRealEmbeddingProvider(String(embedder.provider || 'none')));
}
