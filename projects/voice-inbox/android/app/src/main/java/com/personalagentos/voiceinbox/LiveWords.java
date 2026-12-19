package com.personalagentos.voiceinbox;

import java.util.ArrayDeque;

/**
 * Which line live voice control has on the screen, and until when (operator, 18 Dec 2026:
 * "it should go immediately after coming ... so the focus remains on the screen, this is
 * just like running commentary"). A line stays as long as it takes to read and no longer;
 * a newer one takes its place, but not before it could be seen. No Android types (LiveModeTest).
 */
final class LiveWords {

  /** With another line waiting, a line gives way after this. */
  static final long LEAST_MS = 1000;
  private static final long MOST_MS = 6000;
  /** More than this many waiting lines, and the oldest is old news. */
  private static final int WAITING = 2;

  private final ArrayDeque<String> next = new ArrayDeque<String>();
  private String line = "";
  private String question = "";
  private long since;
  private long until;
  /** Something is being worked on: without a line or a question, dots say so (operator, 19 Dec 2026: "like dot dot dot"). */
  private boolean busy;
  private static final long DOT_MS = 500;
  private static final String[] DOTS = {"\u2022", "\u2022 \u2022", "\u2022 \u2022 \u2022"};

  static long readingTime(String text) {
    return Math.max(1500, Math.min(MOST_MS, 800 + 35L * text.length()));
  }

  void say(String text, long now) {
    at(now);
    if (text.isEmpty() || text.equals(!next.isEmpty() ? next.peekLast() : line.isEmpty() ? question : line)) return;
    if (line.isEmpty()) {
      put(text, now, now + readingTime(text));
      return;
    }
    if (next.size() >= WAITING) next.removeFirst();
    next.addLast(text);
  }

  /** A question: it shows at once and stays until clear(). Another line takes its place for a moment only. */
  void ask(String text) {
    clear();
    question = text;
  }

  void clear() {
    next.clear();
    line = "";
    question = "";
  }

  void busy(boolean now) {
    busy = now;
  }

  /** The line to show now; "" for none. */
  String at(long now) {
    while (!next.isEmpty() && (line.isEmpty() || now - since >= LEAST_MS)) {
      String text = next.removeFirst();
      long from = line.isEmpty() ? now : Math.min(now, since + LEAST_MS);
      put(text, from, from + readingTime(text));
    }
    if (now >= until) line = "";
    return !line.isEmpty() ? line : !question.isEmpty() || !busy ? question : DOTS[(int) (now / DOT_MS % DOTS.length)];
  }

  /** How long until at() answers something else; -1 when nothing will change by itself. */
  long changesIn(long now) {
    at(now);
    if (line.isEmpty()) return busy && question.isEmpty() ? DOT_MS - now % DOT_MS : -1;
    return Math.max(1, (next.isEmpty() ? until : since + LEAST_MS) - now);
  }

  private void put(String text, long from, long to) {
    line = text;
    since = from;
    until = to;
  }
}
