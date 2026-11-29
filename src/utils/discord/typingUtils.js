const { TYPING_INDICATOR_INTERVAL_MS } = require('../../config/constants');

function createTypingController(channel, intervalMs = TYPING_INDICATOR_INTERVAL_MS) {
  let intervalId = null;
  let stopped = false;
  let paused = false;

  const triggerTyping = () => {
    if (stopped || paused || typeof channel?.sendTyping !== 'function') {
      return;
    }

    Promise.resolve(channel.sendTyping()).catch(() => {});
  };

  const scheduleInterval = () => {
    if (intervalId) {
      clearInterval(intervalId);
    }
    intervalId = setInterval(triggerTyping, intervalMs);
    if (typeof intervalId.unref === 'function') {
      intervalId.unref();
    }
  };

  return {
    start() {
      if (stopped || intervalId) {
        return this;
      }

      paused = false;
      triggerTyping();
      scheduleInterval();
      return this;
    },

    refresh() {
      if (stopped) {
        return this;
      }

      paused = false;
      triggerTyping();
      scheduleInterval();
      return this;
    },

    pause() {
      paused = true;
    },

    resume() {
      if (stopped) {
        return;
      }
      paused = false;
    },

    stop() {
      if (stopped) {
        return;
      }

      stopped = true;
      paused = true;
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
    },

    isStopped() {
      return stopped;
    }
  };
}

module.exports = { createTypingController };
