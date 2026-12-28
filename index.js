/**
 * 「鲸鱼工具箱」DSH 插件入口（clean-room 重写版）。
 *
 * 插件状态全部落在本地文件与一个 SQLite 库；任何启动/卸载异常都吞掉并降级为空操作，
 * 不影响 DSH 本身的启动与对话。
 */
import { createApp } from './src/app.js';

export const name = 'guizhou';

// 冷启动要等宿主这两个服务就绪再 apply，否则启动早期拿不到 tools / systemPrompt。
export const inject = ['systemPrompt', 'tools'];

export function apply(ctx, config) {
  let app = null;
  ctx.effect(() => {
    try {
      app = createApp({ ctx, config: config ?? {} });
      app.init();
    } catch (error) {
      warn(ctx, `[guizhou] 启动失败（降级为空操作）：${errorText(error)}`);
      try {
        app?.dispose();
      } catch {
        /* 清理失败也不抛 */
      }
      app = null;
    }
    return () => {
      try {
        app?.dispose();
      } catch (error) {
        warn(ctx, `[guizhou] 卸载清理失败：${errorText(error)}`);
      }
      app = null;
    };
  }, 'guizhou.app()');
}

function errorText(error) {
  return error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
}

function warn(ctx, text) {
  try {
    if (ctx?.logger?.warn) ctx.logger.warn(text);
    else console.warn(text);
  } catch {
    /* 日志失败就算了 */
  }
}
