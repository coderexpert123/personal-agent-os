#!/usr/bin/env node
/**
 * agy hook (PreInvocation, Stop): hands the messages sent to a running agy
 * worker to it, between two of its steps (pa/src/lib/live-inbox.ts).
 *
 * agy-pool-router.js adds this hook to one run at a time, through
 * `--add-dir pa/scripts/agy-live`; nothing is installed in agy's own settings.
 * PreInvocation runs before every model call, so what it injects is read at
 * once. A Stop that answers "continue" makes agy go on, and the next
 * PreInvocation then brings the message.
 *
 * Any problem: no output, exit 0. The message then waits for the next turn.
 */
'use strict';

const fs = require('fs');

const say = (o) => fs.writeSync(1, JSON.stringify(o));

try {
  const id = process.env.PA_WORKER_DISPATCH_ID || '';
  const live = require('../../dist/src/lib/live-inbox.js');
  const p = JSON.parse(fs.readFileSync(0, 'utf8'));
  // agy's own subagents run the same hooks; the message is for the main one.
  const main = !p.rootConversationId || p.rootConversationId === p.conversationId;
  if (main) live.noteAllActed(id); // the model has answered since; the router mostly saw it first
  if (main && p.hookEventName === 'PreInvocation') {
    const got = live.pullMessages(id);
    if (got.length > 0) {
      say({ injectSteps: got.map((m) => ({ userMessage: m.text })) });
      live.notePulled(id, got.map((m) => m.id), 'read');
    }
  } else if (main && p.hookEventName === 'Stop' && p.terminationReason === 'NO_TOOL_CALL') {
    // With work still in the background agy wakes up again: stay open.
    // A mailbox that cannot be locked does not close either: only a message keeps agy going.
    const unread = (p.fullyIdle === false || !live.closePull(id)) && live.pullMessages(id).length > 0;
    if (unread) say({ decision: 'continue', reason: 'A message arrived while you were finishing. It follows now: handle it before you end this turn.' });
  }
} catch { /* today's path delivers the message */ }
