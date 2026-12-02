const { TTSError, TTS_ERROR_CODES } = require('./ttsErrors');

const PCM_CODEC = 1;
const PCM_SAMPLE_RATE = 48000;
const PCM_BITS_PER_SAMPLE = 16;
const PCM_BYTES_PER_SAMPLE = PCM_BITS_PER_SAMPLE / 8;
const STEREO_CHANNELS = 2;
const STEREO_BYTES_PER_SECOND = PCM_SAMPLE_RATE * STEREO_CHANNELS * PCM_BYTES_PER_SAMPLE;
const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const RIFF_HEADER_SIZE = 12;
const CHUNK_HEADER_SIZE = 8;
const MIN_FMT_CHUNK_SIZE = 16;
const FRAME_LENGTH_SIZE = 4;

/** Parse RIFF/WAVE chunks without assuming a fixed 44-byte WAV header. */
function parseWavChunks(frame) {
  if (
    frame.length < RIFF_HEADER_SIZE
    || frame.toString('ascii', 0, 4) !== 'RIFF'
    || frame.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new TTSError(TTS_ERROR_CODES.INVALID_AUDIO);
  }

  let format = null;
  const samples = [];

  for (let offset = RIFF_HEADER_SIZE; offset + CHUNK_HEADER_SIZE <= frame.length;) {
    const chunkId = frame.toString('ascii', offset, offset + 4);
    const chunkSize = frame.readUInt32LE(offset + 4);
    const dataStart = offset + CHUNK_HEADER_SIZE;

    if (dataStart + chunkSize > frame.length) {
      throw new TTSError(TTS_ERROR_CODES.INVALID_AUDIO);
    }

    if (chunkId === 'fmt ') {
      if (chunkSize < MIN_FMT_CHUNK_SIZE) {
        throw new TTSError(TTS_ERROR_CODES.INVALID_AUDIO);
      }
      format = {
        codec: frame.readUInt16LE(dataStart),
        channels: frame.readUInt16LE(dataStart + 2),
        rate: frame.readUInt32LE(dataStart + 4),
        bits: frame.readUInt16LE(dataStart + 14),
      };
    } else if (chunkId === 'data' && chunkSize > 0) {
      samples.push(frame.subarray(dataStart, dataStart + chunkSize));
    }

    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  return { format, samples };
}

/** Duplicate 16-bit LE mono PCM samples into stereo (L + R). */
function monoToStereo(pcm) {
  const stereo = Buffer.alloc(pcm.length * STEREO_CHANNELS);
  for (let offset = 0; offset < pcm.length; offset += PCM_BYTES_PER_SAMPLE) {
    const sample = pcm.readInt16LE(offset);
    const stereoOffset = offset * STEREO_CHANNELS;
    stereo.writeInt16LE(sample, stereoOffset);
    stereo.writeInt16LE(sample, stereoOffset + PCM_BYTES_PER_SAMPLE);
  }
  return stereo;
}

/** Decode a 48 kHz 16-bit PCM WAV frame into stereo raw PCM for @discordjs/voice. */
function wavToStereo(frame) {
  const { format, samples } = parseWavChunks(frame);

  const isSupportedFormat = format
    && format.codec === PCM_CODEC
    && format.rate === PCM_SAMPLE_RATE
    && format.bits === PCM_BITS_PER_SAMPLE
    && (format.channels === 1 || format.channels === STEREO_CHANNELS);

  if (!isSupportedFormat) {
    throw new TTSError(TTS_ERROR_CODES.INVALID_AUDIO);
  }

  const pcm = Buffer.concat(samples);
  if (pcm.length % (PCM_BYTES_PER_SAMPLE * format.channels) !== 0) {
    throw new TTSError(TTS_ERROR_CODES.INVALID_AUDIO);
  }

  return format.channels === STEREO_CHANNELS ? pcm : monoToStereo(pcm);
}

/**
 * Decode length-prefixed (uint32be) WAV frames into stereo 48 kHz s16le PCM chunks,
 * buffering initial audio up to `bufferMs` before yielding.
 */
async function* decodeFrames(body, bufferMs = 500, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {
  const thresholdBytes = Math.ceil((STEREO_BYTES_PER_SECOND * bufferMs) / 1000);
  let pending = Buffer.alloc(0);
  let complete = false;
  let anyAudio = false;
  let started = false;
  let buffered = [];
  let bufferedBytes = 0;

  for await (const chunk of body) {
    pending = Buffer.concat([pending, Buffer.from(chunk)]);

    while (pending.length >= FRAME_LENGTH_SIZE) {
      if (complete) {
        throw new TTSError(TTS_ERROR_CODES.INVALID_AUDIO);
      }

      const frameLength = pending.readUInt32BE(0);
      if (frameLength > maxFrameBytes) {
        throw new TTSError(TTS_ERROR_CODES.INVALID_AUDIO);
      }
      if (pending.length < frameLength + FRAME_LENGTH_SIZE) {
        break;
      }

      const frame = pending.subarray(FRAME_LENGTH_SIZE, frameLength + FRAME_LENGTH_SIZE);
      pending = pending.subarray(frameLength + FRAME_LENGTH_SIZE);

      if (frameLength === 0) {
        complete = true;
        continue;
      }

      const pcm = wavToStereo(frame);
      if (!pcm.length) continue; // WAV heartbeat with no samples.

      anyAudio = true;
      if (started) {
        yield pcm;
        continue;
      }

      buffered.push(pcm);
      bufferedBytes += pcm.length;
      if (bufferedBytes >= thresholdBytes) {
        started = true;
        yield Buffer.concat(buffered);
        buffered = [];
      }
    }
  }

  if (!complete || pending.length > 0) {
    throw new TTSError(TTS_ERROR_CODES.TRUNCATED);
  }
  if (!anyAudio) {
    throw new TTSError(TTS_ERROR_CODES.EMPTY_AUDIO);
  }
  if (!started) {
    yield Buffer.concat(buffered);
  }
}

module.exports = {
  wavToStereo,
  decodeFrames,
};
