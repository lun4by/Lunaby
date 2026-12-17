const crypto = require('node:crypto');
const { Routes } = require('discord.js');
const BotSettingsDB = require('../database/postgres/BotSettingsDB');
const { getCommandsJson } = require('../../handlers/commands/commandRegistry');
const logger = require('../../utils/core/logger');

function commandsHash(commands) {
  return crypto.createHash('sha256').update(JSON.stringify(commands)).digest('hex');
}

function shardInfo(client) {
  return {
    shardId: client.shard?.ids?.[0] ?? 0,
    shardCount: client.shard?.count ?? 1,
  };
}

/**
 * Đăng ký slash command một lần ở phạm vi global thay vì theo từng guild.
 * Chỉ shard 0 thực hiện, và chỉ chạy khi danh sách command thay đổi so với
 * lần deploy trước (đặt FORCE_COMMAND_DEPLOY=true để ép đẩy lại).
 */
async function deployGlobalCommands(client) {
  if (shardInfo(client).shardId !== 0) return { skipped: 'not shard 0' };

  const applicationId = client.application?.id || process.env.CLIENT_ID;
  if (!applicationId) throw new Error('Application id unknown: client not ready and CLIENT_ID not set');

  const commands = getCommandsJson(client);
  if (!commands?.length) throw new Error('No commands to deploy');

  const hashKey = `global_commands_hash:${applicationId}`;
  const hash = commandsHash(commands);
  if (process.env.FORCE_COMMAND_DEPLOY !== 'true' && await BotSettingsDB.get(hashKey) === hash) {
    logger.info('command_deploy', `Global commands unchanged (${commands.length}), skipping deploy`);
    return { skipped: 'unchanged' };
  }

  const deployed = await client.rest.put(Routes.applicationCommands(applicationId), { body: commands });
  await BotSettingsDB.set(hashKey, hash, 'system');
  logger.info('command_deploy', `Deployed ${deployed.length} global commands`);
  return { deployed: deployed.length };
}

/**
 * Dọn dẹp một lần sau khi chuyển sang global command: guild command cũ còn sót lại
 * sẽ khiến mọi command hiển thị trùng hai lần trong các guild đó.
 * Mỗi shard dọn các guild của mình một lần và ghi nhận đã xử lý.
 */
async function clearLegacyGuildCommands(client) {
  const applicationId = client.application?.id || process.env.CLIENT_ID;
  if (!applicationId) return { skipped: 'no application id' };

  const { shardId, shardCount } = shardInfo(client);
  const doneKey = `guild_cmds_cleared:${applicationId}:${shardId}/${shardCount}`;
  if (await BotSettingsDB.get(doneKey)) return { skipped: 'already cleared' };

  let cleared = 0;
  let failed = 0;
  for (const guild of client.guilds.cache.values()) {
    try {
      // REST manager tự xếp hàng theo rate limit của Discord.
      await client.rest.put(Routes.applicationGuildCommands(applicationId, guild.id), { body: [] });
      cleared++;
    } catch (error) {
      failed++;
      logger.warn('command_deploy', `Could not clear guild commands in ${guild.id}: ${error.message}`);
    }
  }

  // Lỗi thường do guild đã gỡ scope commands của bot; thử lại vẫn sẽ thất bại.
  await BotSettingsDB.set(doneKey, new Date().toISOString(), 'system');
  logger.info('command_deploy', `Cleared legacy guild commands: ${cleared} guilds${failed ? `, ${failed} failed` : ''}`);
  return { cleared, failed };
}

module.exports = { deployGlobalCommands, clearLegacyGuildCommands, commandsHash };
