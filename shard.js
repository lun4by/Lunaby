require('dotenv').config({ quiet: true });
const { ShardingManager } = require('discord.js');
const logger = require('./src/utils/core/logger.js');

const manager = new ShardingManager('./src/index.js', {
    token: process.env.DISCORD_TOKEN,
    totalShards: 'auto',
});

manager.on('shardCreate', (shard) => {
    logger.info('shard', `Shard ${shard.id} đang khởi tạo...`);

    shard.on('ready', () => {
        logger.info('shard', `Shard ${shard.id} đã sẵn sàng!`);
    });

    shard.on('disconnect', () => {
        logger.warn('shard', `Shard ${shard.id} đã mất kết nối.`);
    });

    shard.on('reconnecting', () => {
        logger.info('shard', `Shard ${shard.id} đang kết nối lại...`);
    });

    shard.on('death', (process) => {
        logger.error('shard', `Shard ${shard.id} đã chết với exit code ${process.exitCode}`);
    });
});

// TEMPORARY: one-off MariaDB/MongoDB -> PostgreSQL data migration, before any shard writes.
// Remove with database/migrations/ once production is migrated.
const { runStartupMigrations } = require('./database/migrations');

runStartupMigrations()
    .then(() => manager.spawn())
    .catch((error) => {
        logger.error('shard', 'Không thể khởi tạo shards:', error);
    });

const API_URL = process.env.Lunaby_BASE + '/health';

setInterval(async () => {
    try {
        const response = await fetch(API_URL);
        if (response.ok) {
            logger.info("ping", "Pinged API to keep it awake!");
        } else {
            logger.warn("ping", `API returned status: ${response.status}`);
        }
    } catch (error) {
        logger.error("ping", "Failed to ping API:", error.message);
    }
}, 20 * 60 * 1000);
