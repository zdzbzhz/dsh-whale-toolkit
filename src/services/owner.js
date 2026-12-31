/**
 * owner 解析（纯函数）：通道 + 外部 ID → 同一个 owner。
 * 只认 session id / header 里的身份，不看昵称。
 */
const DM_PATTERN = /^onebot-private-([^-]+)/;
const GROUP_PATTERN = /^onebot-group-([^-]+)/;

export function resolveOwner(session, config = {}) {
  const map = config.ownerMap && typeof config.ownerMap === 'object' ? config.ownerMap : {};
  const fallback = String(config.ownerId || 'local').trim() || 'local';
  const id = String(session?.id ?? '');
  const header = session?.header ?? {};
  if (header.ownerId) {
    const explicit = String(header.ownerId);
    return { ownerId: explicit, kind: String(header.ownerKind || 'explicit'), externalId: explicit };
  }
  const dm = DM_PATTERN.exec(id);
  if (dm) {
    const mapped = map[`qq:${dm[1]}`];
    return { ownerId: String(mapped ?? `qq-private-${dm[1]}`), kind: 'qq', externalId: dm[1] };
  }
  const group = GROUP_PATTERN.exec(id);
  if (group) {
    // 群聊默认并入主 owner（fallback = ownerId，默认 local），不必再手动配 ownerMap 就能参与注入；
    // 想把某个群隔离开（用独立 owner），在 ownerMap 里显式映射：ownerMap["qq-group:<群号>"] = "qq-group-<群号>"
    const mapped = map[`qq-group:${group[1]}`];
    return { ownerId: String(mapped ?? fallback), kind: 'qq-group', externalId: group[1] };
  }
  return { ownerId: fallback, kind: 'local', externalId: fallback };
}

export function ownerIdOfAgent(agent, config) {
  return resolveOwner(agent?.session, config).ownerId;
}
