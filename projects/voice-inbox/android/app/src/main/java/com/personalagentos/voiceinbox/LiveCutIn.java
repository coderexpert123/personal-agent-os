package com.personalagentos.voiceinbox;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Whether somebody speaks while the phone reads aloud (operator, 31 Dec 2026: "I can talk and you can respond and all that").
 * It gets every frame of the call microphone, which takes most of the phone's own sound out, and how loud the voice is at that
 * moment. How much of the voice still comes through is learned while it speaks, and only sound clearly above that, above the room
 * and above a least level counts. First the voice goes low, then it stops, and the words go to the listener like any others.
 *
 * What must never happen: the phone taking its own words for the person's. So the bar follows what comes through, a piece that
 * repeats what was just read aloud is dropped (echo), and after two of those nothing cuts in any more in this session.
 * No Android types: LiveCutInTest runs it on made-up sound.
 */
final class LiveCutIn {

  static final int NOTHING = 0, LOW = 1, CUT = 2, BACK = 3;
  /** The voice while it is only likely that somebody speaks. */
  static final float LOW_VOLUME = 0.25f;

  /** No sound below this is speech over the voice. */
  static final double LEAST = 60;
  /** So many times what comes through of the voice; more for the phone's own engine, whose loudness nobody tells. */
  static final double ABOVE_ECHO = 2.5, ABOVE_ECHO_BLIND = 4;
  /** What comes through before it is known: the share of the voice's level. */
  static final double FIRST_LEAK = 0.04;
  /** The level the phone's own engine is taken to speak at. */
  static final double NOMINAL = 3_000;
  /** The voice is really heard from here up; between two sentences it is not. */
  static final double AUDIBLE = 300;
  /** The microphone needs a moment to learn the voice: nothing counts in the first 0.3 s it is heard. */
  static final int DEAF_FRAMES = 15;
  private static final int LEARN = 100, LEARN_FROM = 25;
  private static final double SHARE = 0.7;
  private static final int LOW_OF = 8, LOW_HITS = 5, CUT_OF = 20, CUT_HITS = 12, BACK_FRAMES = 15;
  /** Kept from before the cut, so the first word is not lost. */
  static final int KEEP = 40;
  /** So many times in one reply it may stop for talk that is not for it, and so many times in a session for its own echo. */
  static final int WRONG_MOST = 2, ECHO_MOST = 2;
  /** An echo ends with the voice; a person goes on. */
  static final long TAIL_MS = 300;

  private final LiveHighPass sound = new LiveHighPass(LiveVad.CUT_HZ);
  private double least = LEAST;
  /** Off until the server says otherwise: an old one would take a "stop" over the voice for a stop of its work. */
  private boolean on;

  private final ArrayDeque<short[]> frames = new ArrayDeque<short[]>();
  private final boolean[] over = new boolean[CUT_OF];
  private final double[] levels = new double[CUT_OF];
  private int at;
  private final double[] shares = new double[LEARN];
  private int learned;
  private boolean low;
  private int quiet, spoken;
  /** Talk that was not for the phone lifts the bar for the rest of the reply; an echo lifts what is expected to come through, for good. */
  private double lifted, echoed;
  private int wrong;
  private int hits;
  private double level, played;

  private long heard;
  private double most;
  private int lows, cuts, mine, others, echoes;

  /** The cut_in of the server's ready answer, {on, least}; null when it has none. */
  synchronized void settings(Map<?, ?> given) {
    on = given != null && !Boolean.FALSE.equals(given.get("on"));
    if (given == null) return;
    if (given.get("least") instanceof Number) least = Math.max(20, Math.min(2_000, ((Number) given.get("least")).doubleValue()));
  }

  /** The voice starts to read something aloud. */
  synchronized void reply() {
    lifted = 0;
    wrong = 0;
    spoken = 0;
    low = false;
    quiet = 0;
    Arrays.fill(over, false);
  }

  /** The share of the voice that comes through the microphone. */
  synchronized double leak() {
    double share = FIRST_LEAK;
    int n = Math.min(learned, LEARN);
    if (n >= LEARN_FROM) {
      double[] sorted = Arrays.copyOf(shares, n);
      Arrays.sort(sorted);
      share = sorted[(int) (SHARE * (n - 1))];
    }
    return Math.max(share, echoed);
  }

  private double bar(double loud, double room) {
    double echo = leak() * (loud < 0 ? NOMINAL * ABOVE_ECHO_BLIND : loud * ABOVE_ECHO);
    return Math.max(Math.max(least, lifted), Math.max(room * LiveVad.ABOVE_ROOM, echo));
  }

  private int over(int last) {
    int n = 0;
    for (int i = 0; i < last; i++) if (over[(at - i + CUT_OF) % CUT_OF]) n++;
    return n;
  }

