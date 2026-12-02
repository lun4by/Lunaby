const consentService = require('../../services/user/consentService');
const { getGuildLocale } = require('../../utils/guild/guildSettings.js');
const CommandToggleDB = require('../../services/database/postgres/CommandToggleDB');
const MaintenanceService = require('../../services/system/MaintenanceService');
const RoleService = require('../../services/user/RoleService');
const CooldownService = require('../../services/user/CooldownService');
const i18nManager = require('../../services/i18n/i18nManager');
const {
  handlePermissionError,
  hasMemberPermission,
  isMissingPermissionError,
} = require('../../utils/discord/permissionUtils');

const DEFAULT_LOCALE = 'vi';

function bindTranslator(target, locale = DEFAULT_LOCALE) {
  target.t = (key, options) => i18nManager.t(key, locale, options);
  return locale;
}

async function resolveCommandLocale(target, guildId, fallbackLocale = DEFAULT_LOCALE) {
  const locale = guildId ? await getGuildLocale(guildId, fallbackLocale) : fallbackLocale;
  bindTranslator(target, locale);
  return locale;
}

async function resolveCommandAccess(userId) {
  const userRole = await RoleService.getUserRole(userId);
  return {
    userRole,
    isPrivileged: RoleService.isPrivilegedRole(userRole),
  };
}

/** Owner-only commands: restricted strictly to OWNER_ID. */
function isOwnerCommand(command) {
  return Boolean(command?.ownerOnly || command?.prefix?.ownerOnly);
}

/** Bot-admin commands: flagged `adminOnly`, or anything in commands/admin. */
function isAdminCommand(command) {
  return Boolean(command?.adminOnly || command?.prefix?.adminOnly || command?.category === 'admin');
}

async function ensureUserConsent(target, user) {
  const hasConsented = await consentService.hasUserConsented(user.id);
  if (hasConsented) {
    return true;
  }

  try {
    const consentData = consentService.createConsentEmbed(user);
    await target.reply(consentData);
  } catch (error) {
    if (isMissingPermissionError(error)) {
      await handlePermissionError(target, 'sendMessages', user.username, 'reply');
      return false;
    }

    throw error;
  }

  return false;
}

async function ensureCommandEnabledInChannel({
  guildId,
  channelId,
  commandName,
  deny,
}) {
  if (!guildId) {
    return true;
  }

  const isDisabled = await CommandToggleDB.isCommandDisabled(guildId, channelId, commandName);
  if (!isDisabled) {
    return true;
  }

  await deny();
  return false;
}

function getRequiredMemberPermissions(command) {
  return command?.data?.default_member_permissions
    ? BigInt(command.data.default_member_permissions)
    : null;
}

async function ensureMemberPermissions({
  member,
  requiredPermissions,
  deny,
}) {
  // Administrators pass every check; outside a guild there is no member, so it fails closed.
  if (!requiredPermissions || hasMemberPermission(member, requiredPermissions)) {
    return true;
  }

  await deny();
  return false;
}

async function ensureCommandCooldown({
  userId,
  commandName,
  cooldownSeconds,
  isPrivileged,
  deny,
}) {
  if (isPrivileged) {
    return true;
  }

  const { onCooldown, remaining, expiresAtUnix } = CooldownService.check(
    userId,
    commandName,
    cooldownSeconds,
  );

  if (!onCooldown) {
    return true;
  }

  await deny({ remaining, expiresAtUnix });
  return false;
}

function setCommandCooldown(userId, commandName, cooldownSeconds) {
  CooldownService.set(userId, commandName, cooldownSeconds);
}

function getCommandCooldownSeconds(command) {
  return command?.cooldown ?? CooldownService.DEFAULT_COOLDOWN;
}

/**
 * Every check a command must pass before it runs, shared by slash and prefix
 * commands so both enforce the same rules in the same order.
 * `deny(reasonKey, extra)` sends the refusal in the right form.
 * Returns the cooldown to apply after the command ran, or null when denied.
 */
async function checkCommandAccess({ target, command, commandName, user, member, guildId, channelId, deny }) {
  const maintenance = await MaintenanceService.shouldBlockUser(user.id);
  if (maintenance) {
    await deny(
      maintenance.reason ? 'system.maintenance_active_reason' : 'system.maintenance_active',
      maintenance.reason ? { reason: maintenance.reason } : undefined,
    );
    return null;
  }

  if (isOwnerCommand(command) && !MaintenanceService.isOwner(user.id)) {
    await deny('system.owner_only');
    return null;
  }

  const { isPrivileged } = await resolveCommandAccess(user.id);

  if (isAdminCommand(command) && !isPrivileged) {
    await deny('system.no_permission');
    return null;
  }

  if (!(await ensureMemberPermissions({
    member,
    requiredPermissions: getRequiredMemberPermissions(command),
    deny: () => deny('system.missing_server_permissions'),
  }))) {
    return null;
  }

  if (!(await ensureCommandEnabledInChannel({
    guildId,
    channelId,
    commandName,
    deny: () => deny('system.command_disabled_in_channel'),
  }))) {
    return null;
  }

  const cooldownSeconds = getCommandCooldownSeconds(command);
  if (!(await ensureCommandCooldown({
    userId: user.id,
    commandName,
    cooldownSeconds,
    isPrivileged,
    deny: (info) => deny('system.cooldown_wait', info),
  }))) {
    return null;
  }

  if (!(await ensureUserConsent(target, user))) {
    return null;
  }

  return { cooldownSeconds };
}

module.exports = {
  checkCommandAccess,
  isAdminCommand,
  isOwnerCommand,
  bindTranslator,
  ensureCommandCooldown,
  ensureCommandEnabledInChannel,
  ensureMemberPermissions,
  ensureUserConsent,
  getCommandCooldownSeconds,
  getRequiredMemberPermissions,
  resolveCommandAccess,
  resolveCommandLocale,
  setCommandCooldown,
};