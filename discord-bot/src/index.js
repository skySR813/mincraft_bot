'use strict';
const fs = require('fs');
const path = require('path');
const { handleCommand } = require('./commands');

const dir = path.resolve(__dirname, '..');
const envPath = path.join(dir, 'discord.env');

function loadEnv() {
  const out = {};
  try {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const i = line.indexOf('=');
      if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  } catch (_) {}
  return out;
}

const env = loadEnv();
const token = env.DISCORD_BOT_TOKEN || '';
const allowedUsers = new Set((env.DISCORD_ALLOWED_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
const allowedChannels = new Set((env.DISCORD_ALLOWED_CHANNEL_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));

if (!token || !allowedUsers.size || !allowedChannels.size) {
  console.log('Discord Botは未登録です。トークンをチャットに貼らず、Linux PCで次を実行してください:');
  console.log('  cd ~/mc-ros-prototype/discord-bot && ./register-token.sh');
  process.exit(0);
}

let Client, GatewayIntentBits;
try {
  ({ Client, GatewayIntentBits } = require('discord.js'));
} catch (_) {
  console.log('discord.js が未インストールです。次を実行してください:');
  console.log('  cd ~/mc-ros-prototype/discord-bot && npm install');
  process.exit(0);
}

const auditPath = path.join(dir, 'audit.log');
function audit(entry) {
  try { fs.appendFileSync(auditPath, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n'); } catch (_) {}
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

const lastByUser = new Map();

client.once('ready', () => console.log('discord bridge ready as', client.user.tag));

client.on('messageCreate', async (msg) => {
  if (msg.author.bot) return;
  if (!msg.content.startsWith('!mc')) return;
  if (!allowedChannels.has(msg.channelId) || !allowedUsers.has(msg.author.id)) {
    audit({ user: msg.author.id, channel: msg.channelId, command: msg.content.slice(0, 200), result: 'denied' });
    return; // silently ignore unauthorized users/channels
  }
  const now = Date.now();
  if (now - (lastByUser.get(msg.author.id) || 0) < 3000) {
    await msg.reply('少し待ってから送ってください。').catch(() => {});
    return;
  }
  lastByUser.set(msg.author.id, now);
  try {
    const reply = await handleCommand(msg.content);
    audit({ user: msg.author.id, channel: msg.channelId, command: msg.content.slice(0, 200), result: 'ok' });
    await msg.reply(String(reply).slice(0, 1900));
  } catch (e) {
    audit({ user: msg.author.id, channel: msg.channelId, command: msg.content.slice(0, 200), result: 'error', error: String(e.message || e) });
    await msg.reply('実行できませんでした: ' + String(e.message || e).slice(0, 300)).catch(() => {});
  }
});

client.login(token).catch((e) => {
  console.error('Discord login failed:', String(e.message || e));
  process.exit(1);
});
