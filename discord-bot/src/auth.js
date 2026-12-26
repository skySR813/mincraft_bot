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

module.exports = { parseIdSet, makeAuthorizer };
