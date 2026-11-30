const { MessageFlags } = require('discord.js');

function sanitizePrefixPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return payload;
  }

  const next = { ...payload };
  delete next.ephemeral;

  if (typeof next.flags === 'number') {
    const cleanedFlags = next.flags & ~MessageFlags.Ephemeral;
    if (cleanedFlags === 0) {
      delete next.flags;
    } else {
      next.flags = cleanedFlags;
    }
  } else if (next.flags === MessageFlags.Ephemeral) {
    delete next.flags;
  }

  return next;
}

/**
 * The user a prefix command targets: the first user mention written in the
 * arguments, else the author of the message being replied to.
 * `mentions.users.first()` is not used: its order is not the order in the text,
 * and it includes the replied-to user, so `l.ban @A` sent as a reply to B could hit B.
 */
function resolveTargetUser(message, args) {
  for (const arg of args) {
    const id = arg.match(/^<@!?(\d{17,20})>$/)?.[1];
    if (id) return message.mentions?.users?.get?.(id) || message.client?.users?.cache?.get?.(id) || null;
  }
  return message.mentions?.repliedUser || null;
}

function resolveMentionedChannel(message, args) {
  for (const arg of args) {
    const id = arg.match(/^<#(\d{17,20})>$/)?.[1];
    if (id) return message.mentions?.channels?.get?.(id) || message.guild?.channels?.cache?.get?.(id) || null;
  }
  return null;
}

class PseudoInteraction {
  constructor(message, commandName, args, command) {
    this.message = message;
    this.commandName = commandName;
    this.args = args;
    this.command = command;

    this.user = message.author;
    this.author = message.author;
    this.member = message.member;
    this.guild = message.guild;
    this.guildId = message.guildId;
    this.channel = message.channel;
    this.channelId = message.channelId;
    this.client = message.client;
    this.content = message.content;
    this.createdTimestamp = message.createdTimestamp;
    this.t = message.t;
    this.memberPermissions = message.member?.permissions ?? null;

    this.replied = false;
    this.deferred = false;
    this._sentMessage = null;
    this._subGroupName = null;
    this._subCommandName = null;

    this._options = this._parseOptions(args, message);
  }

  _resolveSchemaContext(args) {
    if (!this.command?.data) {
      return { schemaOptions: [], consumedSubArgs: 0 };
    }

    try {
      const jsonData = this.command.data.toJSON();
      const rawOptions = jsonData.options || [];
      const arg0 = args[0]?.toLowerCase();
      const arg1 = args[1]?.toLowerCase();

      const groupOption = rawOptions.find((option) => option.name === arg0 && option.type === 2);
      if (groupOption) {
        this._subGroupName = arg0;
        const subOption = groupOption.options?.find((option) => option.name === arg1 && option.type === 1);
        if (subOption) {
          this._subCommandName = arg1;
          return {
            schemaOptions: subOption.options || [],
            consumedSubArgs: 2,
          };
        }
        return { schemaOptions: [], consumedSubArgs: 1 };
      }

      const subCommandOption = rawOptions.find((option) => option.name === arg0 && option.type === 1);
      if (subCommandOption) {
        this._subCommandName = arg0;
        return {
          schemaOptions: subCommandOption.options || [],
          consumedSubArgs: 1,
        };
      }

      return {
        schemaOptions: rawOptions.filter((option) => option.type !== 1 && option.type !== 2),
        consumedSubArgs: 0,
      };
    } catch (_) {
      return { schemaOptions: [], consumedSubArgs: 0 };
    }
  }

  _parseOptions(args, message) {
    const options = new Map();

    const mentionedUser = resolveTargetUser(message, args);
    if (mentionedUser) {
      options.set('user', mentionedUser);
      options.set('target', mentionedUser);
    }

    const mentionedChannel = resolveMentionedChannel(message, args);
    if (mentionedChannel) {
      options.set('channel', mentionedChannel);
    }

    const { schemaOptions, consumedSubArgs } = this._resolveSchemaContext(args);
    const hasChannelOption = schemaOptions.some((option) => option.type === 7);

    const remainingArgs = args.slice(consumedSubArgs);
    const textArgs = remainingArgs.filter((arg) => {
      if (/^<@!?\d+>$/.test(arg)) return false;
      if (hasChannelOption && /^<#\d+>$/.test(arg)) return false;
      return true;
    });

    if (schemaOptions.length > 0) {
      let textIndex = 0;
      const nonUserChannelOptions = schemaOptions.filter((opt) => opt.type !== 6 && opt.type !== 7);

      for (let i = 0; i < nonUserChannelOptions.length; i++) {
        const option = nonUserChannelOptions[i];
        const { name, type } = option;
        const isLastTextOption = i === nonUserChannelOptions.length - 1;

        if (type === 4 || type === 10) {
          if (textIndex < textArgs.length) {
            const rawValue = textArgs[textIndex];
            const parsedValue = type === 10 ? Number(rawValue) : parseInt(rawValue, 10);

            if (!Number.isNaN(parsedValue)) {
              options.set(name, parsedValue);
              textIndex++;
            }
          }
          continue;
        }

        if (type === 5) {
          if (textIndex < textArgs.length) {
            const value = textArgs[textIndex].toLowerCase();
            if (['true', 'yes', 'on', 'enable', 'enabled', '1'].includes(value)) {
              options.set(name, true);
              textIndex++;
            } else if (['false', 'no', 'off', 'disable', 'disabled', '0'].includes(value)) {
              options.set(name, false);
              textIndex++;
            }
          }
          continue;
        }

        if (type === 3 && textIndex < textArgs.length) {
          if (option.choices?.length) {
            const candidate = textArgs[textIndex];
            const candidateLower = candidate.toLowerCase();
            const matchedChoice = option.choices.find(
              (c) => String(c.value).toLowerCase() === candidateLower || String(c.name).toLowerCase() === candidateLower
            );
            if (matchedChoice) {
              options.set(name, matchedChoice.value);
              textIndex++;
            } else if (isLastTextOption) {
              options.set(name, candidate);
              textIndex++;
            }
          } else if (isLastTextOption) {
            options.set(name, textArgs.slice(textIndex).join(' '));
            textIndex = textArgs.length;
          } else {
            options.set(name, textArgs[textIndex]);
            textIndex++;
          }
        }
      }
    }

    const allTextArgs = args.filter((arg) => !/^<@!?\d+>$/.test(arg));

    if (!options.has('prompt') && !options.has('text') && allTextArgs.length > 0) {
      const text = allTextArgs.join(' ');
      options.set('prompt', text);
      options.set('text', text);
    }

    if (!options.has('action') && !schemaOptions.some((opt) => opt.name === 'action') && allTextArgs.length > 0) {
      options.set('action', allTextArgs[0]);
    }

    if (!options.has('userid') && allTextArgs.length > 0 && /^\d{17,20}$/.test(allTextArgs[0])) {
      options.set('userid', allTextArgs[0]);
    }

    return options;
  }

  get options() {
    const self = this;

    return {
      getString(name) { return self._options.get(name) ?? null; },
      getUser(name) { return self._options.get(name) ?? null; },
      getBoolean(name) {
        const value = self._options.get(name);
        return typeof value === 'boolean' ? value : null;
      },
      getChannel(name) { return self._options.get(name) ?? null; },
      getMember(name) {
        const user = self._options.get(name);
        if (user && self.guild) {
          return self.guild.members?.cache?.get(user.id) || null;
        }

        return null;
      },
      getInteger(name) {
        const value = self._options.get(name);
        if (value === undefined || value === null) {
          return null;
        }

        const parsed = parseInt(value, 10);
        return Number.isNaN(parsed) ? null : parsed;
      },
      getSubcommandGroup() {
        return self._subGroupName;
      },
      getSubcommand() {
        return self._subCommandName;
      },
    };
  }

  async deferReply() {
    this.deferred = true;
    this._sentMessage = await this.message.reply('Đang xử lý...');
    return this._sentMessage;
  }

  async reply(content) {
    this.replied = true;
    this._sentMessage = await this.message.reply(sanitizePrefixPayload(content));
    return this._sentMessage;
  }

  async editReply(content) {
    const sanitized = sanitizePrefixPayload(content);
    if (this._sentMessage) {
      if (typeof sanitized === 'object' && sanitized !== null && sanitized.embeds && !sanitized.content) {
        sanitized.content = '';
      }

      return this._sentMessage.edit(sanitized);
    }

    return this.reply(sanitized);
  }

  async followUp(content) {
    return this.channel.send(sanitizePrefixPayload(content));
  }

  async fetchReply() {
    return this._sentMessage || this.message;
  }

  isChatInputCommand() {
    return false;
  }

}

module.exports = {
  PseudoInteraction,
  sanitizePrefixPayload,
};