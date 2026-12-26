'use strict';
// Discord login retry + Japanese error guidance.
// Network connect timeouts to discord.com:443 happen intermittently
// from this host (curl usually succeeds in <0.2s, occasionally >8s),
// so retry a bounded number of times instead of exiting at once.
function classifyLoginError(e) {
  const msg = String((e && e.message) || e || '');
  if (/disallowed intents/i.test(msg)) return 'intents';
  if (/invalid token|token.*invalid|401/i.test(msg)) return 'token';
  if (/connect timeout|timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|network/i.test(msg)) return 'network';
  return 'other';
}

function friendlyLoginError(kind, raw) {
  if (kind === 'intents') {
    return [
      'Discordログイン失敗: Message Content Intent が有効になっていません。',
      '次の手順で有効化してください:',
      '  1. https://discord.com/developers/applications を開く',
      '  2. このBotのアプリケーション → 左メニュー「Bot」を開く',
      '  3. 「Privileged Gateway Intents」の「MESSAGE CONTENT INTENT」をONにする',
      '  4. 「Save Changes」で保存してから、もう一度 ./start-discord-bot.sh を実行',
    ].join('\n');
  }
  if (kind === 'token') {
    return 'Discordログイン失敗: トークンが無効です。Developer PortalのBotページでReset Tokenして新しいトークンを発行し、./register-token.sh で登録し直してください（トークンはチャットに貼らないでください）。';
  }
  if (kind === 'network') {
    return 'Discordログイン失敗: discord.com:443 への接続がタイムアウトしました（回線側の一時的な遅延の可能性があります）。数分待って ./start-discord-bot.sh を再実行してください。繰り返す場合は回線・ルーターを確認してください。元のエラー: ' + raw;
  }
  return 'Discord login failed: ' + raw;
}

async function loginWithRetry(loginFn, opts = {}) {
  const attempts = opts.attempts || 5;
  const delays = opts.delays || [3000, 6000, 12000, 24000];
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const log = opts.log || (() => {});
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      await loginFn();
      return { ok: true, attempts: i };
    } catch (e) {
      lastErr = e;
      const kind = classifyLoginError(e);
      if (kind !== 'network' || i === attempts) {
        return { ok: false, kind, attempts: i, message: friendlyLoginError(kind, String((e && e.message) || e)) };
      }
      const wait = delays[Math.min(i - 1, delays.length - 1)];
      log(`Discord接続がタイムアウトしました。${Math.round(wait / 1000)}秒後に再試行します (${i}/${attempts})…`);
      await sleep(wait);
    }
  }
  return { ok: false, kind: 'network', attempts, message: friendlyLoginError('network', String((lastErr && lastErr.message) || lastErr)) };
}

module.exports = { classifyLoginError, friendlyLoginError, loginWithRetry };
