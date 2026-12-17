const MemoryDB = require('../database/postgres/MemoryDB');
const ProfileDB = require('../database/postgres/ProfileDB');
const AICore = require('./AICore');
const TokenBudget = require('./TokenBudget');
const logger = require('../../utils/core/logger');
const TtlCache = require('../../utils/core/ttlCache');
const prompts = require('../../config/prompts');
const SecurityUtils = require('../../utils/security/SecurityUtils');
const CryptoUtils = require('../../utils/security/CryptoUtils');
const { isFailedAssistantMessage } = require('../../utils/text/historyCleaner');
const {
  normalizeVietnamese,
  computeContentHash,
  cosineSimilarity,
  textSimilarity,
  scoreTextMatch,
} = require('../../utils/text/vietnamese');
const {
  DEFAULT_SCOPE_TYPE,
  MEMORY_CACHE_EXPIRY_MS,
  MEMORY_EXTRACTION_MAX_TOKENS,
  MEMORY_EXTRACTION_TEMPERATURE,
  MEMORY_MIN_ACTIVE_CONFIDENCE,
} = require('../../config/constants');

const EXTRACTABLE_PERSONAL_FIELDS = ['name', 'nickname', 'age', 'location', 'occupation', 'birthday', 'timezone'];
const SENSITIVE_FIELDS = ['name', 'nickname', 'location', 'customInstructions', 'birthday'];
const PREFERENCE_LISTS = ['likes', 'dislikes', 'hobbies', 'topics'];
const MEMORY_TYPES = new Set([
  'profile', 'preference', 'fact', 'relationship', 'project',
  'goal', 'commitment', 'event', 'decision', 'instruction',
]);
const SENSITIVITY_LEVELS = new Set(['public', 'normal', 'private', 'sensitive']);
const LEGACY_TYPE_MAP = {
  preference: 'preference',
  fact: 'fact',
  event: 'event',
  achievement: 'fact',
};

// Các trường từ /personalize hoặc dashboard; bảng user_profiles giữ bản mới nhất.
const PERSONALIZATION_FIELDS = ['occupation', 'customInstructions'];
const PRIVACY_FIELDS = ['allowSearchHistoryReference', 'allowMemoryStorage'];

const MIN_EXTRACTION_MESSAGE_LENGTH = 12;
const MAX_EXTRACTION_CODE_CHARS = 3500;
const EXTRACTION_TIMEOUT_MS = 25000;
const EXTRACTION_RESPONSE_FORMAT = Object.freeze({ type: 'json_object' });

const EXPLICIT_REMEMBER_PATTERNS = [
  /\b(hãy nhớ|nhớ giúp|nhớ giùm|ghi nhớ|lưu ý|đừng quên)\b/i,
  /\b(từ nay|từ giờ|sau này|đừng gọi|hãy gọi|gọi (mình|tôi|em|anh|chị) là)\b/i,
  /\b(tên (mình|tôi|em|anh|chị) là|mình tên|tôi tên|mục tiêu của (mình|tôi)|dự án của (mình|tôi))\b/i,
  /\b(remember that|don't forget|please remember|call me|my name is|my goal is|from now on)\b/i,
];

const SECRET_PATTERNS = [
  /\b(sk-[a-zA-Z0-9_-]{16,}|AIza[0-9A-Za-z_-]{25,}|ghp_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,})\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\b(mật khẩu|password|passcode|otp|mã otp|pin code|api[ _-]?key|secret[ _-]?key|private[ _-]?key|token)\s*[:=is là]+\s*\S{4,}/i,
  /\b(?:\d[ -]?){13,19}\b/,
];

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
    items: [],
    activeItems: [],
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
  if (!value) return value;
  try {
    return CryptoUtils.decrypt(value);
  } catch (error) {
    logger.warn('memory_service', `Failed to decrypt ${label}: ${error.message}`);
    return value;
  }
}

const UNSAFE_PATH_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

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

