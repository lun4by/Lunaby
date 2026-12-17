const {
  SlashCommandBuilder,
  MessageFlags,
  PermissionFlagsBits,
  GatewayIntentBits,
  ChannelType,
} = require('discord.js');
const tts = require('../../services/ai/voice/TTSService');
const { resolveTTSErrorKey } = require('../../services/ai/voice/ttsErrors');
const { hasChannelPermission } = require('../../utils/discord/permissionUtils');
const config = require('../../config/tts');
const logger = require('../../utils/core/logger');

const REQUIRED_VOICE_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.Connect,
  PermissionFlagsBits.Speak,
];

function buildReplyPayload(content, ephemeral) {
  return {
    content,
    allowedMentions: { parse: [] },
    ...(ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
  };
}

function extractText(interaction) {
  // Giữ nguyên mention trong prefix text vì option parser dùng chung sẽ lọc bỏ mention.
  const raw = interaction.message
    ? interaction.args.join(' ')
    : interaction.options.getString('noidung');
  return raw?.trim() || '';
}

async function validateTTSRequest(interaction) {
  if (!interaction.guild) {
    return { errorKey: 'guild_only' };
  }

  if (!interaction.client.options.intents.has(GatewayIntentBits.GuildVoiceStates)) {
    return { errorKey: 'intent_required' };
  }

  const text = extractText(interaction);
  if (!text) {
    return { errorKey: 'empty' };
  }

  if (text.length > config.maxCharacters) {
    return { errorKey: 'too_long' };
  }

  const channel = interaction.member?.voice?.channel
    || interaction.guild.voiceStates.cache.get(interaction.user.id)?.channel;
  if (!channel) {
    return { errorKey: 'join_voice' };
  }

  if (channel.type !== ChannelType.GuildVoice) {
    return { errorKey: 'voice_only' };
  }

  const me = interaction.guild.members.me || await interaction.guild.members.fetchMe();
  if (!hasChannelPermission(channel, me, REQUIRED_VOICE_PERMISSIONS)) {
    return { errorKey: 'permissions' };
  }

  if (
    channel.full
    && me.voice.channelId !== channel.id
    && !hasChannelPermission(channel, me, PermissionFlagsBits.MoveMembers)
  ) {
    return { errorKey: 'channel_full' };
  }

  if (!process.env.VIENEU_API_KEY) {
    return { errorKey: 'not_configured' };
  }

  return { text, channel };
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('tts')
    .setDescription('Đọc nội dung trong kênh voice của bạn')
    .addStringOption(option =>
      option
        .setName('noidung')
        .setDescription(`Nội dung cần đọc, tối đa ${config.maxCharacters} ký tự`)
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(config.maxCharacters)),
  prefix: {
    name: 'tts',
    aliases: ['speak'],
    description: 'Đọc nội dung trong kênh voice',
    usage: 'tts <nội dung>',
  },
  cooldown: 5,

  async execute(interaction) {
    const isSlash = interaction.isChatInputCommand();
    const validation = await validateTTSRequest(interaction);
    if (validation.errorKey) {
      return interaction.reply(
        buildReplyPayload(interaction.t(`commands.tts.${validation.errorKey}`), isSlash)
      );
    }

    const { text, channel } = validation;
    await interaction.deferReply(isSlash ? { flags: MessageFlags.Ephemeral } : {});

    try {
      await tts.speak(interaction.guild, channel.id, text, () => interaction.editReply({
        content: interaction.t('commands.tts.playing', { channel: `<#${channel.id}>` }),
        allowedMentions: { parse: [] },
      }).catch(() => {}));

      await interaction.editReply({
        content: interaction.t('commands.tts.done'),
        allowedMentions: { parse: [] },
      }).catch(() => {});
    } catch (error) {
      const errorKey = resolveTTSErrorKey(error);
      logger.warn('tts', `TTS failed | guild=${interaction.guild.id} | code=${errorKey}`);
      await interaction.editReply({
        content: interaction.t(`commands.tts.${errorKey}`),
        allowedMentions: { parse: [] },
      }).catch(() => {});
    }
  },
};
