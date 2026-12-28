/**
 * 情绪 → 发送层行为参数（纯函数，无 IO）：字数/气泡/停顿/主动开口/颜文字档位。
 * 规则来自 docs/EMOTION.md；由 mood.js 调用。
 */
import { DEFAULTS, clampNum } from './mood-rules.js';

/**
 * @param {{owner:string, enabled:boolean, threshold:number, state:{values:object, energy:string, primary:string|null, secondary:string|null, active:Array}|null, config:object}} input
 */
export function computeMoodBehavior({ owner, enabled, threshold, state = null, config = {} }) {
  const cfg = config;
const base = cfg.behavior || {};

const baseReply = {
  maxChars: Math.round(clampNum(Number(base.baseMaxChars) || DEFAULTS.behavior.baseMaxChars, 20, 400)),
  maxBubbles: Math.round(clampNum(Number(base.baseMaxBubbles) || DEFAULTS.behavior.baseMaxBubbles, 1, 9)),
  msPerChar: Math.max(0, Number(base.msPerChar ?? DEFAULTS.behavior.msPerChar)),
  minDelayMs: Math.max(0, Number(base.minDelayMs ?? DEFAULTS.behavior.minDelayMs)),
  maxDelayMs: Math.max(0, Number(base.maxDelayMs ?? DEFAULTS.behavior.maxDelayMs)),
  firstDelayMs: Math.max(0, Number(base.firstDelayMs ?? DEFAULTS.behavior.firstDelayMs)),
};
  if (!enabled) {
return { enabled: false, owner, threshold, energy: '一般', primary: null, secondary: null, reply: baseReply, proactive: false, emoji: 1, active: [] };
  }
  const st = state;
  if (!st) return { enabled: false, owner, threshold, energy: '一般', primary: null, secondary: null, reply: baseReply, proactive: false, emoji: 1, active: [] };
const active = (id) => (st.values[id] || 0) >= threshold;
const reply = { ...baseReply };
let charMul = 1;
let bubbleAdd = 0;
let msMul = 1;
let delayMul = 1;
let firstMul = 1;
if (st.energy === '精神') {
  charMul *= 1.1;
  msMul *= 0.9;
  delayMul *= 0.9;
}
if (st.energy === '困') {
  charMul *= 0.6;
  bubbleAdd -= 1;
  msMul *= 1.5;
  delayMul *= 1.4;
}
if (active('低落')) {
  charMul *= 0.7;
  bubbleAdd -= 1;
  delayMul *= 1.3;
}
if (active('委屈') || active('炸毛') || active('吃醋')) {
  charMul *= 0.75;
  bubbleAdd -= 1;
  delayMul *= 1.3;
}
if (active('开心')) {
  charMul *= 1.15;
  bubbleAdd += 1;
}
if (active('安心')) charMul *= 1.05;
if (active('得意')) charMul *= 1.1;
if (active('好奇')) charMul *= 1.05;
if (active('害羞')) charMul *= 0.85;
if (active('黏人')) {
  bubbleAdd += 1;
  firstMul *= 0.5;
}
reply.maxChars = Math.round(clampNum(reply.maxChars * charMul, 20, 400));
reply.maxBubbles = Math.round(clampNum(reply.maxBubbles + bubbleAdd, 1, 9));
reply.msPerChar = Math.round(reply.msPerChar * msMul);
reply.minDelayMs = Math.round(reply.minDelayMs * delayMul);
reply.maxDelayMs = Math.round(Math.max(reply.minDelayMs, reply.maxDelayMs * delayMul));
reply.firstDelayMs = Math.round(reply.firstDelayMs * firstMul);

const proactive = active('黏人') && (st.values['黏人'] || 0) >= Number(cfg.proactiveClung ?? DEFAULTS.proactiveClung) && st.energy !== '困';
let emoji = 1;
if (active('开心') || active('安心') || active('害羞')) emoji = 2;
else if (st.energy === '困' || active('低落') || active('委屈')) emoji = 0;

return {
  enabled: true,
  owner,
  threshold,
  energy: st.energy,
  primary: st.primary,
  secondary: st.secondary,
  reply,
  proactive,
  emoji,
  active: st.active.map((x) => ({ emotion: x.id, value: x.value })),
};
}
