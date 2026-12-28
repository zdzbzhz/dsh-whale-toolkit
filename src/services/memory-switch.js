/**
 * 逐会话记忆总开关：memory.sessionSwitch = { defaultOn, sessions: { <sid>: boolean } }。
 * 关掉某会话：不注入 core/index、不读回/不召回、记忆工具拒绝；数据不删。
 */
export function normalizeSessionSwitch(value) {
  const src = value && typeof value === 'object' ? value : {};
  return {
    defaultOn: src.defaultOn !== false,
    sessions: src.sessions && typeof src.sessions === 'object' ? { ...src.sessions } : {},
  };
}

function switchOf(config) {
  const holder = config ?? {};
  return normalizeSessionSwitch(holder.memory?.sessionSwitch ?? holder.sessionSwitch);
}

export function sessionSwitchState(config, sessionId) {
  const sw = switchOf(config);
  const sid = String(sessionId ?? '');
  if (sid && Object.prototype.hasOwnProperty.call(sw.sessions, sid)) return sw.sessions[sid] !== false;
  return sw.defaultOn !== false;
}

export function setSessionSwitch(sw, sessionId, enabled) {
  const next = normalizeSessionSwitch(sw);
  if (!sessionId) return next;
  next.sessions[String(sessionId)] = !!enabled;
  return next;
}

export function clearSessionSwitch(sw, sessionId) {
  const next = normalizeSessionSwitch(sw);
  delete next.sessions[String(sessionId)];
  return next;
}


