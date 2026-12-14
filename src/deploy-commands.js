import { REST, Routes, SlashCommandBuilder, PermissionFlagsBits, ChannelType } from 'discord.js';
import { config, assertConfig } from './config.js';

assertConfig();

const commands = [
  new SlashCommandBuilder()
    .setName('panel')
    .setDescription('Post BGMI tournament panels (Member, Staff, or Both)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(opt =>
      opt
        .setName('type')
        .setDescription('Which panel to post')
        .setRequired(false)
        .addChoices(
          { name: 'Member Panel only (for players channel)', value: 'member' },
          { name: 'Staff Control Center only (for staff channel)', value: 'staff' },
          { name: 'Both (Member here + Staff in configured Staff Channel)', value: 'both' }
        )
    )
    .addChannelOption(opt =>
      opt
        .setName('channel')
        .setDescription('Optional target channel (defaults to current channel)')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(false)
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName('guide')
    .setDescription('Open the interactive step-by-step Staff How-To Guide')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .toJSON(),
  new SlashCommandBuilder()
    .setName('staff')
    .setDescription('Open your private 1-message Staff Control Center anywhere')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .toJSON(),
  new SlashCommandBuilder()
    .setName('status')
    .setDescription('Check your BGMI verification, team roster, and next match check-in status')
    .toJSON()
];

const rest = new REST({ version: '10' }).setToken(config.token);

await rest.put(
  Routes.applicationGuildCommands(config.clientId, config.guildId),
  { body: commands }
);

console.log('Guild slash commands registered.');
