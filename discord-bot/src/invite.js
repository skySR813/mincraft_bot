'use strict';
// Build the OAuth2 invite URL for adding this bot to another Discord
// server. The Client ID (Application ID) is not a secret; the bot
// token is never used or printed here. Permissions are the minimum:
// View Channel (1024) + Send Messages (2048) + Read Message History
// (65536) = 68608. Buttons / select menus / modals need no extra
// permission.
const INVITE_PERMISSIONS = 1024 + 2048 + 65536;

function isValidClientId(value) {
  return /^[0-9]{17,20}$/.test(String(value || '').trim());
}

function buildInviteUrl(clientId) {
  const id = String(clientId || '').trim();
  if (!isValidClientId(id)) {
    throw new Error('Client ID（アプリケーションID）は17〜20桁の数字です。Developer Portalのアプリケーションの「General Information」で確認してください。');
  }
  const params = new URLSearchParams({
    client_id: id,
    permissions: String(INVITE_PERMISSIONS),
    scope: 'bot',
  });
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

if (require.main === module) {
  const arg = process.argv[2];
  if (arg) {
    try {
      console.log(buildInviteUrl(arg));
    } catch (e) {
      console.error(e.message);
      process.exit(1);
    }
  } else {
    const readline = require('readline').createInterface({ input: process.stdin, output: process.stderr });
    readline.question('Client ID（アプリケーションID、17〜20桁の数字）: ', (answer) => {
      readline.close();
      try {
        console.log(buildInviteUrl(answer));
      } catch (e) {
        console.error(e.message);
        process.exit(1);
      }
    });
  }
}

module.exports = { INVITE_PERMISSIONS, isValidClientId, buildInviteUrl };
