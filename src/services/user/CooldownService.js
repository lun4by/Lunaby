const CooldownStore = require('../system/CooldownStore');

const DEFAULT_COOLDOWN = 5;

function cooldownKey(userId, commandName) {
    return `cd:${userId}:${commandName}`;
}

/** Cooldown state of `userId` for `commandName`; shared between shards when Redis is configured. */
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

/** Start the cooldown. The returned promise never rejects, so callers may ignore it. */
function set(userId, commandName, cooldownSeconds = DEFAULT_COOLDOWN) {
    if (cooldownSeconds <= 0) return Promise.resolve();
    return CooldownStore.set(cooldownKey(userId, commandName), cooldownSeconds * 1000);
}

module.exports = {
    check,
    set,
    DEFAULT_COOLDOWN,
};
