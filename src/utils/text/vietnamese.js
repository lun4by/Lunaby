const crypto = require('node:crypto');

const STOP_WORDS = new Set([
  'la', 'va', 'hoac', 'nhung', 'neu', 'vi', 'boi', 'voi', 'tu', 'den', 'trong', 'ngoai',
  'cua', 'cho', 'nay', 'kia', 'do', 'day', 'mot', 'nhung', 'cac', 'duoc', 'bi', 'thi',
  'ma', 'nen', 'de', 'da', 'dang', 'se', 'khong', 'chua', 'co', 'rat', 'qua', 'lam',
  'minh', 'toi', 'ban', 'em', 'anh', 'chi', 'lunaby', 'bot',
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'because', 'with', 'from', 'to', 'in', 'out',
  'is', 'are', 'was', 'were', 'be', 'been', 'have', 'has', 'had', 'do', 'does', 'did',
  'i', 'me', 'my', 'you', 'your', 'it', 'its', 'this', 'that', 'for', 'of', 'on', 'at',
]);

/** Bỏ dấu tiếng Việt và chuẩn hóa khoảng trắng/dấu câu để đối chiếu. */
function normalizeVietnamese(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s._/-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Tách từ có nghĩa + bigram liền kề (hỗ trợ khớp cụm từ/tên tiếng Việt nhiều âm tiết). */
function tokenizeVietnamese(text, { includeBigrams = true, minLength = 2 } = {}) {
  const normalized = normalizeVietnamese(text);
  if (!normalized) return [];

  const rawWords = normalized
    .split(/\s+/)
    .filter((word) => word.length >= minLength && !STOP_WORDS.has(word));

  if (!includeBigrams || rawWords.length < 2) return rawWords;

  const bigrams = [];
  for (let i = 0; i < rawWords.length - 1; i++) {
    bigrams.push(`${rawWords[i]} ${rawWords[i + 1]}`);
  }
  return [...rawWords, ...bigrams];
}

/** Tạo SHA-256 hash ổn định trên nội dung đã chuẩn hóa để chống trùng lặp và tạo tombstone. */
function computeContentHash(text) {
  const normalized = normalizeVietnamese(String(text || ''));
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

/** Tính cosine similarity giữa hai vector số (dùng cho embedding). */
function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    const a = Number(vecA[i]) || 0;
    const b = Number(vecB[i]) || 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? Math.max(0, Math.min(1, dot / denom)) : 0;
}

/** Tập character trigram để fuzzy matching khi sai chính tả hoặc biến thể từ. */
function charTrigrams(normalizedText) {
  const padded = `  ${normalizedText}  `;
  const grams = new Set();
  for (let i = 0; i <= padded.length - 3; i++) {
    grams.add(padded.slice(i, i + 3));
  }
  return grams;
}

/** Độ tương đồng trong khoảng [0, 1], kết hợp token overlap và character trigram. */
function textSimilarity(textA, textB) {
  const normA = normalizeVietnamese(textA);
  const normB = normalizeVietnamese(textB);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const wordsA = new Set(normA.split(/\s+/));
  const wordsB = new Set(normB.split(/\s+/));
  let wordOverlap = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) wordOverlap++;
  }
  const wordUnion = wordsA.size + wordsB.size - wordOverlap;
  const wordScore = wordUnion > 0 ? wordOverlap / wordUnion : 0;

  const gramsA = charTrigrams(normA);
  const gramsB = charTrigrams(normB);
  let gramOverlap = 0;
  for (const g of gramsA) {
    if (gramsB.has(g)) gramOverlap++;
  }
  const gramUnion = gramsA.size + gramsB.size - gramOverlap;
  const gramScore = gramUnion > 0 ? gramOverlap / gramUnion : 0;

  return 0.65 * wordScore + 0.35 * gramScore;
}

/**
 * Tính điểm theo kiểu BM25 chuẩn hóa về [0, 1] cho văn bản tiếng Việt + tiếng Anh.
 * Hỗ trợ cụm từ/tên riêng tiếng Việt qua bigram và khớp substring trực tiếp.
 */
function scoreTextMatch(query, documentText, { avgDocLen = 28 } = {}) {
  const normQuery = normalizeVietnamese(query);
  const normDoc = normalizeVietnamese(documentText);
  if (!normQuery || !normDoc) return { bm25: 0, phrase: 0 };

  const queryWords = tokenizeVietnamese(query, { includeBigrams: false });
  const queryTerms = tokenizeVietnamese(query, { includeBigrams: true });
  if (!queryTerms.length) return { bm25: 0, phrase: 0 };

  const docWords = normDoc.split(/\s+/).filter(Boolean);
  const docLen = Math.max(1, docWords.length);
  const freq = new Map();
  for (const w of docWords) freq.set(w, (freq.get(w) || 0) + 1);
  for (let i = 0; i < docWords.length - 1; i++) {
    const bg = `${docWords[i]} ${docWords[i + 1]}`;
    freq.set(bg, (freq.get(bg) || 0) + 1);
  }

  const k1 = 1.2;
  const b = 0.75;
  let bm25Raw = 0;
  let maxPossible = 0;

  for (const term of new Set(queryTerms)) {
    const isBigram = term.includes(' ');
    const weight = isBigram ? 1.6 : 1.0;
    maxPossible += weight * ((k1 + 1) / 1);
    const tf = freq.get(term) || 0;
    if (tf > 0) {
      const denom = tf + k1 * (1 - b + b * (docLen / avgDocLen));
      bm25Raw += weight * ((tf * (k1 + 1)) / denom);
    }
  }

  const bm25 = maxPossible > 0 ? Math.min(1, bm25Raw / maxPossible) : 0;

  // Tín hiệu fallback theo cụm từ / danh từ riêng / trigram
  let phrase = 0;
  if (normDoc.includes(normQuery)) {
    phrase = 1;
  } else if (queryWords.length > 0) {
    const matchedWords = queryWords.filter((w) => normDoc.includes(w)).length;
    const coverage = matchedWords / queryWords.length;
    const fuzzy = textSimilarity(normQuery, normDoc);
    phrase = Math.min(1, 0.7 * coverage + 0.3 * fuzzy);
  }

  return { bm25, phrase };
}

module.exports = {
  normalizeVietnamese,
  tokenizeVietnamese,
  computeContentHash,
  cosineSimilarity,
  textSimilarity,
  scoreTextMatch,
};
