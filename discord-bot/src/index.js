'use strict';
// Discord bridge: message commands (!mc ...), buttons, chunk select
// menu and coordinate modals. Only allowlisted users/channels may
// operate; everything is audit-logged (never the token).
const fs = require('fs');
const path = require('path');
const { handleCommand, handleInteraction, handleModal } = require('./commands');
const { makeAuthorizer, isValidIdList } = require('./auth');
const { loginWithRetry } = require('./login');
const { MODALS } = require('./ui');
const { createMuseQueue } = require('./muse-queue');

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

function main() {
  const env = loadEnv();
  const token = env.DISCORD_BOT_TOKEN || '';
  const auth = makeAuthorizer(env);

  if (token && auth.configured
      && (!isValidIdList(env.DISCORD_ALLOWED_USER_IDS) || !isValidIdList(env.DISCORD_ALLOWED_CHANNEL_IDS))) {
    console.log('登録されたIDの形式が正しくありません。許可ユーザーID・チャンネルIDは、ユーザー名ではなく17〜20桁の数字です。');
    console.log('Discordの設定で「開発者モード」を有効にし、自分のアイコンを右クリック（スマホは長押し）→「ユーザーIDをコピー」、');
    console.log('命令用チャンネルを右クリック→「チャンネルIDをコピー」して、./register-token.sh で登録し直してください。');
    process.exit(1);
  }

  if (!token || !auth.configured) {
    console.log('Discord Botは未登録です。トークンをチャットに貼らず、Linux PCで次を実行してください:');
    console.log('  cd ~/mc-ros-prototype/discord-bot && ./register-token.sh');
    process.exit(0);
  }

  let discord;
  try {
    discord = require('discord.js');
  } catch (_) {
    console.log('discord.js が未インストールです。次を実行してください:');
    console.log('  cd ~/mc-ros-prototype/discord-bot && npm install');
    process.exit(0);
  }
  const {
    Client, GatewayIntentBits, AttachmentBuilder,
    ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder,
  } = discord;

  const auditPath = path.join(dir, 'audit.log');
  function audit(entry) {
    try { fs.appendFileSync(auditPath, JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n'); } catch (_) {}
  }

  // Never store special-request text (it may contain anything the
  // requester typed) in the audit log; the queue itself is the record.
  function auditCommand(content) {
    const t = String(content || '');
    if (/^!mc\s+(ask|muse|相談|特殊)(\s|$)/i.test(t)) return '!mc ask (本文はキューに記録)';
    return t.slice(0, 200);
  }

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates],
  });

  const lastByUser = new Map();
  function rateLimited(userId, ms = 2000) {
    const now = Date.now();
    if (now - (lastByUser.get(userId) || 0) < ms) return true;
    lastByUser.set(userId, now);
    return false;
  }

  function toPayload(reply) {
    if (!reply) return null;
    if (typeof reply === 'string') return { content: reply.slice(0, 1900) };
    const payload = { content: String(reply.content || '').slice(0, 1900) };
    if (reply.components) payload.components = reply.components;
    if (reply.files && reply.files.length) {
      payload.files = reply.files.map((f) => new AttachmentBuilder(f.buffer, { name: f.name }));
    }
    return payload;
  }


  // Voice context for `!mc view`: the requester's current voice
  // channel, the guild adapter, and the bot's permissions there.
  function voiceCtx(guild, member, textChannel) {
    const vc = member && member.voice ? member.voice.channel : null;
    let botVoicePermissions = null;
    if (vc && guild && guild.members && guild.members.me) {
      try {
        const perms = vc.permissionsFor(guild.members.me);
        if (perms) {
          botVoicePermissions = {
            view: perms.has('ViewChannel'),
            connect: perms.has('Connect'),
            speak: perms.has('Speak'),
          };
        }
      } catch (_) {}
    }
    return {
      voiceChannel: vc ? { id: vc.id, name: vc.name } : null,
      voiceAdapterCreator: guild ? guild.voiceAdapterCreator : undefined,
      botVoicePermissions,
      postUpdate: textChannel
        ? async (payload) => { await textChannel.send(toPayload(payload)); }
        : null,
    };
  }

  // Run a handler with progress edits on an already-sent/deferred reply.
  async function runWithProgress(editFn, fn) {
    const lines = [];
    let lastEdit = 0;
    const onProgress = (text) => {
      lines.push(text);
      const now = Date.now();
      if (now - lastEdit < 2500) return;
      lastEdit = now;
      editFn({ content: lines.join('\n').slice(0, 1900) }).catch(() => {});
    };
    return fn(onProgress);
  }

  client.once('ready', () => {
    console.log('discord bridge ready as', client.user.tag, `(${client.guilds.cache.size} servers)`);
    // Post Muse's replies (muse_outbox.jsonl) back to the channel
    // each special request came from, once each.
    const museQueue = createMuseQueue({ dir });
    museQueue.startOutboxWatcher(
      async (channelId, content) => {
        const ch = await client.channels.fetch(channelId);
        if (ch && ch.isTextBased()) await ch.send(content);
      },
      (channelId) => auth.allowedChannels.has(String(channelId)),
    );
  });

  client.on('messageCreate', async (msg) => {
    if (msg.author.bot) return;
    if (!/^!mc(\s|$)/i.test(msg.content)) return;
    if (!auth.isAllowed(msg.author.id, msg.channelId)) {
      audit({ user: msg.author.id, userName: msg.author.username, guild: msg.guildId, channel: msg.channelId, command: auditCommand(msg.content), result: 'denied' });
      return; // silently ignore unauthorized users/channels
    }
    if (rateLimited(msg.author.id)) {
      await msg.reply('少し待ってから送ってください。').catch(() => {});
      return;
    }
    const sent = await msg.reply('実行中…').catch(() => null);
    try {
      const reply = await runWithProgress(
        (p) => (sent ? sent.edit(p) : Promise.resolve()),
        (onProgress) => handleCommand(msg.content, {
          userId: msg.author.id, userName: msg.author.username,
          guildId: msg.guildId, channelId: msg.channelId, onProgress,
          ...voiceCtx(msg.guild, msg.member, msg.channel),
        }),
      );
      audit({ user: msg.author.id, userName: msg.author.username, guild: msg.guildId, channel: msg.channelId, command: auditCommand(msg.content), result: 'ok' });
      if (sent) await sent.edit(toPayload(reply)).catch(() => {});
    } catch (e) {
      audit({ user: msg.author.id, userName: msg.author.username, guild: msg.guildId, channel: msg.channelId, command: auditCommand(msg.content), result: 'error', error: String(e.message || e) });
      if (sent) await sent.edit('実行できませんでした: ' + String(e.message || e).slice(0, 300)).catch(() => {});
    }
  });

  client.on('interactionCreate', async (interaction) => {
    const userId = interaction.user.id;
    const channelId = interaction.channelId;
    const label = interaction.customId || interaction.type;
    if (!auth.isAllowed(userId, channelId)) {
      audit({ user: userId, userName: interaction.user.username, guild: interaction.guildId, channel: channelId, command: `interaction:${label}`, result: 'denied' });
      if (interaction.isRepliable()) {
        await interaction.reply({ content: 'このBotを操作する権限がありません。', ephemeral: true }).catch(() => {});
      }
      return;
    }

    // Coordinate modals open immediately (cannot defer first).
    if (interaction.isButton() && MODALS[interaction.customId]) {
      const def = MODALS[interaction.customId];
      const modal = new ModalBuilder().setCustomId(def.customId).setTitle(def.title);
      for (const f of def.fields) {
        const input = new TextInputBuilder()
          .setCustomId(f.customId)
          .setLabel(f.label)
          .setStyle(TextInputStyle.Short)
          .setRequired(!!f.required);
        if (f.placeholder) input.setPlaceholder(f.placeholder);
        modal.addComponents(new ActionRowBuilder().addComponents(input));
      }
      audit({ user: userId, userName: interaction.user.username, guild: interaction.guildId, channel: channelId, command: `interaction:${label}`, result: 'modal-open' });
      await interaction.showModal(modal).catch(() => {});
      return;
    }

    if (!interaction.isButton() && !interaction.isStringSelectMenu() && !interaction.isModalSubmit()) return;
    if (rateLimited(userId, 1000)) {
      await interaction.reply({ content: '少し待ってから押してください。', ephemeral: true }).catch(() => {});
      return;
    }
    await interaction.deferReply().catch(() => {});
    try {
      const reply = await runWithProgress(
        (p) => interaction.editReply(p),
        (onProgress) => {
          const ctx = { userId, userName: interaction.user.username, guildId: interaction.guildId, channelId, onProgress, ...voiceCtx(interaction.guild, interaction.member, interaction.channel) };
          if (interaction.isModalSubmit()) {
            const fields = {};
            for (const [k, v] of interaction.fields.fields) fields[k] = v.value;
            return handleModal(interaction.customId, fields, ctx);
          }
          return handleInteraction(interaction.customId, interaction.values, ctx);
        },
      );
      audit({ user: userId, userName: interaction.user.username, guild: interaction.guildId, channel: channelId, command: `interaction:${label}`, result: 'ok' });
      await interaction.editReply(toPayload(reply) || { content: '完了しました。' }).catch(() => {});
    } catch (e) {
      audit({ user: userId, userName: interaction.user.username, guild: interaction.guildId, channel: channelId, command: `interaction:${label}`, result: 'error', error: String(e.message || e) });
      await interaction.editReply('実行できませんでした: ' + String(e.message || e).slice(0, 300)).catch(() => {});
    }
  });

  console.log('Discordへ接続中…');
  loginWithRetry(() => client.login(token), { log: (m) => console.log(m) }).then((r) => {
    if (!r.ok) {
      console.error(r.message);
      process.exit(1);
    }
  });
}

if (require.main === module) main();

module.exports = { loadEnv };
