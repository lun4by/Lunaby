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
 * Register slash commands once, globally, instead of once per guild.
 * Only shard 0 does it, and only when the command list changed since the
 * last deploy (set FORCE_COMMAND_DEPLOY=true to push anyway).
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
 * One-time cleanup after the switch to global commands: guild commands left
 * by older versions would show every command twice in those guilds.
 * Each shard clears its own guilds once and remembers that it did.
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
      // The REST manager queues these within Discord's rate limits.
      await client.rest.put(Routes.applicationGuildCommands(applicationId, guild.id), { body: [] });
      cleared++;
    } catch (error) {
      failed++;
      logger.warn('command_deploy', `Could not clear guild commands in ${guild.id}: ${error.message}`);
    }
  }

  // Failures are usually guilds that removed the bot's commands scope; retrying would fail again.
  await BotSettingsDB.set(doneKey, new Date().toISOString(), 'system');
  logger.info('command_deploy', `Cleared legacy guild commands: ${cleared} guilds${failed ? `, ${failed} failed` : ''}`);
  return { cleared, failed };
}

module.exports = { deployGlobalCommands, clearLegacyGuildCommands, commandsHash };
