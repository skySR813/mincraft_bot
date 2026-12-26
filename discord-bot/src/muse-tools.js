'use strict';
// Muse-side helper for the special-request queue. Run on the Linux PC:
//   node src/muse-tools.js pending          # unhandled requests (JSON)
//   node src/muse-tools.js list             # all requests + status
//   node src/muse-tools.js reply <id> <status> <text...>
//     status: in_progress | question | done | refused
// A reply is appended to muse_outbox.jsonl; the Discord bot posts it
// to the original channel once. Marking a request handled = writing a
// done/refused reply. Use question when the request is ambiguous or
// destructive and needs the requester's confirmation first.
const { createMuseQueue } = require('./muse-queue');

function main(argv) {
  const q = createMuseQueue();
  const [cmd, ...rest] = argv;
  if (cmd === 'pending') {
    for (const r of q.pendingRequests()) console.log(JSON.stringify(r));
    return 0;
  }
  if (cmd === 'list') {
    for (const r of q.listRequests()) {
      console.log(`${r.id} [${r.status}] ${r.userName || r.userId}: ${r.text}`);
    }
    return 0;
  }
  if (cmd === 'reply') {
    const [id, status, ...words] = rest;
    const text = words.join(' ');
    if (!id || !['in_progress', 'question', 'done', 'refused'].includes(status) || !text) {
      console.error('usage: node src/muse-tools.js reply <id> <in_progress|question|done|refused> <text...>');
      return 1;
    }
    if (!q.listRequests().some((r) => r.id === id)) {
      console.error(`unknown request id: ${id}`);
      return 1;
    }
    const entry = q.appendReply({ id, status, text });
    console.log(JSON.stringify(entry));
    return 0;
  }
  console.error('usage: node src/muse-tools.js <pending|list|reply ...>');
  return 1;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { main };
