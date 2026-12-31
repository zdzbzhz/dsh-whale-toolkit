/**
 * 桌宠事件中枢：内存里的一个扇出点（从 whale-pet 的 hub 搬来，插件内用）。
 * 只保留最近 historySize 条，不落盘、不轮询、闲时零定时器。
 */

export const PET_EVENT_TYPES = Object.freeze(['reasoning', 'text', 'tool', 'turn', 'user']);

const MAX_LINEAGE = 512;

/**
 * 事件里的 agent 是不是 follow 本身，或 follow 的后代（子代理 / 孙代理…）。
 * 父子关系只看事件带的 parent 字段（hub 记下来的 `parentOf`），不靠 id 前缀猜。
 */
export function isFollowing(agent, follow, parentOf) {
  if (!follow) return true;
  let cur = agent;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    if (cur === follow) return true;
    seen.add(cur);
    if (typeof parentOf !== 'function') return false;
    cur = parentOf(cur);
  }
  return false;
}

export class PetEventHub {
  constructor({ historySize = 50, now = () => Date.now() } = {}) {
    this.historySize = Math.max(0, Number(historySize) || 0);
    this.now = now;
    this.history = [];
    this.subscribers = new Set();
    /** agent id → 直接父会话 id（从事件带的 parent 字段来）。 */
    this.parentById = new Map();
  }

  /** 发布一条事件。缺 t 的补当前时间；非法（没有合法 type）的直接丢弃并返回 false。 */
  publish(raw) {
    if (!raw || typeof raw !== 'object') return false;
    const event = { ...raw };
    if (!PET_EVENT_TYPES.includes(event.type)) return false;
    if (!Number.isFinite(event.t)) event.t = this.now();
    if (typeof event.agent !== 'string' || !event.agent) event.agent = 'unknown';
    if (typeof event.parent === 'string' && event.parent && event.parent !== event.agent) {
      if (!this.parentById.has(event.agent)) {
        if (this.parentById.size >= MAX_LINEAGE) {
          this.parentById.delete(this.parentById.keys().next().value);
        }
      }
      this.parentById.set(event.agent, event.parent);
    }
    if (this.historySize > 0) {
      this.history.push(event);
      if (this.history.length > this.historySize) this.history.splice(0, this.history.length - this.historySize);
    }
    for (const fn of this.subscribers) {
      try {
        fn(event);
      } catch {
        /* 单个订阅者出错不影响其他订阅者 */
      }
    }
    return true;
  }

  /** 订阅事件；返回退订函数。 */
  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  recent() {
    return [...this.history];
  }

  /** 直接父会话 id；不知道就 null。 */
  parentOf(id) {
    return this.parentById.get(id) ?? null;
  }

  get subscriberCount() {
    return this.subscribers.size;
  }
}
