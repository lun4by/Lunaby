const { Readable } = require('node:stream');
const defaultConfig = require('../../../config/tts');
const { TTSError, TTS_ERROR_CODES } = require('./ttsErrors');
const { decodeFrames, wavToStereo } = require('./audioDecoder');

function mapHttpStatusToErrorCode(status) {
  if (status === 429) return TTS_ERROR_CODES.RATE_LIMIT;
  if (status === 401 || status === 403) return TTS_ERROR_CODES.API_ACCESS;
  return TTS_ERROR_CODES.API_ERROR;
}

class VieNeuService {
  constructor({ config = defaultConfig, fetchImpl = globalThis.fetch } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
  }

  hasValidStreamHeaders(response) {
    return Boolean(
      response.body
      && response.headers.get('X-Output-Format') === this.config.outputFormat
      && response.headers.get('X-Sample-Rate') === String(this.config.sampleRate)
      && response.headers.get('X-Stream-Format') === this.config.streamFormat
    );
  }

  async createStream(text, signal) {
    const apiKey = process.env.VIENEU_API_KEY;
    if (!apiKey) {
      throw new TTSError(TTS_ERROR_CODES.NOT_CONFIGURED);
    }

    const requestSignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(this.config.requestTimeoutMs),
    ]);

    const response = await this.fetch(`${this.config.apiBaseUrl}/tts/stream`, {
      method: 'POST',
      signal: requestSignal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text,
        voiceId: this.config.voiceId,
        engine: this.config.engine,
        aiRefine: false,
        outputFormat: this.config.outputFormat,
        sampleRate: this.config.sampleRate,
      }),
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new TTSError(mapHttpStatusToErrorCode(response.status));
    }

    if (!this.hasValidStreamHeaders(response)) {
      await response.body?.cancel();
      throw new TTSError(TTS_ERROR_CODES.INVALID_AUDIO);
    }

    // Raw for @discordjs/voice means 48 kHz, signed 16-bit little-endian stereo.
    return Readable.from(
      decodeFrames(response.body, this.config.bufferMs, this.config.maxFrameBytes),
      { objectMode: false }
    );
  }
}

module.exports = {
  VieNeuService,
  TTSError,
  decodeFrames,
  wavToStereo,
};
