package com.personalagentos.voiceinbox;

import java.util.Map;

/**
 * When to act on what was heard (live voice control, 18 Dec 2026). People pause one to three seconds inside
 * one request, so it comes in pieces, and each used to be acted on alone: "it breaks it into parts and it
 * mangles it completely" (operator). Every piece has a number and goes out with the number of the first one
 * nothing was done about yet, and the server answers them all as one. Only the answer to the newest piece
 * counts, and it waits until the person has been quiet for as long as the server says. No Android types:
 * LiveModeTest runs it.
 */
final class LiveTurn {

  /** LiveVad ends a piece after this much quiet, so that much has passed already. */
  static final long CUT_MS = LiveVad.PAUSE_FRAMES * 20L;
  /** Talk that never stops (a TV in the room) is not waited for any longer than this. */
  static final long MOST_MS = 45_000;

  private int seq = 0;
  /** The first piece nothing was done about yet; 0 when all is settled. */
  private int since = 0;
  private long first;
  private long ended;
  private Map<String, Object> reply;

  /** A piece of speech ended: its number, and that of the first one it belongs to. */
  synchronized int[] heard(long now) {
    seq++;
    if (since == 0) {
      since = seq;
      first = now;
    }
    ended = now;
    reply = null;
    return new int[]{seq, since};
  }

  /** The answer to this piece came. False when more was said since: the next answer is to all of it. */
  synchronized boolean answered(int piece, Map<String, Object> answer) {
    if (piece != seq) return false;
    reply = answer;
    return true;
  }

  /** The answer to act on now, given once; null while there is none, or while the person may go on. */
  synchronized Map<String, Object> due(boolean speaking, long now) {
    if (reply == null) return null;
    Object wait = reply.get("quiet");
    long quiet = wait instanceof Number ? ((Number) wait).longValue() : 0;
    // Without a wait it is plain or stops something: done at once, also over the next words.
    if (quiet > 0 && ((speaking && now - first < MOST_MS) || now - ended < quiet - CUT_MS)) return null;
    Map<String, Object> out = reply;
    reply = null;
    since = 0;
    return out;
  }

  /** Nothing was said after this piece. */
  synchronized boolean newest(int piece) {
    return piece == seq;
  }

  /** Something was heard and nothing was done about it yet. */
  synchronized boolean open() {
    return since != 0;
  }
}
