const MemoryDB = require('../database/postgres/MemoryDB');
const ProfileDB = require('../database/postgres/ProfileDB');
const logger = require('../../utils/core/logger');
const TtlCache = require('../../utils/core/ttlCache');
const AICore = require('./AICore');
const prompts = require('../../config/prompts');
const SecurityUtils = require('../../utils/security/SecurityUtils');
const CryptoUtils = require('../../utils/security/CryptoUtils');
const {
  MEMORY_CACHE_EXPIRY_MS,
  MEMORY_EXTRACTION_MAX_TOKENS,
  MEMORY_EXTRACTION_TEMPERATURE,
} = require('../../config/constants');

/** personalInfo keys the extractor may fill. Anything else it returns is ignored. */
const EXTRACTABLE_PERSONAL_FIELDS = ['name', 'nickname', 'age', 'location', 'occupation', 'birthday', 'timezone'];
/** Stored encrypted. */
const SENSITIVE_FIELDS = ['name', 'nickname', 'location', 'customInstructions', 'birthday'];
const PREFERENCE_LISTS = ['likes', 'dislikes', 'hobbies', 'topics'];
const MEMORY_CATEGORIES = ['preference', 'fact', 'event', 'achievement'];
/** Settings a user controls from /personalize or the dashboard; PostgreSQL user_profiles holds the latest value. */
const PERSONALIZATION_FIELDS = ['occupation', 'customInstructions'];
const PRIVACY_FIELDS = ['allowSearchHistoryReference', 'allowMemoryStorage'];

const MAX_MEMORIES = 50;
const MAX_PREFERENCE_ITEMS = 20;
const MIN_EXTRACTION_MESSAGE_LENGTH = 12;
const EXTRACTION_TIMEOUT_MS = 20000;
/**
 * JSON mode: LunabyAPI forwards it to the model (Heroku gpt-oss-120b), which then
 * replies with a bare JSON object, and skips Discord formatting that could alter it.
 * Older API versions ignore the field; parseExtraction still copes with extra text.
 */
const EXTRACTION_RESPONSE_FORMAT = Object.freeze({ type: 'json_object' });

function coerceBoolean(value, fallback = undefined) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['false', '0', 'off', 'no'].includes(normalized)) return false;
    if (['true', '1', 'on', 'yes'].includes(normalized)) return true;
  }
  return fallback;
}

function defaultMemory(userId) {
  return {
    userId,
    personalInfo: {},
    preferences: { likes: [], dislikes: [], hobbies: [], topics: [] },
    memories: [],
    interactionStats: { totalMessages: 0, lastInteraction: null },
    currentContext: { activeGoals: [] },
    privacy: {
      allowMemoryStorage: true,
      allowPersonalInfoExtraction: true,
      allowSearchHistoryReference: true,
    },
  };
}

function decryptValue(value, label) {
  try {
    return CryptoUtils.decrypt(value);
  } catch (error) {
    logger.warn('memory_service', `Failed to decrypt ${label}: ${error.message}`);
    return value;
  }
}

const UNSAFE_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

/** Set a dotted path (`personalInfo.name`) on a plain object, creating parents. */
function setPath(target, path, value) {
  const segments = String(path).split('.');
  if (!segments.every((segment) => segment && !UNSAFE_PATH_SEGMENTS.has(segment))) return;

  let node = target;
  for (const segment of segments.slice(0, -1)) {
    if (!node[segment] || typeof node[segment] !== 'object' || Array.isArray(node[segment])) node[segment] = {};
    node = node[segment];
  }
  node[segments[segments.length - 1]] = value;
}

