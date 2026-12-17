const logger = require("../../utils/core/logger.js");
const prompts = require("../../config/prompts.js");
const { Lunaby } = require("lunaby-sdk");
const TokenBudget = require("./TokenBudget");
const { AI_TIMEOUT_MS, DEFAULT_MAX_TOKENS } = require("../../config/constants.js");

const MODEL_MAP = { default: "lunaby", image: "lunaby-vision" };
const EMPTY_USAGE = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
const DEFAULT_LANGUAGE = "Vietnamese";

function buildSystemPrompt(language = DEFAULT_LANGUAGE) {
  return prompts.system.main.replace(/\$\{language\}/g, language || DEFAULT_LANGUAGE);
}

/** Thay thế placeholder `${name}` giữ nguyên giá trị gốc (tránh pattern `$&`). */
function renderTemplate(template, variables = {}) {
  if (typeof template !== "string") return "";
  return template.replace(/\$\{(\w+)\}/g, (match, key) => (
    variables[key] === undefined ? match : String(variables[key])
  ));
}

function resolveModel(config) {
  return MODEL_MAP[config.modelType] || config.model || MODEL_MAP.default;
}

/** Loại bỏ các option nội bộ của bot trước khi gửi request lên API. */
function buildRequestConfig(config) {
  const {
    modelType: _modelType,
    stream: _stream,
    clientType: _clientType,
    timeoutMs: _timeoutMs,
    max_tokens: maxTokens,
    ...providerConfig
  } = config;

  return {
    ...providerConfig,
    model: resolveModel(config),
    max_tokens: maxTokens || DEFAULT_MAX_TOKENS,
  };
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : part?.text || part?.content || "")).join("");
}

function extractPayload(response) {
  if (response?.data && typeof response.data === "object") return response.data;
  return response && typeof response === "object" ? response : {};
}

function extractUsage(response) {
  return extractPayload(response)?.usage || response?.usage || EMPTY_USAGE;
}

function isContextLengthError(error) {
  if (!error) return false;
  const code = error.code || error.data?.code || error.data?.error?.code || "";
  if (String(code).toUpperCase() === "CONTEXT_LENGTH_EXCEEDED") return true;
  const text = `${error.message || ""} ${error.apiMessage || ""} ${error.apiError || ""}`;
  return /context[_\s-]*(?:length|window|limit)|exceed(?:s|ed)?\s+(?:the\s+)?(?:model\s+)?context|too many tokens/i.test(text);
}

/** Chuẩn hóa status, API message và request_id từ lỗi SDK hoặc HTTP vào một Error. */
function normalizeApiError(error) {
  const normalized = error instanceof Error
    ? error
    : new Error(typeof error === "string" ? error : "API request failed");

  const payload = error?.response?.data || error?.data || error?.body || error?.details?.response || null;
  const status = Number(
    error?.status || error?.statusCode || error?.response?.status || payload?.status || payload?.statusCode || 0
  ) || null;
  const apiMessage = typeof payload?.message === "string" ? payload.message.trim() : "";
  const apiError = typeof payload?.error === "string" ? payload.error.trim() : "";
  const requestId = payload?.request_id || payload?.requestId || null;

  if (status) {
    normalized.status ??= status;
    normalized.statusCode ??= status;
  }
  if (apiMessage) normalized.apiMessage ??= apiMessage;
  if (apiError) normalized.apiError ??= apiError;
  if (requestId) {
    normalized.requestId ??= requestId;
    normalized.request_id ??= requestId;
  }
  if (payload) {
    normalized.data ??= payload;
    normalized.response ??= {};
    normalized.response.data ??= payload;
    if (status) normalized.response.status ??= status;
  }
  if ((!normalized.message || normalized.message === "Request failed") && (apiMessage || apiError)) {
    normalized.message = apiMessage || apiError;
  }

  return normalized;
}

class AICore {
  constructor() {
    const apiKey = process.env.LUNABY_API_KEY;
    if (apiKey) {
      this.api = new Lunaby({ apiKey });
    } else {
      logger.error("lunaby_api", "LUNABY_API_KEY is not configured");
    }
  }

  ensureApi() {
    if (!this.api) throw new Error("LunabyAPI chưa được khởi tạo");
    return this.api;
  }

  async processChatCompletion(messages, config = {}) {
    const api = this.ensureApi();
    try {
      const estimated = TokenBudget.estimateMessagesTokens(messages);
      const response = await api.chat.create(messages, {
        ...buildRequestConfig(config),
        timeout: config.timeoutMs || AI_TIMEOUT_MS,
      });
      const payload = extractPayload(response);
      const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
      const content = extractText(choice?.message?.content ?? choice?.content ?? payload?.message?.content ?? payload?.content ?? "");
      const usage = extractUsage(response);
      if (usage?.prompt_tokens > 0) TokenBudget.calibrate(estimated, usage.prompt_tokens);

      if (!content.trim()) throw new Error("No content received");
      return { content, usage };
    } catch (error) {
      throw normalizeApiError(error);
    }
  }

  async processChatStream(messages, config = {}, onContent = async () => { }) {
    const api = this.ensureApi();
    try {
      const estimated = TokenBudget.estimateMessagesTokens(messages);
      const stream = await api.chat.createStream(messages, buildRequestConfig(config));
      const content = await stream.process({ onContent });
      const usage = extractUsage(stream);
      if (usage?.prompt_tokens > 0) TokenBudget.calibrate(estimated, usage.prompt_tokens);

      if (!content?.trim()) throw new Error("No content received");
      return { content, usage };
    } catch (error) {
      throw normalizeApiError(error);
    }
  }

  async getOneTimeCompletion(prompt, { language, ...config } = {}) {
    try {
      const result = await this.processChatCompletion([
        { role: "system", content: buildSystemPrompt(language) },
        { role: "user", content: prompt },
      ], { max_tokens: 256, tool_choice: "none", ...config });
      return result.content;
    } catch (error) {
      logger.error("lunaby_api", "One-time completion failed:", error.message);
      return null;
    }
  }

  async generateImage(prompt, options = {}) {
    const api = this.ensureApi();
    try {
      const result = await api.images.generateBuffer(prompt, {
        aspect_ratio: options.aspect_ratio || "1:1",
        output_format: options.output_format || "png",
      });

      if (!result?.buffer) throw new Error("Không nhận được hình ảnh từ LunabyAPI");
      return {
        buffer: result.buffer,
        revisedPrompt: result.revisedPrompt || result.revised_prompt || prompt,
        usage: result.usage || EMPTY_USAGE,
      };
    } catch (error) {
      throw normalizeApiError(error);
    }
  }
}

module.exports = new AICore();
module.exports.buildSystemPrompt = buildSystemPrompt;
module.exports.renderTemplate = renderTemplate;
module.exports.normalizeApiError = normalizeApiError;
module.exports.isContextLengthError = isContextLengthError;
module.exports.MODEL_MAP = MODEL_MAP;
