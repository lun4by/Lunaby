module.exports = {
  ordinalize: function (number) {
    const j = number % 10;
    const k = number % 100;

    if (j === 1 && k !== 11) {
      return number + "st";
    }
    if (j === 2 && k !== 12) {
      return number + "nd";
    }
    if (j === 3 && k !== 13) {
      return number + "rd";
    }

    return number + "th";
  },


  formatUptime: function (uptime, includePrefix = false) {
    const days = Math.floor(uptime / 86400);
    const hours = Math.floor((uptime % 86400) / 3600);
    const minutes = Math.floor((uptime % 3600) / 60);
    const seconds = Math.floor(uptime % 60);

    let uptimeString = '';

    if (days > 0) {
      uptimeString += `${days}d `;
    }

    if (hours > 0 || days > 0) {
      uptimeString += `${hours}h `;
    }

    if (minutes > 0 || hours > 0 || days > 0) {
      uptimeString += `${minutes}m `;
    }

    uptimeString += `${seconds}s`;

    return includePrefix ? `Uptime: ${uptimeString}` : uptimeString;
  },

  formatNumber: function (value) {
    return new Intl.NumberFormat('en-US').format(Number(value) || 0);
  },

  splitMessageIntoChunks: function (text, maxLength = 2000) {
    if (!text || typeof text !== 'string') return [];
    if (text.length <= maxLength) return [text];

    const chunks = [];

    const splitPlainSegment = (segment) => {
      let startPos = 0;
      while (startPos < segment.length) {
        if (startPos + maxLength >= segment.length) {
          chunks.push(segment.substring(startPos));
          break;
        }

        let endPos = startPos + maxLength - 1;
        while (endPos > startPos && segment[endPos] !== ' ' && segment[endPos] !== '\n') {
          endPos--;
        }

        if (endPos === startPos) {
          endPos = startPos + maxLength;
        } else {
          endPos++;
        }

        chunks.push(segment.substring(startPos, endPos));
        startPos = endPos;
      }
    };

    if (text.includes('```')) {
      const parts = text.split(/(```(?:\w+)?\n[\s\S]*?```)/g).filter(Boolean);
      let currentChunk = '';

      for (const part of parts) {
        if (currentChunk.length + part.length > maxLength) {
          if (currentChunk) {
            chunks.push(currentChunk);
            currentChunk = '';
          }
          if (part.length > maxLength) {
            splitPlainSegment(part);
          } else {
            currentChunk = part;
          }
        } else {
          currentChunk += part;
        }
      }

      if (currentChunk) {
        chunks.push(currentChunk);
      }
    } else {
      splitPlainSegment(text);
    }

    return chunks;
  }
};