/** Stored document -> plain memory object with defaults and decrypted fields. */
function fromDocument(userId, doc) {
  const base = defaultMemory(userId);
  if (!doc) return base;

  const personalInfo = { ...(doc.personalInfo || {}) };
  for (const field of SENSITIVE_FIELDS) {
    if (personalInfo[field]) personalInfo[field] = decryptValue(personalInfo[field], `personalInfo.${field}`);
  }

  return {
    ...base,
    personalInfo,
    preferences: { ...base.preferences, ...(doc.preferences || {}) },
    memories: (doc.memories || []).map((memory) => ({ ...memory, content: decryptValue(memory.content, `memory ${memory.id}`) })),
    interactionStats: { ...base.interactionStats, ...(doc.interactionStats || {}) },
    currentContext: { ...base.currentContext, ...(doc.currentContext || {}) },
    privacy: { ...base.privacy, ...(doc.privacy || {}) },
  };
}

function encryptIfSensitive(key, value) {
  const field = key.replace(/^personalInfo\./, '');
  return SENSITIVE_FIELDS.includes(field) && typeof value === 'string' ? CryptoUtils.encrypt(value) : value;
}

/** Clean text the model extracted before it is stored; null when it must not be stored. */
function safeText(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  if (!text || !SecurityUtils.validateMemoryContent(text).isValid) return null;
  return SecurityUtils.sanitizeInput(text);
}

function parseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extraction result, or null when there is nothing to remember. JSON mode returns
 * a bare object; the `{...}` search is a fallback for replies with text around it.
 */
function parseExtraction(content) {
  const text = String(content || '').trim();
  const match = text.match(/\{[\s\S]*\}/);
  const parsed = parseJsonObject(text) || (match ? parseJsonObject(match[0]) : null);
  return parsed?.extracted ? parsed : null;
}

/**
 * Long-term memory per user (PostgreSQL `user_memories`): facts the bot learned,
 * preferences and stats. Personalization the user sets explicitly
 * (occupation, custom instructions, privacy toggles) lives in
 * `user_profiles.extra_data`, shared with the dashboard, and wins over
 * `user_memories`.
 */
class MemoryService {
  constructor() {
    this.cache = new TtlCache(MEMORY_CACHE_EXPIRY_MS);
  }

  async getUserMemory(userId) {
    try {
      return await this.cache.wrap(userId, async () => {
        const [doc, personalization] = await Promise.all([
          MemoryDB.get(userId),
          ProfileDB.getPersonalization(userId),
        ]);
        const memory = fromDocument(userId, doc);

        for (const field of PERSONALIZATION_FIELDS) {
          if (personalization?.personalInfo?.[field] !== undefined) {
            memory.personalInfo[field] = personalization.personalInfo[field];
          }
        }
        for (const field of PRIVACY_FIELDS) {
          memory.privacy[field] = coerceBoolean(personalization?.privacy?.[field], coerceBoolean(memory.privacy[field], true));
        }
        return memory;
      });
    } catch (error) {
      logger.error('memory_service', `Error getting user memory for ${userId}:`, error);
      return defaultMemory(userId);
    }
  }

  /**
   * Set dotted fields (`personalInfo.x`, `privacy.y`). Personalization fields
   * are also written to user_profiles so the dashboard sees them.
   */
  async updateUserMemory(userId, updates) {
    try {
      const set = {};
      const profileUpdates = { personalInfo: {}, privacy: {} };

      for (const [key, value] of Object.entries(updates)) {
        set[key] = encryptIfSensitive(key, value);
        const [section, field] = key.split('.');
        if (section === 'personalInfo' && PERSONALIZATION_FIELDS.includes(field)) profileUpdates.personalInfo[field] = value;
        if (section === 'privacy' && PRIVACY_FIELDS.includes(field)) profileUpdates.privacy[field] = value;
      }

      await MemoryDB.update(userId, (data) => {
        for (const [key, value] of Object.entries(set)) setPath(data, key, value);
        data.lastUpdated = new Date().toISOString();
      });
      if (Object.keys(profileUpdates.personalInfo).length || Object.keys(profileUpdates.privacy).length) {
        await ProfileDB.mergePersonalization(userId, profileUpdates);
      }
      return true;
    } catch (error) {
      logger.error('memory_service', `Error updating user memory for ${userId}:`, error);
      return false;
    } finally {
      this.cache.delete(userId);
    }
  }

