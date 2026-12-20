const { ActivityType, Events } = require('discord.js');
const dbClient = require('../services/database/postgres/client');
const ConversationDB = require('../services/database/postgres/ConversationDB');
const MemoryWorker = require('../services/ai/MemoryWorker');
const ModerationDB = require('../services/database/postgres/ModerationDB');
const { leaveBlacklistedGuilds } = require('../handlers/guildHandler');
const { deployGlobalCommands, clearLegacyGuildCommands } = require('../services/system/CommandDeployService');
const CommandsJSONService = require('../services/system/CommandsJSONService');
const MaintenanceService = require('../services/system/MaintenanceService');
const { loadLVoiceCache, cleanupZombieChannels } = require('./voiceStateUpdate.js');
const logger = require('../utils/core/logger.js');
const { initializeTopgg } = require('../services/api/topggService.js');

const presenceIntervalMs = 10 * 1000;
const PRESENCE_TEXT = '/help | lun4by.app';

async function runStartupStep(label, task) {
  try {
    return await task();
  } catch (error) {
    logger.error('system', `${label} failed:`, error.message);
    return null;
  }
}

async function updatePresence(client, shardId) {
  if (!client?.isReady?.() || !client.user) {
    logger.warn('system', `Skipped presence update because client is not ready yet | Shard ${shardId}`);
    return;
  }

  try {
    const maintenance = await MaintenanceService.getState();
    if (maintenance.enabled) {
      await client.user.setPresence({
        activities: [{
          name: `Đang bảo trì | Shard ${shardId}`,
          type: ActivityType.Watching,
        }],
        status: 'dnd',
        afk: false,
      });
      return;
    }

    await client.user.setPresence({
      activities: [{
        name: PRESENCE_TEXT,
        type: ActivityType.Watching,
      }],
      status: 'online',
      afk: false,
    });
  } catch (error) {
    logger.error('system', `Presence update failed on shard ${shardId}:`, error.message);
  }
}

function startPresenceUpdater(client, shardId) {
  void updatePresence(client, shardId);

  const timer = setInterval(() => {
    void updatePresence(client, shardId);
  }, presenceIntervalMs);

  timer.unref?.();
}

async function initializeDatabase() {
  await dbClient.connect();
  await dbClient.ensureSchema();
  await ConversationDB.startCleanup();
  await MemoryWorker.start();
  await ModerationDB.startLogCleanup();
}

async function loadBotCommands(client, loadCommands) {
  const commandCount = await loadCommands(client);
  logger.info('system', `Loaded ${commandCount} commands`);
}

async function initializeReadyState(client, loadCommands) {
  await Promise.all([
    runStartupStep('PostgreSQL init', initializeDatabase),
    runStartupStep('Redis init', () => require('../services/system/CooldownStore').init()),
    runStartupStep('Command loading', () => loadBotCommands(client, loadCommands)),
    runStartupStep('i18n init', () => require('../services/i18n/i18nManager').init()),
  ]);

  await runStartupStep('JSON generation', () => CommandsJSONService.generateCommandsJSON());
  await runStartupStep('Blacklisted guild cleanup', () => leaveBlacklistedGuilds(client));
  await runStartupStep('Global command deploy', () => deployGlobalCommands(client));
  await runStartupStep('Legacy guild command cleanup', () => clearLegacyGuildCommands(client));
  await runStartupStep('lvoice cache load', async () => {
    await loadLVoiceCache();
    await cleanupZombieChannels(client);
  });
  await runStartupStep('Top.gg init', () => initializeTopgg(client));
}

async function startbot(client, loadCommands) {
  client.once(Events.ClientReady, async () => {
    console.log(`
    ██╗     ██╗   ██╗███╗   ██╗ █████╗ ██████╗ ██╗   ██╗
    ██║     ██║   ██║████╗  ██║██╔══██╗██╔══██╗╚██╗ ██╔╝
    ██║     ██║   ██║██╔██╗ ██║███████║██████╔╝ ╚████╔╝ 
    ██║     ██║   ██║██║╚██╗██║██╔══██║██╔══██╗  ╚██╔╝  
    ███████╗╚██████╔╝██║ ╚████║██║  ██║██████╔╝   ██║   
    ╚══════╝ ╚═════╝ ╚═╝  ╚═══╝╚═╝  ╚═╝╚═════╝    ╚═╝   
    `);

    const shardId = client.shard?.ids[0] ?? 0;

    startPresenceUpdater(client, shardId);

    await initializeReadyState(client, loadCommands);

    logger.info('system', `Bot is ready! Logged in as ${client.user.tag} | Shard ${shardId}`);
  });
}

module.exports = { startbot, updatePresence };
