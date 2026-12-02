const { Events, MessageFlags } = require("discord.js");
const { handleCommand } = require("../handlers/commandHandler");
const { handleConsentInteraction } = require("../handlers/consentHandler");
const { handleResetdbInteraction } = require("../handlers/resetdbHandler");
const { resolveCommandLocale } = require("../handlers/commands/commandGuards");
const MaintenanceService = require("../services/system/MaintenanceService");
const { ensureInteractionAllowed } = require("./eventRuntime");
const emojis = require("../config/emojis");
const logger = require("../utils/core/logger.js");

function setupInteractionCreateEvent(client) {
  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      if (!(await ensureInteractionAllowed(interaction))) {
        return;
      }

      if (interaction.isChatInputCommand()) {
        await handleCommand(interaction, client);
      } else if (interaction.isButton()) {
        const isManagedButton = interaction.customId.startsWith('consent_')
          || interaction.customId.startsWith('reset_');

        if (isManagedButton) {
          const maintenance = await MaintenanceService.shouldBlockUser(interaction.user.id);
          if (maintenance) {
            await resolveCommandLocale(interaction, interaction.guildId);
            await interaction.reply({
              content: `${emojis.warning} ${MaintenanceService.formatMaintenanceNotice(interaction.t, maintenance)}`,
              flags: MessageFlags.Ephemeral,
            }).catch(() => { });
            return;
          }
        }

        if (interaction.customId.startsWith('consent_')) {
          await handleConsentInteraction(interaction);
        } else if (interaction.customId.startsWith('reset_')) {
          await handleResetdbInteraction(interaction);
        }
      }
    } catch (error) {
      logger.error("interaction_event", "Error handling interaction:", error);
    }
  });

  logger.info("events", "Registered event: InteractionCreate");
}

module.exports = { setupInteractionCreateEvent };