  async updatePrivacySettings(userId, privacySettings) {
    const updates = {};
    for (const [key, value] of Object.entries(privacySettings)) {
      updates[`privacy.${key}`] = coerceBoolean(value, true);
    }
    return this.updateUserMemory(userId, updates);
  }

  /** Memory block injected into the system prompt for this turn ('' when nothing to add). */
  buildMemoryContext(memory, currentMessage = '') {
    if (!memory || memory.privacy.allowSearchHistoryReference === false) return '';

    const parts = [];
    const name = memory.personalInfo.nickname || memory.personalInfo.name;
    if (name) parts.push(`Name: ${name}`);
    if (memory.personalInfo.occupation) parts.push(`Occupation: ${memory.personalInfo.occupation}`);

    const { likes = [], dislikes = [], hobbies = [] } = memory.preferences;
    if (likes.length) parts.push(`Likes: ${likes.join(', ')}`);
    if (dislikes.length) parts.push(`Dislikes: ${dislikes.join(', ')}`);
    if (hobbies.length) parts.push(`Hobbies: ${hobbies.join(', ')}`);
    if (memory.currentContext.activeGoals?.length) parts.push(`Current goals: ${memory.currentContext.activeGoals.join(', ')}`);

    const relevant = this.rankMemories(memory.memories, currentMessage).slice(0, 5);
    if (relevant.length) parts.push(`Things the user told you before:\n${relevant.map((m) => `- ${m.content}`).join('\n')}`);

    return parts.length ? `[What you remember about this user]\n${parts.join('\n')}` : '';
  }

  /** Memories sorted by importance, keyword overlap with the message and recency. */
  rankMemories(memories = [], currentMessage = '') {
    const keywords = currentMessage.toLowerCase().split(/\s+/).filter((word) => word.length > 3);
    const now = Date.now();

    return memories
      .map((memory) => {
        const content = String(memory.content || '').toLowerCase();
        const tags = (memory.tags || []).map((tag) => String(tag).toLowerCase());
        const daysAgo = (now - new Date(memory.timestamp).getTime()) / 86400000;
        const score = (memory.importance || 5)
          + keywords.filter((keyword) => content.includes(keyword)).length * 2
          + keywords.filter((keyword) => tags.some((tag) => tag.includes(keyword) || keyword.includes(tag))).length * 3
          + (daysAgo < 7 ? 2 : daysAgo < 30 ? 1 : 0);
        return { ...memory, score };
      })
      .sort((a, b) => b.score - a.score);
  }

  async addMemory(userId, { content, category = 'fact', importance = 5, source = 'manual', tags = [] }) {
    const memory = await this.getUserMemory(userId);
    if (memory.privacy.allowMemoryStorage === false) return false;

    const normalized = content.trim().toLowerCase();
    if (memory.memories.some((existing) => String(existing.content).trim().toLowerCase() === normalized)) return false;

    const entry = {
      id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
      content: CryptoUtils.encrypt(content),
      category: MEMORY_CATEGORIES.includes(category) ? category : 'fact',
      importance: Math.min(10, Math.max(1, Math.trunc(Number(importance)) || 5)),
      timestamp: new Date().toISOString(),
      source,
      tags: Array.isArray(tags) ? tags.slice(0, 5).map(String) : [],
    };

    try {
      await MemoryDB.update(userId, (data) => {
        // Keep only the newest MAX_MEMORIES so the document cannot grow forever.
        const memories = Array.isArray(data.memories) ? data.memories : [];
        data.memories = [...memories, entry].slice(-MAX_MEMORIES);
        data.lastUpdated = entry.timestamp;
      });
      return true;
    } catch (error) {
      logger.error('memory_service', `Error adding memory for ${userId}:`, error);
      return false;
    } finally {
      this.cache.delete(userId);
    }
  }

