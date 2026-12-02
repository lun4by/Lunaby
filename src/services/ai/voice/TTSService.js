const voice = require('@discordjs/voice');
const config = require('../../../config/tts');
const { VieNeuService } = require('./VieNeuService');
const { TTSError, TTS_ERROR_CODES } = require('./ttsErrors');

class TTSService {
  constructor({ voiceApi = voice, provider = new VieNeuService(), settings = config } = {}) {
    this.voice = voiceApi;
    this.provider = provider;
    this.config = settings;
    this.sessions = new Map();
  }

  destroy(session) {
    if (!session || this.sessions.get(session.guildId) !== session) return;

    this.sessions.delete(session.guildId);
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
    session.busy = false;
    session.controller?.abort();
    session.stream?.destroy();
    session.player?.stop(true);

    if (session.connection?.state.status !== this.voice.VoiceConnectionStatus.Destroyed) {
      session.connection?.destroy();
    }
  }

  handleVoiceStateUpdate(oldState, newState) {
    if (newState.id !== newState.client.user?.id) return;
    const session = this.sessions.get(newState.guild.id);
    if (session && newState.channelId !== session.channelId) {
      this.destroy(session);
    }
  }

  leave(guildId) {
    const session = this.sessions.get(guildId);
    const connection = this.voice.getVoiceConnection(guildId);

    if (session) {
      this.destroy(session);
    }
    if (connection && connection.state.status !== this.voice.VoiceConnectionStatus.Destroyed) {
      connection.destroy();
    }

    return Boolean(session || connection);
  }

  acquireSession(guildId, channelId) {
    let session = this.sessions.get(guildId);
    if (session?.busy) {
      throw new TTSError(TTS_ERROR_CODES.BUSY);
    }

    const existingConnection = this.voice.getVoiceConnection(guildId);
    if (existingConnection && existingConnection !== session?.connection) {
      throw new TTSError(TTS_ERROR_CODES.BUSY);
    }

    if (session && session.channelId !== channelId) {
      this.destroy(session);
      session = null;
    }

    if (!session) {
      session = { guildId, channelId };
      this.sessions.set(guildId, session);
    }

    // Reserve synchronously before any network request or voice connection awaits.
    session.busy = true;
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
    return session;
  }

  async ensureConnection(session, guild, channelId, signal) {
    if (!session.connection) {
      const connection = this.voice.joinVoiceChannel({
        channelId,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,
        selfMute: false,
      });

      const { Disconnected, Destroyed } = this.voice.VoiceConnectionStatus;
      connection.on('error', () => this.destroy(session));
      connection.on('stateChange', (_, state) => {
        if (state.status === Disconnected || state.status === Destroyed) {
          this.destroy(session);
        }
      });

      session.connection = connection;
    }

    const readySignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(this.config.connectionTimeoutMs),
    ]);
    await this.voice.entersState(session.connection, this.voice.VoiceConnectionStatus.Ready, readySignal);
    signal.throwIfAborted();
  }

  async synthesizeStream(session, text, signal) {
    const stream = await this.provider.createStream(text, signal);
    session.stream = stream;
    if (signal.aborted) {
      stream.destroy();
    }
    signal.throwIfAborted();
    return stream;
  }

  playStream(session, stream, signal, onStart) {
    const player = this.voice.createAudioPlayer({
      behaviors: { noSubscriber: this.voice.NoSubscriberBehavior.Stop },
    });
    session.player = player;

    const { Playing, Idle } = this.voice.AudioPlayerStatus;

    return new Promise((resolve, reject) => {
      let settled = false;
      let audioEnded = false;
      let startNotice = Promise.resolve();

      const finish = (error) => {
        if (settled) return;
        settled = true;

        signal.removeEventListener('abort', onAbort);
        player.removeListener('error', onPlayerError);
        player.removeListener(Idle, onIdle);
        player.removeListener(Playing, onPlaying);
        stream.removeListener('error', onStreamError);
        stream.removeListener('end', onStreamEnd);

        // Retain noop error listeners while teardown propagates through the pipeline.
        player.on('error', () => {});
        stream.on('error', () => {});

        startNotice.finally(() => {
          if (error) reject(error);
          else resolve();
        });
      };

      const onAbort = () => finish(new TTSError(TTS_ERROR_CODES.INTERRUPTED));
      const onPlayerError = () => finish(new TTSError(TTS_ERROR_CODES.PLAYBACK_ERROR));
      const onStreamError = (error) => finish(error);
      const onStreamEnd = () => { audioEnded = true; };
      const onIdle = () => finish(audioEnded ? null : new TTSError(TTS_ERROR_CODES.INTERRUPTED));
      const onPlaying = () => {
        startNotice = Promise.resolve().then(onStart).catch(() => {});
      };

      signal.addEventListener('abort', onAbort, { once: true });
      stream.once('error', onStreamError);
      stream.once('end', onStreamEnd);
      player.on('error', onPlayerError);
      player.once(Playing, onPlaying);
      player.once(Idle, onIdle);

      try {
        const resource = this.voice.createAudioResource(stream, {
          inputType: this.voice.StreamType.Raw,
        });
        if (!session.connection.subscribe(player)) {
          throw new TTSError(TTS_ERROR_CODES.PLAYBACK_ERROR);
        }
        player.play(resource);
      } catch (error) {
        finish(error);
      }
    });
  }

  markIdle(session) {
    session.busy = false;
    session.stream = null;
    session.player = null;
    session.controller = null;
    session.idleTimer = setTimeout(() => this.destroy(session), this.config.idleTimeoutMs);
    session.idleTimer.unref?.();
  }

  async speak(guild, channelId, text, onStart) {
    const session = this.acquireSession(guild.id, channelId);
    const controller = new AbortController();
    session.controller = controller;

    const deadline = setTimeout(() => controller.abort(), this.config.playbackTimeoutMs);
    try {
      await this.ensureConnection(session, guild, channelId, controller.signal);
      const stream = await this.synthesizeStream(session, text, controller.signal);
      await this.playStream(session, stream, controller.signal, onStart);
      this.markIdle(session);
    } catch (error) {
      const interrupted = controller.signal.aborted;
      this.destroy(session);
      if (interrupted && !(error instanceof TTSError)) {
        throw new TTSError(TTS_ERROR_CODES.INTERRUPTED);
      }
      throw error;
    } finally {
      clearTimeout(deadline);
    }
  }
}

module.exports = new TTSService();
module.exports.TTSService = TTSService;
