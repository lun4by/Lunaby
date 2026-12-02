module.exports = {
  DEFAULT_PREFIX: 'l.',
  DISCORD_MESSAGE_MAX_LENGTH: 2000,

  // Chat history and memory
  MAX_CONVERSATION_LENGTH: 15,
  MAX_CONVERSATION_AGE_MS: 12 * 60 * 60 * 1000,
  CONVERSATION_CLEANUP_INTERVAL_MS: 30 * 60 * 1000,

  // Moderation logs older than this are deleted (MOD_LOG_RETENTION_DAYS overrides, 0 keeps all)
  MOD_LOG_RETENTION_DAYS: 180,
  MOD_LOG_CLEANUP_INTERVAL_MS: 24 * 60 * 60 * 1000,
  SUMMARY_MESSAGE_TRUNCATE_LENGTH: 150,
  DETAILED_MEMORY_DISPLAY_COUNT: 15,
  DEFAULT_MEMORY_DISPLAY_COUNT: 3,
  MEMORY_CACHE_EXPIRY_MS: 15 * 60 * 1000,
  MEMORY_EXTRACTION_MAX_TOKENS: 500,
  MEMORY_EXTRACTION_TEMPERATURE: 0.3,

  // AI requests
  AI_TIMEOUT_MS: 60000,
  DEFAULT_MAX_TOKENS: 2048,
  TYPING_INDICATOR_INTERVAL_MS: 5000,

  // Quotas (per 30-day period; -1 = unlimited)
  QUOTA_PERIOD_DAYS: 30,
  UNLIMITED_QUOTA: -1,
  QUOTA_COST_CREDITS_PER_MESSAGE: 10,
  QUOTA_COST_CREDITS_PER_IMAGE: 150,
  USER_ROLES: {
    OWNER: 'owner',
    ADMIN: 'admin',
    PRO: 'pro',
    USER: 'user',
  },
  ROLE_LIMITS: {
    owner: -1,
    admin: -1,
    pro: 120,
    user: 60,
  },
  ROLE_IMAGE_LIMITS: {
    owner: -1,
    admin: -1,
    pro: 15,
    user: 5,
  },

  REQUEST_TYPES: {
    IMAGE: 'image',
    MEMORY: 'memory',
    CODE: 'code',
    CHAT: 'chat',
  },
};
