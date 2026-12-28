/**
 * 进程内事件总线：模块之间通过它和 service API 交流。事件不落库。
 */
export class EventBus {
  constructor() {
    this.subscribers = new Map();
  }

  on(type, handler) {
    const key = String(type);
    let group = this.subscribers.get(key);
    if (!group) {
      group = new Set();
      this.subscribers.set(key, group);
    }
    group.add(handler);
    let live = true;
    return () => {
      if (!live) return;
      live = false;
      group.delete(handler);
      if (group.size === 0) this.subscribers.delete(key);
    };
  }

  emit(type, payload) {
    const group = this.subscribers.get(String(type));
    if (!group || group.size === 0) return 0;
    let delivered = 0;
    for (const handler of [...group]) {
      try {
        handler(payload);
        delivered += 1;
      } catch {
        /* 一个监听器失败不连累其它监听器 */
      }
    }
    return delivered;
  }

  clear() {
    this.subscribers.clear();
  }
}
