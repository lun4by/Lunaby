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
 * Kiểm tra người dùng có quyền thực hiện moderation trên `targetMember` hay không.
 * Không thể tác động lên server owner hoặc chính mình; role cao nhất của người thực hiện
 * phải cao hơn target, và từ chối nếu không xác định được vị trí role.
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

/** Thông báo moderation ngắn do AI tạo; trả về null nếu AI không khả dụng. */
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
