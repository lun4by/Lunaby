const CooldownStore = require('../system/CooldownStore');

const DEFAULT_COOLDOWN = 5;

function cooldownKey(userId, commandName) {
  return `cd:${userId}:${commandName}`;
}

/** Trạng thái cooldown của `userId` cho `commandName`; đồng bộ giữa các shard khi có Redis. */
async function check(userId, commandName) {
  const remainingMs = await CooldownStore.ttl(cooldownKey(userId, commandName));
  if (remainingMs <= 0) {
    return { onCooldown: false, remaining: 0 };
  }

  return {
    onCooldown: true,
    remaining: Math.ceil(remainingMs / 1000),
    expiresAtUnix: Math.ceil((Date.now() + remainingMs) / 1000),
  };
}

/** Bắt đầu cooldown; Promise trả về không bao giờ reject. */
function set(userId, commandName, cooldownSeconds = DEFAULT_COOLDOWN) {
  if (cooldownSeconds <= 0) return Promise.resolve();
  return CooldownStore.set(cooldownKey(userId, commandName), cooldownSeconds * 1000);
}

module.exports = {
  check,
  set,
  DEFAULT_COOLDOWN,
};