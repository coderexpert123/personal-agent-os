/**
 * The operator-readable form of mail from another assistant: which
 * conversation sent it and what it says. Display text only — none of this
 * enters a turn prompt (bus-peer-turn.ts).
 */

/** The trigger line's cap in the voice-inbox writer (create_conversation_task.py). */
export const PEER_LINE_MAX_CHARS = 300;
const LABEL_MAX_CHARS = 60;
const HEADER_RE = /^From the conversation “([^\n]+?)”\.\n\n/;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1).replace(/\s+\S*$/, '').trimEnd() + '…';
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** The sender's side: name the conversation the message comes from. */
export function withSenderConversation(label: string | null, body: string): string {
  const name = label === null ? '' : clip(oneLine(label).replace(/[“”]/g, '"'), LABEL_MAX_CHARS);
  return name === '' ? body : `From the conversation “${name}”.\n\n${body}`;
}

/** The receiver's side: the named conversation (if any) and the message. */
export function readPeerBody(body: string): { about: string | null; text: string } {
  const m = HEADER_RE.exec(body);
  return m ? { about: m[1], text: body.slice(m[0].length) } : { about: null, text: body };
}

/** The message as one plain line, markdown marks removed. */
export function peerExcerpt(text: string, max = PEER_LINE_MAX_CHARS): string {
  return clip(oneLine(text.replace(/^\s*(#{1,6}|>|[-*])\s+/gm, '').replace(/\*\*|`/g, '')), max);
}

/** What the request bubble of an automatic turn shows. */
export function peerRequestLine(profile: string, kind: 'opened' | 'further' | 'answer', body: string): string {
  const { about, text } = readPeerBody(body);
  const verb = kind === 'answer' ? 'answered' : 'asks';
  const head = `Your ${profile} assistant${about ? ` (“${about}”)` : ''} ${verb}: `;
  return head + peerExcerpt(text, PEER_LINE_MAX_CHARS - head.length);
}

/** The same bubble for mail from another session of this install. */
export function localRequestLine(body: string): string {
  const head = 'From another conversation: ';
  return head + peerExcerpt(body, PEER_LINE_MAX_CHARS - head.length);
}
