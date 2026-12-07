// Creates StackMinder's "Save fix to StackMinder" message command in Discord.
// Run once after creating the Discord application:
//   DISCORD_CLIENT_ID=... DISCORD_BOT_TOKEN=... npm run discord:register
// (PUT replaces the app's global commands with this list.)

import { DISCORD_COMMANDS, discordApiBase } from '../src/chat/discord.js';

const appId = process.env.DISCORD_CLIENT_ID;
const token = process.env.DISCORD_BOT_TOKEN;
if (!appId || !token) {
  console.error('Set DISCORD_CLIENT_ID (the application id) and DISCORD_BOT_TOKEN first.');
  process.exit(1);
}
const res = await fetch(`${discordApiBase()}/applications/${appId}/commands`, {
  method: 'PUT',
  headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(DISCORD_COMMANDS),
});
if (!res.ok) {
  console.error(`Discord returned ${res.status}: ${await res.text()}`);
  process.exit(1);
}
console.log('Done. In Discord, right-click (or long-press) a message > Apps > "Save fix to StackMinder".');
