# Discord Setup Checklist

Follow these manual steps in the Discord Developer Portal and your test Discord server. Do not grant Administrator permission to the bot.

1. Go to the **Discord Developer Portal** -> **New Application** -> **Bot** -> copy the bot token into `DISCORD_TOKEN` in `.env`.
2. Copy the **Application ID** into `DISCORD_CLIENT_ID` in `.env`.
3. Enable **Developer Mode** in Discord (**User Settings -> Advanced -> Developer Mode**), right-click your test server, and click **Copy Server ID**. Paste it into `DISCORD_GUILD_ID` in `.env`.
4. In the Bot settings in the Discord Developer Portal, enable the privileged **Server Members Intent** (`GuildMembers`). **Do not** enable **Message Content Intent**.
5. Under **OAuth2 -> URL Generator**, select scopes:
   - `bot`
   - `applications.commands`
6. Under **Bot Permissions**, select only:
   - Manage Roles
   - Manage Nicknames
   - Send Messages
   - Send Messages in Threads
   - Create Public Threads
   - Create Private Threads
   - Manage Threads
   - Embed Links
   - Read Message History
   - Attach Files (if result images are used)
   - **Do not** grant **Administrator**.
7. Open the generated OAuth2 URL to invite the bot to your test server.
8. Create these roles in your Discord server, right-click each to copy its ID, and paste them into `.env`:
   - Staff -> `STAFF_ROLE_ID`
   - Verified -> `VERIFIED_ROLE_ID`
   - Qualified -> `QUALIFIED_ROLE_ID`
   - Eliminated -> `ELIMINATED_ROLE_ID`
   - Bracket Viewer -> `BRACKET_VIEWER_ROLE_ID`
9. Create a staff-only channel, copy its channel ID, and paste it into `STAFF_CHANNEL_ID` in `.env`.
10. Open **Server Settings -> Roles** and drag the bot's role **ABOVE** `Verified`, `Qualified`, `Eliminated`, `Bracket Viewer`, and any generated team roles, but **BELOW** owner/admin roles. Note: Discord does not allow bots to rename the server owner or any member whose highest role is above the bot's highest role.
11. Configure channel permissions manually:
    - On private staff and lobby categories/channels, set `@everyone` to **Deny** `View Channel`.
    - Explicitly allow only `Staff`, `Bracket Viewer`, and the relevant team/lobby roles as needed.
    - The bot assigns roles automatically via outbox jobs, but it does **not** create Discord channels.
12. Deploy slash commands (`npm run deploy` or via Docker) and run `/panel` in your desired member channel. If `STAFF_CHANNEL_ID` is set, the staff panel will automatically be posted there; otherwise it posts in the current channel.
13. Understand `NICKNAME_POLICY`:
    - `TAG_IGN`: Discord nickname and expected BGMI match name are `[TAG] IGN` (truncated to 32 characters if needed for Discord nicknames).
    - `IGN`: Discord nickname and expected BGMI match name are the exact BGMI IGN.
    - Whichever policy is configured, the bot prints the exact expected string on the player's ephemeral Lobby Card.
