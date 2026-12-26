'use strict';
// Allowlist check shared by message commands and interactions
// (buttons / select menus / modals). Only listed users in listed
// channels may operate the bot; everyone else is ignored and audited.
function parseIdSet(value) {
  return new Set(String(value || '').split(',').map((s) => s.trim()).filter(Boolean));
}

function makeAuthorizer(env) {
  const allowedUsers = parseIdSet(env.DISCORD_ALLOWED_USER_IDS);
  const allowedChannels = parseIdSet(env.DISCORD_ALLOWED_CHANNEL_IDS);
  return {
    allowedUsers,
    allowedChannels,
    isAllowed(userId, channelId) {
      return allowedUsers.has(String(userId)) && allowedChannels.has(String(channelId));
    },
    get configured() {
      return allowedUsers.size > 0 && allowedChannels.size > 0;
    },
  };
}

// Discord snowflake IDs are 17-20 digit numbers. A username like
// "Name #1234" registered by mistake never matches, so reject it.
function isValidIdList(value) {
  const parts = String(value || '').split(',').map((x) => x.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => /^[0-9]{17,20}$/.test(p));
}

module.exports = { parseIdSet, makeAuthorizer, isValidIdList };
