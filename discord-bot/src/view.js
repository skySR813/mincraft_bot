'use strict';
// Bot viewpoint sharing within official Discord bot limits.
//
// Discord does NOT allow bot accounts to Go Live / stream video in a
// voice channel; video-streaming libraries rely on user-account
// automation (self-bots), which violates Discord ToS and risks a ban.
// We never do that.  The closest official alternative implemented
// here:
//   1. join the requester's voice channel (muted/deafened, no audio),
//   2. post the prismarine-viewer links (first/third person),
//   3. periodically post a status + terrain-map update to the text
//      channel while the view session is active.
// `!mc view stop` leaves the voice channel and stops the updates.

const VIEWER_HOST = process.env.MC_VIEWER_HOST || '100.103.246.15';

function viewerLinks(host = VIEWER_HOST) {
  return [
    `一人称視点: http://${host}:3007/`,
    `三人称視点: http://${host}:3008/`,
    '（Linux PCと同じTailscale/LAN内からのみ開けます。Bot入場中のみ表示されます）',
  ].join('\n');
}

const PERMISSION_GUIDE = [
  'ボイスチャンネルへ参加できませんでした。Botに次の権限が必要です:',
  '・チャンネルを見る（View Channel）',
  '・接続（Connect）',
  '・発言（Speak）※参加に必要な場合があります。Botはミュートで参加し、音声は出しません',
  'サーバー設定→ロール、または対象ボイスチャンネルの権限設定でBotのロールに許可してください。',
  '招待し直す場合は `./invite-url.sh` のURL（上記権限入り）を使ってください。',
].join('\n');

function defaultJoinVoice({ channelId, guildId, adapterCreator }) {
  // Lazy require so unit tests / text-only use never need the package.
  const { joinVoiceChannel } = require('@discordjs/voice');
  return joinVoiceChannel({
    channelId,
    guildId,
    adapterCreator,
    selfMute: true,
    selfDeaf: true,
  });
}

function createViewManager(deps = {}) {
  const joinVoice = deps.joinVoice || defaultJoinVoice;
  const intervalMs = deps.intervalMs ?? 60000;
  const maxMs = deps.maxMs ?? 30 * 60 * 1000;
  const setIntervalFn = deps.setInterval || setInterval;
  const clearIntervalFn = deps.clearInterval || clearInterval;
  const setTimeoutFn = deps.setTimeout || setTimeout;
  const clearTimeoutFn = deps.clearTimeout || clearTimeout;
  const sessions = new Map(); // guildId -> session

  function stop(guildId, reason) {
    const s = sessions.get(String(guildId));
    if (!s) return { stopped: false };
    sessions.delete(String(guildId));
    if (s.timer) clearIntervalFn(s.timer);
    if (s.maxTimer) clearTimeoutFn(s.maxTimer);
    try { if (s.connection) s.connection.destroy(); } catch (_) {}
    return { stopped: true, reason: reason || 'manual', channelName: s.channelName };
  }

  // ctx: {guildId, voiceChannel:{id,name}|null, adapterCreator,
  //       botPermissions:{view,connect,speak}|null,
  //       postUpdate(payload)->Promise, makeUpdate()->Promise<payload>}
  async function start(ctx) {
    const guildId = String(ctx.guildId || '');
    if (!ctx.voiceChannel) {
      return {
        ok: false,
        message: '先にボイスチャンネルへ入ってから `!mc view` を送ってください。\n'
          + '公式Botはボイスチャンネルで映像配信（Go Live）ができないため、'
          + 'Botが同じボイスチャンネルへ参加し、視点ビューアーの案内と定期的な状態・地図更新をこのチャンネルへ出します。\n'
          + viewerLinks(),
      };
    }
    const perms = ctx.botPermissions;
    if (perms && (!perms.view || !perms.connect)) {
      return { ok: false, message: PERMISSION_GUIDE + '\n' + viewerLinks() };
    }
    if (sessions.has(guildId)) stop(guildId, 'restart');
    let connection;
    try {
      connection = await joinVoice({
        channelId: ctx.voiceChannel.id,
        guildId,
        adapterCreator: ctx.adapterCreator,
      });
    } catch (e) {
      return {
        ok: false,
        message: PERMISSION_GUIDE
          + `\n（参加エラー: ${String(e.message || e).slice(0, 160)}）\n` + viewerLinks(),
      };
    }
    const session = {
      guildId,
      channelId: ctx.voiceChannel.id,
      channelName: ctx.voiceChannel.name || '',
      connection,
      startedAt: Date.now(),
      timer: null,
      maxTimer: null,
    };
    sessions.set(guildId, session);
    if (ctx.postUpdate && ctx.makeUpdate && intervalMs > 0) {
      session.timer = setIntervalFn(async () => {
        if (!sessions.has(guildId)) return;
        try {
          const payload = await ctx.makeUpdate();
          if (payload && sessions.has(guildId)) await ctx.postUpdate(payload);
        } catch (_) {}
      }, intervalMs);
      if (session.timer && session.timer.unref) session.timer.unref();
    }
    if (maxMs > 0) {
      session.maxTimer = setTimeoutFn(async () => {
        const r = stop(guildId, 'timeout');
        if (r.stopped && ctx.postUpdate) {
          try {
            await ctx.postUpdate({
              content: '視点共有は30分経過したため自動終了し、ボイスチャンネルから退出しました。再開は `!mc view` です。',
            });
          } catch (_) {}
        }
      }, maxMs);
      if (session.maxTimer && session.maxTimer.unref) session.maxTimer.unref();
    }
    return {
      ok: true,
      channelName: session.channelName,
      message: [
        `ボイスチャンネル「${session.channelName}」へ参加しました（ミュート参加・音声なし）。`,
        '公式Botはボイスチャンネルで映像配信（Go Live）ができないため、視点は次のビューアーで見てください:',
        viewerLinks(),
        `このチャンネルへ${Math.round(intervalMs / 1000)}秒ごとに状態と地形地図を更新投稿します（最大30分）。`,
        '終了は `!mc view stop` です。',
      ].join('\n'),
    };
  }

  return { start, stop, sessions, viewerLinks, PERMISSION_GUIDE };
}

module.exports = { createViewManager, viewerLinks, PERMISSION_GUIDE, VIEWER_HOST };
