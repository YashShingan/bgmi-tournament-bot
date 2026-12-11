import { REST, Routes, SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { config, assertConfig } from './config.js';

assertConfig();

const commands = [
  new SlashCommandBuilder()
    .setName('panel')
    .setDescription('Post BGMI tournament control panels')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .toJSON()
];

const rest = new REST({ version: '10' }).setToken(config.token);

await rest.put(
  Routes.applicationGuildCommands(config.clientId, config.guildId),
  { body: commands }
);

console.log('Guild slash commands registered.');