  /**
   * Ask the model what is worth remembering from one exchange and store it.
   * Runs after the reply was sent; never throws.
   */
  async extractMemoryFromConversation(userId, userMessage, aiResponse) {
    try {
      if (String(userMessage || '').trim().length < MIN_EXTRACTION_MESSAGE_LENGTH) return null;

      const memory = await this.getUserMemory(userId);
      if (memory.privacy.allowMemoryStorage === false || memory.privacy.allowPersonalInfoExtraction === false) return null;

      const result = await AICore.processChatCompletion([
        { role: 'system', content: 'You extract user facts and reply with JSON only.' },
        { role: 'user', content: AICore.renderTemplate(prompts.memory.extraction, { userMessage, aiResponse }) },
      ], {
        max_tokens: MEMORY_EXTRACTION_MAX_TOKENS,
        temperature: MEMORY_EXTRACTION_TEMPERATURE,
        response_format: EXTRACTION_RESPONSE_FORMAT,
        timeoutMs: EXTRACTION_TIMEOUT_MS,
        // Internal call: no web search for it.
        tool_choice: 'none',
      });

      const extracted = parseExtraction(result.content);
      if (!extracted) return null;

      const set = {};
      for (const field of EXTRACTABLE_PERSONAL_FIELDS) {
        const value = safeText(extracted.personalInfo?.[field]);
        if (value) set[`personalInfo.${field}`] = encryptIfSensitive(field, value);
      }

      const additions = {};
      for (const list of PREFERENCE_LISTS) {
        const items = Array.isArray(extracted.preferences?.[list]) ? extracted.preferences[list] : [];
        const safeItems = items.map(safeText).filter(Boolean).slice(0, 5);
        if (safeItems.length) additions[list] = safeItems;
      }

      if (Object.keys(set).length || Object.keys(additions).length) {
        await MemoryDB.update(userId, (data) => {
          for (const [key, value] of Object.entries(set)) setPath(data, key, value);
          for (const [list, items] of Object.entries(additions)) {
            // Add only new items, then keep the newest MAX_PREFERENCE_ITEMS.
            const current = Array.isArray(data.preferences?.[list]) ? data.preferences[list] : [];
            const merged = [...current, ...items.filter((item) => !current.includes(item))];
            setPath(data, `preferences.${list}`, [...new Set(merged)].slice(-MAX_PREFERENCE_ITEMS));
          }
          data.lastUpdated = new Date().toISOString();
        });
        this.cache.delete(userId);
      }

      const memoryText = safeText(extracted.memory?.content);
      if (memoryText) {
        await this.addMemory(userId, { ...extracted.memory, content: memoryText, source: 'auto-extracted' });
      } else if (extracted.memory?.content) {
        logger.warn('memory_service', 'Extracted memory rejected by content validation');
      }

      return extracted;
    } catch (error) {
      logger.warn('memory_service', `Memory extraction skipped for ${userId}: ${error.message}`);
      return null;
    }
  }

  /** Count a message. Updates the cached copy instead of dropping it. */
  async recordInteraction(userId) {
    const now = new Date();
    try {
      await MemoryDB.recordInteraction(userId, now.getTime());
      const cached = this.cache.get(userId);
      if (cached) {
        cached.interactionStats.totalMessages += 1;
        cached.interactionStats.lastInteraction = now;
      }
    } catch (error) {
      logger.error('memory_service', `Error updating interaction stats for ${userId}:`, error);
    }
  }

  async clearUserMemories(userId) {
    try {
      await MemoryDB.delete(userId);
      await ProfileDB.mergePersonalization(userId, {
        personalInfo: { occupation: null, customInstructions: null },
        privacy: { allowSearchHistoryReference: true, allowMemoryStorage: true },
      });
      return true;
    } catch (error) {
      logger.error('memory_service', `Error clearing memories for ${userId}:`, error);
      return false;
    } finally {
      this.cache.delete(userId);
    }
  }
}

module.exports = new MemoryService();
module.exports.parseExtraction = parseExtraction;
module.exports.EXTRACTION_RESPONSE_FORMAT = EXTRACTION_RESPONSE_FORMAT;
module.exports.fromDocument = fromDocument;
