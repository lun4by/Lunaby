const ModerationDB = require('../../services/database/postgres/ModerationDB');
const AICore = require('../../services/ai/AICore');
const prompts = require('../../config/prompts');
const logger = require('../core/logger');

async function logModAction({ guildId, targetId, moderatorId, action, reason, duration, count }) {
  const success = await ModerationDB.addModLog(guildId, targetId, moderatorId, action, {
    reason: reason || 'Không có lý do',
    duration: duration || null,
    count: count || null,
  });
  if (!success) logger.error('moderation', 'Failed to save moderation action to database');
  return success;
}

/**
 * Whether the person running the command may act on `targetMember`.
 * Nobody acts on the server owner or on themselves; otherwise the actor's
 * highest role must be above the target's. Unknown role positions deny.
 */
function canModerateMember(interaction, targetMember) {
  const guild = interaction.guild;
  const actor = interaction.member;
  if (!guild || !actor || !targetMember) return false;
  if (targetMember.id === guild.ownerId || targetMember.id === interaction.user.id) return false;
  if (interaction.user.id === guild.ownerId) return true;

  const actorPosition = actor.roles?.highest?.position;
  const targetPosition = targetMember.roles?.highest?.position;
  if (typeof actorPosition !== 'number' || typeof targetPosition !== 'number') return false;
  return actorPosition > targetPosition;
}

/** Short AI-written message for a moderation action; null when the AI is unavailable. */
function generateModMessage(interaction, promptKey, variables) {
  const prompt = AICore.renderTemplate(prompts.moderation[promptKey], variables);
  return AICore.getOneTimeCompletion(prompt, { language: interaction.t?.('system.lang_name') });
}

function formatDuration(minutes) {
  if (minutes < 60) return `${minutes} phút`;
  if (minutes < 1440) {
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    return `${hours} giờ${mins > 0 ? ` ${mins} phút` : ''}`;
  }
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  return `${days} ngày${hours > 0 ? ` ${hours} giờ` : ''}`;
}

module.exports = {
  logModAction,
  canModerateMember,
  generateModMessage,
  formatDuration,
};