  /**
   * One frame while the voice is on. loud: how loud the voice is around now, below 0 when nobody can tell (the phone's own engine).
   * may: whether somebody may cut in at this moment; it goes on learning when not.
   */
  synchronized int hears(short[] frame, double loud, double room, boolean may) {
    double now = sound.level(frame), voice = loud < 0 ? NOMINAL : loud;
    boolean audible = voice > AUDIBLE;
    frames.addLast(frame);
    if (frames.size() > KEEP) frames.removeFirst();
    boolean above = now > bar(loud, room);
    if (audible) {
      spoken++;
      heard++;
      most = Math.max(most, now);
      if (!low) shares[learned++ % LEARN] = now / voice;
    }
    // Before anything is learned it stays deaf until enough is: once it went LOW nothing more was learned, the guess stayed, and
    // an echo above the guess stopped the voice with nobody speaking (emulator, 31 Dec 2026).
    boolean deaf = audible && (spoken <= DEAF_FRAMES || learned < LEARN_FROM);
    at = (at + 1) % CUT_OF;
    over[at] = above && !deaf;
    levels[at] = now;
    quiet = above ? 0 : quiet + 1;
    if (!may || !on || deaf || wrong >= WRONG_MOST || echoes >= ECHO_MOST) return loudAgain();
    if (over(CUT_OF) >= CUT_HITS) {
      cut(voice);
      return CUT;
    }
    if (!low && over(LOW_OF) >= LOW_HITS) {
      low = true;
      lows++;
      return LOW;
    }
    return quiet >= BACK_FRAMES ? loudAgain() : NOTHING;
  }

  private int loudAgain() {
    if (!low) return NOTHING;
    low = false;
    return BACK;
  }

  private void cut(double voice) {
    hits = 0;
    level = 0;
    for (int i = 0; i < CUT_OF; i++) {
      if (!over[i]) continue;
      hits++;
      level += levels[i];
    }
    level /= hits;
    played = Math.max(voice, AUDIBLE);
    // What the person said is no echo to learn from.
    double share = Math.min(leak(), FIRST_LEAK);
    for (int i = 1; i <= Math.min(CUT_OF, learned); i++) shares[(learned - i) % LEARN] = share;
    Arrays.fill(over, false);
    low = false;
    cuts++;
  }

  /** The sound of the cut, from before its first word: the start of the piece. */
  synchronized List<short[]> frames() {
    return new ArrayList<short[]>(frames);
  }

  /** How many of those frames were loud, and how loud. */
  synchronized int hits() {
    return hits;
  }

  synchronized double level() {
    return level;
  }

  /** It was for the phone. */
  synchronized void mine() {
    mine++;
    wrong = 0;
  }

  /** It was not: other people, a cough. For the rest of this reply it takes more. */
  synchronized void notMine() {
    others++;
    wrong++;
    lifted = Math.max(lifted, level * 1.5);
  }

  /** It was the voice itself. */
  synchronized void echo() {
    echoes++;
    wrong++;
    echoed = Math.max(echoed, level / played * 1.5);
  }

  /** For the server's log: how much of the voice comes through on this phone, and how often somebody cut in. */
  synchronized Map<String, Object> report() {
    Map<String, Object> out = new LinkedHashMap<String, Object>();
    out.put("on", on);
    out.put("seconds", heard / 50);
    out.put("through", Math.round(leak() * 1_000));
    out.put("most", Math.round(most));
    out.put("lows", lows);
    out.put("cuts", cuts);
    out.put("mine", mine);
    out.put("others", others);
    out.put("echoes", echoes);
    return out;
  }

  // --- Its own words --------------------------------------------------------------------------

  /**
   * A reading of an echo is not exact. A sound that ends within TAIL_MS of the voice stopping is an echo almost by itself (a
   * person who cuts in is still speaking then), so more than half of the words is enough there (NEARLY).
   */
  private static final double NEARLY = 0.5, ALL = 0.85;

  /**
   * Whether what was heard is only what the phone had just read aloud. after: how long the sound went on after the voice stopped.
   * Three words or more that are all its own are never taken for the person's, whenever they ended: it reads out pages and
   * messages, and nothing in them may become a request. "Open the second one" over a list has a word of the person's own.
   */
  static boolean echo(String heard, String said, long after) {
    String[] a = words(heard), b = words(said);
    if (a.length == 0 || b.length == 0) return false;
    int best = 0, window = a.length + Math.max(1, a.length / 3);
    for (int from = 0; from < b.length; from++) best = Math.max(best, common(a, b, from, Math.min(b.length, from + window)));
    double share = best / (double) a.length;
    return after <= TAIL_MS && share > NEARLY || a.length >= 3 && share >= ALL;
  }

  private static String[] words(String text) {
    String plain = text == null ? "" : text.toLowerCase(Locale.ROOT).replaceAll("['\u2019]", "").replaceAll("[^\\p{L}\\p{M}\\p{N}]+", " ").trim();
    return plain.isEmpty() ? new String[0] : plain.split(" ");
  }

  /** The longest run of words of a, in order, that b has between from and to. */
  private static int common(String[] a, String[] b, int from, int to) {
    int[] row = new int[to - from + 1];
    for (String word : a) {
      int before = 0;
      for (int i = 1; i < row.length; i++) {
        int was = row[i];
        row[i] = word.equals(b[from + i - 1]) ? before + 1 : Math.max(row[i], row[i - 1]);
        before = was;
      }
    }
    return row[row.length - 1];
  }
}
