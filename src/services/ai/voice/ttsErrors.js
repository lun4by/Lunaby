const TTS_ERROR_CODES = Object.freeze({
  BUSY: 'busy',
  NOT_CONFIGURED: 'not_configured',
  RATE_LIMIT: 'rate_limit',
  API_ACCESS: 'api_access',
  API_ERROR: 'api_error',
  INVALID_AUDIO: 'invalid_audio',
  TRUNCATED: 'truncated',
  EMPTY_AUDIO: 'empty_audio',
  INTERRUPTED: 'interrupted',
  PLAYBACK_ERROR: 'playback_error',
});

const KNOWN_TTS_ERROR_CODES = new Set(Object.values(TTS_ERROR_CODES));

class TTSError extends Error {
  constructor(code) {
    super(code);
    this.name = 'TTSError';
    this.code = code;
  }
}

function isKnownTTSErrorCode(code) {
  return KNOWN_TTS_ERROR_CODES.has(code);
}

function resolveTTSErrorKey(error) {
  return isKnownTTSErrorCode(error?.code) ? error.code : 'error';
}

module.exports = {
  TTS_ERROR_CODES,
  KNOWN_TTS_ERROR_CODES,
  TTSError,
  isKnownTTSErrorCode,
  resolveTTSErrorKey,
};