function containsSecret(text) {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

function safeText(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  if (!text || containsSecret(text) || !SecurityUtils.validateMemoryContent(text).isValid) return null;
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

function parseExtraction(content) {
  const text = String(content || '').trim();
  const match = text.match(/\{[\s\S]*\}/);
  const parsed = parseJsonObject(text) || (match ? parseJsonObject(match[0]) : null);
  return parsed?.extracted ? parsed : null;
}

function isExplicitRememberRequest(userMessage = '') {
  const text = String(userMessage || '').trim();
  if (!text) return false;
  return EXPLICIT_REMEMBER_PATTERNS.some((re) => re.test(text));
}

/** Bộ lọc nhanh trước khi trích xuất: bỏ qua lệnh bot, tin quá ngắn, dump code/log dài và câu hỏi thuần túy. */
function shouldSkipExtraction(userMessage = '', aiResponse = '') {
  const text = String(userMessage || '').trim();
  if (text.length < MIN_EXTRACTION_MESSAGE_LENGTH) return true;
  if (/^[/.!]/.test(text)) return true;
  if (aiResponse && isFailedAssistantMessage({ role: 'assistant', content: aiResponse })) return true;

  const explicit = isExplicitRememberRequest(text);
  if (!explicit) {
    if (text.length > MAX_EXTRACTION_CODE_CHARS) return true;
    const codeFenceMatches = text.match(/```[\s\S]*?```/g) || [];
    const codeChars = codeFenceMatches.reduce((sum, block) => sum + block.length, 0);
    if (codeChars > 0 && codeChars / text.length > 0.65) return true;

    const looksLikeQuestion = /\?\s*$/.test(text) && text.length < 70;
    const hasPersonalSignal = /\b(mình|tôi|tớ|em|anh|chị|my|i'm|i am|prefer|like|love|hate|work|project|dự án|thích|ghét|sống|làm nghề)\b/i.test(text);
    if (looksLikeQuestion && !hasPersonalSignal) return true;
  }

  return false;
}

function normalizeMemoryType(rawType) {
  const lower = String(rawType || 'fact').trim().toLowerCase();
  if (MEMORY_TYPES.has(lower)) return lower;
  return LEGACY_TYPE_MAP[lower] || 'fact';
}

function normalizeSensitivity(rawSensitivity, type) {
  const lower = String(rawSensitivity || '').trim().toLowerCase();
  if (SENSITIVITY_LEVELS.has(lower)) return lower;
  if (type === 'relationship' || type === 'profile') return 'private';
  return 'normal';
}

function formatDateIso(timestamp) {
  const ms = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp);
  if (!Number.isFinite(ms)) return new Date().toISOString().slice(0, 10);
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Service quản lý long-term memory (`memory_items`) theo user: hỗ trợ mã hóa CryptoUtils,
 * khử trùng content_hash, xử lý mâu thuẫn (`superseded`), tombstone, và tìm kiếm lai tiếng Việt.
 */
class MemoryService {
  constructor() {
    this.cache = new TtlCache(MEMORY_CACHE_EXPIRY_MS);
  }

  decryptItem(item) {
    if (!item) return null;
    return {
      ...item,
      content: decryptValue(item.content, `memory_item ${item.id}`),
      timestamp: item.lastConfirmedAt || item.updatedAt || item.createdAt || Date.now(),
    };
  }

  async migrateLegacyDocIfNeeded(userId, doc) {
    if (!doc) return false;
    const candidates = [];

    for (const field of EXTRACTABLE_PERSONAL_FIELDS) {
      const val = safeText(decryptValue(doc.personalInfo?.[field], `legacy personalInfo.${field}`));
      if (!val) continue;
      candidates.push({
        type: 'profile',
        attributeKey: `profile:${field}`,
        content: `${field}: ${val}`,
        importance: field === 'name' || field === 'nickname' ? 9 : 7,
        confidence: 0.9,
        sensitivity: SENSITIVE_FIELDS.includes(field) ? 'private' : 'normal',
        source: 'legacy-migration',
      });
    }

    for (const list of PREFERENCE_LISTS) {
      const arr = Array.isArray(doc.preferences?.[list]) ? doc.preferences[list] : [];
      for (const raw of arr) {
        const val = safeText(raw);
        if (!val) continue;
        candidates.push({
          type: 'preference',
          attributeKey: `preference:${list}:${normalizeVietnamese(val).slice(0, 48)}`,
          content: `${list}: ${val}`,
          tags: [list],
          importance: 6,
          confidence: 0.85,
          source: 'legacy-migration',
        });
      }
    }

    for (const mem of Array.isArray(doc.memories) ? doc.memories : []) {
      const text = safeText(decryptValue(mem.content, `legacy memory ${mem.id}`));
      if (!text) continue;
      candidates.push({
        type: normalizeMemoryType(mem.category),
        content: text,
        tags: Array.isArray(mem.tags) ? mem.tags : [],
        importance: mem.importance || 5,
        confidence: 0.85,
        source: mem.source || 'legacy-migration',
      });
    }

    for (const goal of Array.isArray(doc.currentContext?.activeGoals) ? doc.currentContext.activeGoals : []) {
      const val = safeText(goal);
      if (!val) continue;
      candidates.push({
        type: 'goal',
        content: val,
        importance: 8,
        confidence: 0.9,
        source: 'legacy-migration',
      });
    }

    if (!candidates.length) return false;
    await this.commitCandidates(userId, candidates, {
      scopeType: DEFAULT_SCOPE_TYPE,
      scopeId: userId,
      skipInvalidate: true,
    });
    return true;
  }

  mergeItemsIntoMemoryView(memory, items = []) {
    const activeItems = items.filter((item) => item.status === 'active');
    const decryptedActive = activeItems.map((item) => this.decryptItem(item));
    const decryptedAll = items.map((item) => this.decryptItem(item));

    const personalInfo = { ...memory.personalInfo };
    for (const item of decryptedActive) {
      if (item.type === 'profile' && item.attributeKey?.startsWith('profile:')) {
        const field = item.attributeKey.slice('profile:'.length);
        if (EXTRACTABLE_PERSONAL_FIELDS.includes(field) && !personalInfo[field]) {
          const prefix = `${field}: `;
          personalInfo[field] = item.content.startsWith(prefix) ? item.content.slice(prefix.length) : item.content;
        }
      }
    }

    const activeGoals = [...(memory.currentContext?.activeGoals || [])];
    for (const item of decryptedActive) {
      if ((item.type === 'goal' || item.type === 'commitment') && !activeGoals.includes(item.content)) {
        activeGoals.push(item.content);
      }
    }

    const memories = decryptedActive.filter((item) => !item.attributeKey?.startsWith('profile:'));
    const seen = new Set(memories.map((m) => normalizeVietnamese(m.content)));
    for (const legacyMem of memory.memories || []) {
      const norm = normalizeVietnamese(legacyMem.content);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        memories.push(legacyMem);
      }
    }

    return {
      ...memory,
      personalInfo,
      memories,
      items: decryptedAll,
      activeItems: decryptedActive,
      currentContext: { ...memory.currentContext, activeGoals },
    };
  }

  async getUserMemory(userId, { scopeType = DEFAULT_SCOPE_TYPE, scopeId = null } = {}) {
    const resolvedScopeId = scopeId || userId;
    const cacheKey = `${userId}:${scopeType}:${resolvedScopeId}`;
    try {
      return await this.cache.wrap(cacheKey, async () => {
        const [doc, personalization, rawItems] = await Promise.all([
          MemoryDB.get(userId),
          ProfileDB.getPersonalization(userId),
          MemoryDB.listItems(userId, {
            scopeType,
            scopeId: resolvedScopeId,
            statuses: ['active', 'candidate'],
          }).catch(() => null),
        ]);

        let items = Array.isArray(rawItems) ? rawItems : null;
        if (items && items.length === 0 && doc) {
          const migrated = await this.migrateLegacyDocIfNeeded(userId, doc).catch(() => false);
          if (migrated) {
            items = await MemoryDB.listItems(userId, {
              scopeType,
              scopeId: resolvedScopeId,
              statuses: ['active', 'candidate'],
            }).catch(() => []);
          }
        }

        let memory = fromDocument(userId, doc);
        if (items) {
          memory = this.mergeItemsIntoMemoryView(memory, items);
        }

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

  invalidateCache(userId) {
    for (const key of this.cache.entries.keys()) {
      if (key === userId || key.startsWith(`${userId}:`)) {
        this.cache.delete(key);
      }
    }
  }

  /** Cập nhật trường personalization và đồng bộ sang `user_profiles` cho dashboard. */
  async updateUserMemory(userId, updates) {
    try {
      const set = {};
      const profileUpdates = { personalInfo: {}, privacy: {} };
      const profileCandidates = [];

      for (const [key, value] of Object.entries(updates)) {
        set[key] = encryptIfSensitive(key, value);
        const [section, field] = key.split('.');
        if (section === 'personalInfo' && PERSONALIZATION_FIELDS.includes(field)) profileUpdates.personalInfo[field] = value;
        if (section === 'privacy' && PRIVACY_FIELDS.includes(field)) profileUpdates.privacy[field] = value;

        if (section === 'personalInfo' && EXTRACTABLE_PERSONAL_FIELDS.includes(field)) {
          const cleaned = safeText(value);
          if (cleaned) {
            profileCandidates.push({
              type: 'profile',
              attributeKey: `profile:${field}`,
              content: `${field}: ${cleaned}`,
              importance: field === 'name' || field === 'nickname' ? 9 : 7,
              confidence: 0.95,
              sensitivity: SENSITIVE_FIELDS.includes(field) ? 'private' : 'normal',
              source: 'manual',
            });
          }
        }
      }

      await MemoryDB.update(userId, (data) => {
        for (const [key, value] of Object.entries(set)) setPath(data, key, value);
        data.lastUpdated = new Date().toISOString();
      });

      if (profileCandidates.length) {
        await this.commitCandidates(userId, profileCandidates, { explicit: true, skipInvalidate: true }).catch(() => { });
      }

      if (Object.keys(profileUpdates.personalInfo).length || Object.keys(profileUpdates.privacy).length) {
        await ProfileDB.mergePersonalization(userId, profileUpdates);
      }
      return true;
    } catch (error) {
      logger.error('memory_service', `Error updating user memory for ${userId}:`, error);
      return false;
    } finally {
      this.invalidateCache(userId);
    }
  }

  async updatePrivacySettings(userId, privacySettings) {
    const updates = {};
    for (const [key, value] of Object.entries(privacySettings)) {
      updates[`privacy.${key}`] = coerceBoolean(value, true);
    }
    return this.updateUserMemory(userId, updates);
  }

  async retrieve({
    userId,
    scopeType = DEFAULT_SCOPE_TYPE,
    scopeId = null,
    query = '',
    queryEmbedding = null,
    tokenBudget = 1600,
    memory = null,
  } = {}) {
    const resolvedMemory = memory || await this.getUserMemory(userId, { scopeType, scopeId });
    const text = this.buildMemoryContext(resolvedMemory, query, { queryEmbedding, tokenBudget });
    return {
      text,
      memory: resolvedMemory,
      tokens: TokenBudget.estimateTokens(text),
    };
  }

  buildMemoryContext(memory, currentMessage = '', { queryEmbedding = null, tokenBudget = 1600 } = {}) {
    if (!memory || memory.privacy?.allowSearchHistoryReference === false) return '';

    const coreLines = [];
    const name = memory.personalInfo?.nickname || memory.personalInfo?.name;
    if (name) coreLines.push(`Name: ${name}`);
    if (memory.personalInfo?.occupation) coreLines.push(`Occupation: ${memory.personalInfo.occupation}`);
    if (memory.personalInfo?.location) coreLines.push(`Location: ${memory.personalInfo.location}`);

    const { likes = [], dislikes = [], hobbies = [] } = memory.preferences || {};
    if (likes.length) coreLines.push(`Likes: ${likes.join(', ')}`);
    if (dislikes.length) coreLines.push(`Dislikes: ${dislikes.join(', ')}`);
    if (hobbies.length) coreLines.push(`Hobbies: ${hobbies.join(', ')}`);

    const instructions = (memory.activeItems || [])
      .filter((item) => item.type === 'instruction' || item.type === 'goal' || item.type === 'commitment')
      .slice(0, 6);
    if (instructions.length) {
      for (const item of instructions) {
        const label = item.type === 'instruction' ? 'Standing instruction' : item.type === 'goal' ? 'Active goal' : 'Commitment';
        coreLines.push(`${label}: (${formatDateIso(item.timestamp)}) ${item.content}`);
      }
    } else if (memory.currentContext?.activeGoals?.length) {
      coreLines.push(`Current goals: ${memory.currentContext.activeGoals.join(', ')}`);
    }

    const coreSection = coreLines.length
      ? `[What you remember about this user]\n${coreLines.join('\n')}`
      : '';

    const instructionIds = new Set(instructions.map((item) => item.id));
    const pool = (memory.memories || []).filter((item) => !item.id || !instructionIds.has(item.id));
    const ranked = this.rankMemories(pool, currentMessage, { queryEmbedding });

    const selected = [];
    const header = '[Long-term memory - may be outdated, prefer what the user just said]';
    let usedTokens = TokenBudget.estimateTokens(coreSection) + TokenBudget.estimateTokens(header) + 12;

    for (const item of ranked) {
      if (selected.some((kept) => textSimilarity(kept.content, item.content) >= 0.8)) continue;
      const line = `- (${formatDateIso(item.timestamp)}) ${item.content}`;
      const lineTokens = TokenBudget.estimateTokens(line);
      if (usedTokens + lineTokens > tokenBudget && selected.length >= 1) break;
      selected.push(item);
      usedTokens += lineTokens;
      if (selected.length >= 12) break;
    }

    const sections = [];
    if (coreSection) sections.push(coreSection);
    if (selected.length) {
      sections.push(
        `${header}\n${selected.map((m) => `- (${formatDateIso(m.timestamp)}) ${m.content}`).join('\n')}`
      );
    }
    return sections.join('\n\n');
  }

  /** Chấm điểm lai: semantic/phrase + BM25 + importance + recency + confidence - stalePenalty. */
  rankMemories(memories = [], currentMessage = '', { queryEmbedding = null } = {}) {
    const now = Date.now();
    const query = String(currentMessage || '').trim();

    return memories
      .map((memory) => {
        const docText = [memory.content, ...(Array.isArray(memory.tags) ? memory.tags : [])].join(' ');
        const { bm25, phrase } = query ? scoreTextMatch(query, docText) : { bm25: 0, phrase: 0 };

        const semantic = (queryEmbedding && Array.isArray(memory.embedding))
          ? cosineSimilarity(queryEmbedding, memory.embedding)
          : phrase;

        const importance = Math.min(10, Math.max(1, Number(memory.importance || 5))) / 10;
        const confidence = Math.min(1, Math.max(0, Number(memory.confidence ?? 0.8)));

        const ts = new Date(memory.timestamp || memory.lastConfirmedAt || memory.updatedAt || now).getTime();
        const daysAgo = Number.isFinite(ts) ? Math.max(0, (now - ts) / 86400000) : 30;
        const recency = Math.exp(-daysAgo / 30);

        const stalePenalty = daysAgo > 120 ? 0.08 : 0;
        const score = 0.45 * semantic
          + 0.20 * bm25
          + 0.15 * importance
          + 0.10 * recency
          + 0.10 * confidence
          - stalePenalty;

        return { ...memory, score };
      })
      .sort((a, b) => b.score - a.score);
  }

  /** Kiểm tra bảo mật, khử trùng, kiểm tra tombstone, xử lý mâu thuẫn (`superseded`) và lưu ứng viên memory. */
  async commitCandidates(userId, candidates = [], {
    scopeType = DEFAULT_SCOPE_TYPE,
    scopeId = null,
    explicit = false,
    messageId = null,
    chatId = null,
    skipInvalidate = false,
  } = {}) {
    if (!Array.isArray(candidates) || !candidates.length) {
      return { created: [], confirmed: [], superseded: 0, skipped: 0 };
    }

    const resolvedScopeId = scopeId || userId;
    const [existingItems, tombstones] = await Promise.all([
      MemoryDB.listItems(userId, {
        scopeType,
        scopeId: resolvedScopeId,
        statuses: ['active', 'candidate'],
      }).catch(() => []),
      MemoryDB.getTombstoneHashes(userId).catch(() => new Set()),
    ]);

    const decryptedExisting = existingItems.map((item) => this.decryptItem(item));
    const created = [];
    const confirmed = [];
    let superseded = 0;
    let skipped = 0;

    for (const raw of candidates) {
      const content = safeText(raw?.content);
      if (!content) {
        skipped++;
        continue;
      }

      const contentHash = computeContentHash(content);
      if (tombstones.has(contentHash) && !explicit) {
        skipped++;
        continue;
      }

      const type = normalizeMemoryType(raw.type || raw.category);
      const sensitivity = normalizeSensitivity(raw.sensitivity, type);
      const importance = Math.min(10, Math.max(1, Math.trunc(Number(raw.importance)) || 5));
      const confidence = Math.min(1, Math.max(0.1, Number(raw.confidence ?? (explicit ? 0.95 : 0.85))));
      const attributeKey = raw.attributeKey ? String(raw.attributeKey).trim().slice(0, 120) : null;
      const tags = Array.isArray(raw.tags) ? raw.tags.slice(0, 6).map((t) => String(t).trim()).filter(Boolean) : [];
      const quote = safeText(raw.quote);

      let validUntil = null;
      if (raw.validUntil) {
        const parsed = new Date(raw.validUntil);
        if (!Number.isNaN(parsed.getTime())) validUntil = parsed;
      } else if (Number.isFinite(Number(raw.validDays)) && Number(raw.validDays) > 0) {
        validUntil = new Date(Date.now() + Number(raw.validDays) * 86400000);
      }

      const duplicate = decryptedExisting.find((item) => (
        item.contentHash === contentHash || textSimilarity(item.content, content) >= 0.85
      ));
      if (duplicate) {
        if (duplicate.status === 'candidate') {
          await MemoryDB.confirmCandidate(userId, duplicate.id, { importance, confidence: Math.max(confidence, 0.85) });
          duplicate.status = 'active';
          confirmed.push(duplicate.id);
        } else {
          skipped++;
        }
        continue;
      }

      const supersedeIds = [];
      if (attributeKey) {
        for (const existing of decryptedExisting) {
          if (existing.attributeKey === attributeKey && existing.contentHash !== contentHash) {
            supersedeIds.push(existing.id);
            existing.status = 'superseded';
          }
        }
      }

      const status = (confidence >= MEMORY_MIN_ACTIVE_CONFIDENCE || explicit) ? 'active' : 'candidate';
      const encryptedContent = CryptoUtils.encrypt(content);
      const encryptedQuote = quote ? CryptoUtils.encrypt(quote) : null;

      const stored = await MemoryDB.createItem({
        userId,
        scopeType,
        scopeId: resolvedScopeId,
        type,
        attributeKey,
        content: encryptedContent,
        contentHash,
        tags,
        embedding: null,
        importance,
        confidence,
        sensitivity,
        status,
        validUntil,
        source: raw.source || (explicit ? 'explicit' : 'auto-extracted'),
        messageId: raw.messageId || messageId,
        chatId: raw.chatId || chatId,
        quote: encryptedQuote,
        supersedeIds,
        clearTombstone: explicit,
      });

      superseded += supersedeIds.length;
      if (stored) {
        const plainItem = { ...stored, content };
        decryptedExisting.push(plainItem);
        created.push(plainItem);
      }
    }

    if (!skipInvalidate && (created.length || confirmed.length)) {
      this.invalidateCache(userId);
    }

    return { created, confirmed, superseded, skipped };
  }

  async addMemory(userId, { content, category = 'fact', type = null, attributeKey = null, importance = 5, confidence = 0.9, source = 'manual', tags = [], messageId = null, chatId = null }) {
    const memory = await this.getUserMemory(userId);
    if (memory.privacy.allowMemoryStorage === false) return false;

    const clean = safeText(content);
    if (!clean) return false;

    const result = await this.commitCandidates(userId, [{
      type: type || normalizeMemoryType(category),
      attributeKey,
      content: clean,
      importance,
      confidence,
      source,
      tags,
      messageId,
      chatId,
    }], { explicit: source === 'manual' || source === 'explicit' });

    if (result.created.length === 0 && result.confirmed.length === 0) return false;

    // Ghi song song sang JSON cũ trong user_memories để tương thích dashboard.
    try {
      const encrypted = CryptoUtils.encrypt(clean);
      const entry = {
        id: result.created[0]?.id || `mem_${Date.now()}`,
        content: encrypted,
        category: MEMORY_TYPES.has(category) ? category : 'fact',
        importance: Math.min(10, Math.max(1, Math.trunc(Number(importance)) || 5)),
        timestamp: new Date().toISOString(),
        source,
        tags: Array.isArray(tags) ? tags.slice(0, 5).map(String) : [],
      };
      await MemoryDB.update(userId, (data) => {
        const memories = Array.isArray(data.memories) ? data.memories : [];
        data.memories = [...memories, entry];
        data.lastUpdated = entry.timestamp;
      });
    } catch {
    }

    return true;
  }

  async listUserMemoryItems(userId, { statuses = ['active'], scopeType = DEFAULT_SCOPE_TYPE, scopeId = null } = {}) {
    const rows = await MemoryDB.listItems(userId, {
      scopeType,
      scopeId: scopeId || userId,
      statuses,
    });
    return rows.map((row) => this.decryptItem(row));
  }

  async correctMemoryItem(userId, itemId, newContent, { importance = null } = {}) {
    const existing = await MemoryDB.getItemById(userId, itemId);
    if (!existing) return null;

    const clean = safeText(newContent);
    if (!clean) return null;

    const stored = await MemoryDB.supersedeWithNewVersion(userId, itemId, {
      scopeType: existing.scopeType,
      scopeId: existing.scopeId,
      type: existing.type,
      attributeKey: existing.attributeKey,
      content: CryptoUtils.encrypt(clean),
      contentHash: computeContentHash(clean),
      tags: existing.tags,
      importance: importance ?? existing.importance,
      confidence: 1.0,
      sensitivity: existing.sensitivity,
      status: 'active',
      source: 'user-correction',
      clearTombstone: true,
    });

    this.invalidateCache(userId);
    return stored ? { ...stored, content: clean } : null;
  }

  async forgetMemoryItem(userId, itemId, { keepTombstone = true } = {}) {
    const deleted = await MemoryDB.deleteItem(userId, itemId, { keepTombstone });
    if (deleted) this.invalidateCache(userId);
    return deleted;
  }

  async proposeCandidates(exchanges = []) {
    const turns = Array.isArray(exchanges) ? exchanges : [exchanges];
    const validTurns = turns.filter((t) => t && !shouldSkipExtraction(t.userMessage, t.aiResponse));
    if (!validTurns.length) return null;

    const isSingle = validTurns.length === 1;
    const promptBody = isSingle
      ? AICore.renderTemplate(prompts.memory.extraction, {
        userMessage: validTurns[0].userMessage,
        aiResponse: validTurns[0].aiResponse || '',
      })
      : AICore.renderTemplate(prompts.memory.batchExtraction, {
        transcript: validTurns.map((t, idx) => (
          `[Turn ${idx + 1}]\nUser: ${t.userMessage}\nAssistant: ${t.aiResponse || ''}`
        )).join('\n\n'),
      });

    const result = await AICore.processChatCompletion([
      { role: 'system', content: 'You extract user facts and reply with JSON only.' },
      { role: 'user', content: promptBody },
    ], {
      max_tokens: MEMORY_EXTRACTION_MAX_TOKENS,
      temperature: MEMORY_EXTRACTION_TEMPERATURE,
      response_format: EXTRACTION_RESPONSE_FORMAT,
      timeoutMs: EXTRACTION_TIMEOUT_MS,
      tool_choice: 'none',
    });

    return parseExtraction(result.content);
  }

  async applyExtractionResult(userId, extracted, {
    scopeType = DEFAULT_SCOPE_TYPE,
    scopeId = null,
    explicit = false,
    messageId = null,
    chatId = null,
  } = {}) {
    if (!extracted) return { committed: 0 };

    const set = {};
    const candidates = [];

    for (const field of EXTRACTABLE_PERSONAL_FIELDS) {
      const value = safeText(extracted.personalInfo?.[field]);
      if (!value) continue;
      set[`personalInfo.${field}`] = encryptIfSensitive(field, value);
      candidates.push({
        type: 'profile',
        attributeKey: `profile:${field}`,
        content: `${field}: ${value}`,
        importance: field === 'name' || field === 'nickname' ? 9 : 7,
        confidence: explicit ? 0.95 : 0.85,
        sensitivity: SENSITIVE_FIELDS.includes(field) ? 'private' : 'normal',
        source: 'auto-extracted',
        messageId,
        chatId,
      });
    }

    const additions = {};
    for (const list of PREFERENCE_LISTS) {
      const items = Array.isArray(extracted.preferences?.[list]) ? extracted.preferences[list] : [];
      const safeItems = items.map(safeText).filter(Boolean).slice(0, 5);
      if (safeItems.length) {
        additions[list] = safeItems;
        for (const item of safeItems) {
          candidates.push({
            type: 'preference',
            attributeKey: `preference:${list}:${normalizeVietnamese(item).slice(0, 48)}`,
            content: `${list}: ${item}`,
            tags: [list],
            importance: 6,
            confidence: 0.8,
            source: 'auto-extracted',
            messageId,
            chatId,
          });
        }
      }
    }

    const legacyMemoryText = safeText(extracted.memory?.content);
    if (legacyMemoryText) {
      candidates.push({
        ...extracted.memory,
        type: normalizeMemoryType(extracted.memory?.category || extracted.memory?.type),
        content: legacyMemoryText,
        source: 'auto-extracted',
        messageId,
        chatId,
      });
    } else if (extracted.memory?.content) {
      logger.warn('memory_service', 'Extracted memory rejected by content validation');
    }

    if (Array.isArray(extracted.items)) {
      for (const item of extracted.items.slice(0, 8)) {
        const text = safeText(item?.content);
        if (!text) continue;
        candidates.push({
          ...item,
          content: text,
          source: 'auto-extracted',
          messageId,
          chatId,
        });
      }
    }

    if (Object.keys(set).length || Object.keys(additions).length) {
      await MemoryDB.update(userId, (data) => {
        for (const [key, value] of Object.entries(set)) setPath(data, key, value);
        for (const [list, items] of Object.entries(additions)) {
          const current = Array.isArray(data.preferences?.[list]) ? data.preferences[list] : [];
          const merged = [...current, ...items.filter((item) => !current.includes(item))];
          setPath(data, `preferences.${list}`, [...new Set(merged)]);
        }
        data.lastUpdated = new Date().toISOString();
      });
    }

    const commitRes = await this.commitCandidates(userId, candidates, {
      scopeType,
      scopeId,
      explicit,
      messageId,
      chatId,
      skipInvalidate: true,
    });

    if (legacyMemoryText && commitRes.created.length) {
      await MemoryDB.update(userId, (data) => {
        const memories = Array.isArray(data.memories) ? data.memories : [];
        const norm = legacyMemoryText.trim().toLowerCase();
        if (!memories.some((m) => normalizeVietnamese(decryptValue(m.content, 'legacy')) === normalizeVietnamese(norm))) {
          data.memories = [...memories, {
            id: commitRes.created[0]?.id || `mem_${Date.now()}`,
            content: CryptoUtils.encrypt(legacyMemoryText),
            category: extracted.memory?.category || 'fact',
            importance: Math.min(10, Math.max(1, Math.trunc(Number(extracted.memory?.importance)) || 5)),
            timestamp: new Date().toISOString(),
            source: 'auto-extracted',
            tags: Array.isArray(extracted.memory?.tags) ? extracted.memory.tags.slice(0, 5).map(String) : [],
          }];
          data.lastUpdated = new Date().toISOString();
        }
      }).catch(() => { });
    }

    this.invalidateCache(userId);
    return commitRes;
  }

  async extractMemoryFromConversation(userId, userMessage, aiResponse, options = {}) {
    try {
      if (shouldSkipExtraction(userMessage, aiResponse)) return null;

      const memory = await this.getUserMemory(userId);
      if (memory.privacy.allowMemoryStorage === false || memory.privacy.allowPersonalInfoExtraction === false) {
        return null;
      }

      const explicit = Boolean(options.explicit) || isExplicitRememberRequest(userMessage);
      const extracted = await this.proposeCandidates([{ userMessage, aiResponse }]);
      if (!extracted) return null;

      await this.applyExtractionResult(userId, extracted, {
        scopeType: options.scopeType || DEFAULT_SCOPE_TYPE,
        scopeId: options.scopeId || userId,
        explicit,
        messageId: options.messageId || null,
        chatId: options.chatId || null,
      });

      return extracted;
    } catch (error) {
      logger.warn('memory_service', `Memory extraction skipped for ${userId}: ${error.message}`);
      return null;
    }
  }

  async extractMemoryFromBatch(userId, exchanges = [], options = {}) {
    try {
      if (!Array.isArray(exchanges) || !exchanges.length) return null;

      const memory = await this.getUserMemory(userId);
      if (memory.privacy.allowMemoryStorage === false || memory.privacy.allowPersonalInfoExtraction === false) {
        return null;
      }

      const explicit = Boolean(options.explicit)
        || exchanges.some((ex) => isExplicitRememberRequest(ex.userMessage));
      const extracted = await this.proposeCandidates(exchanges);
      if (!extracted) return null;

      const lastMsgId = exchanges.map((e) => e.messageId).filter(Boolean).pop() || options.messageId || null;
      await this.applyExtractionResult(userId, extracted, {
        scopeType: options.scopeType || DEFAULT_SCOPE_TYPE,
        scopeId: options.scopeId || userId,
        explicit,
        messageId: lastMsgId,
        chatId: options.chatId || null,
      });

      return extracted;
    } catch (error) {
      logger.warn('memory_service', `Batch memory extraction skipped for ${userId}: ${error.message}`);
      return null;
    }
  }

  async recordInteraction(userId) {
    const now = new Date();
    try {
      await MemoryDB.recordInteraction(userId, now.getTime());
      for (const cached of this.cache.entries.values()) {
        if (cached?.value?.userId === userId) {
          cached.value.interactionStats.totalMessages += 1;
          cached.value.interactionStats.lastInteraction = now;
        }
      }
    } catch (error) {
      logger.error('memory_service', `Error updating interaction stats for ${userId}:`, error);
    }
  }

  async clearUserMemories(userId) {
    try {
      await MemoryDB.deleteAllUserItems(userId);
      await ProfileDB.mergePersonalization(userId, {
        personalInfo: { occupation: null, customInstructions: null },
        privacy: { allowSearchHistoryReference: true, allowMemoryStorage: true },
      });
      return true;
    } catch (error) {
      logger.error('memory_service', `Error clearing memories for ${userId}:`, error);
      return false;
    } finally {
      this.invalidateCache(userId);
    }
  }
}

module.exports = new MemoryService();
module.exports.parseExtraction = parseExtraction;
module.exports.EXTRACTION_RESPONSE_FORMAT = EXTRACTION_RESPONSE_FORMAT;
module.exports.fromDocument = fromDocument;
module.exports.shouldSkipExtraction = shouldSkipExtraction;
module.exports.isExplicitRememberRequest = isExplicitRememberRequest;
module.exports.containsSecret = containsSecret;
