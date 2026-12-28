package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.List;

/**
 * Cuts the microphone's sound into things said (live voice control, 18 Dec 2026).
 * A piece starts when the sound rises clearly above the room and ends at a pause.
 * The room's own level is learned while nobody speaks, so a fan or a street does
 * not count as speech. No Android types: LiveModeTest runs it on made-up sound.
 */
final class LiveVad {

  static final int RATE = 16_000;
  /** 20 ms of sound: what feed() takes at a time. */
  static final int FRAME = 320;
  /** Kept from before the rise, so the first letter is not cut off. */
  static final int BEFORE_FRAMES = 15;
  /** This much quiet ends a piece: long enough for a breath, short enough to feel quick. */
  static final int PAUSE_FRAMES = 40;
  /** Less speech than this is a knock or a cough. */
  static final int LEAST_FRAMES = 10;
  static final int MOST_FRAMES = 15 * 50;
  /** While the talk goes on, what was said so far goes to the listener this often: a request among other people's talk is not kept waiting for a pause. */
  static final int PART_FRAMES = 3 * 50;
  /** Frames above the bar, out of the last START_WINDOW, that start a piece. */
  static final int START_FRAMES = 4;
  static final int START_WINDOW = 6;
  static final double LEAST_LEVEL = 220;
  /**
   * The same for a session "Hey buddy" started: the phone may lie across the room, and the microphone that heard the call does
   * not raise the voice as the one for calls does. The operator's three calls of 28 Dec 2026 measured 60 to 250 in a room of 2 to
   * 25: the phrase was heard, and not one word after it.
   */
  static final double LEAST_FREE = 30;
  /** A session "Hey buddy" started closes after this much quiet, its own answer or theirs being the last word (operator, 28 Dec 2026: "at least a minute"). */
  static final long FREE_IDLE_MS = 60_000;
  /** Somebody who is speaking by then is heard out, though not for ever: it may be a TV. */
  static final long FREE_HEAR_OUT_MS = 20_000;

  static boolean freeOver(long quiet, boolean speaking) {
    return quiet > (speaking ? FREE_IDLE_MS + FREE_HEAR_OUT_MS : FREE_IDLE_MS);
  }

  static final double ABOVE_ROOM = 3.0;
  /**
   * Only the sound above this counts: road, engine and crowd rumble sit below it, the voice mostly above. Tried on recorded
   * streets, a square, a station, a bus, a cafeteria, a restaurant and a meeting room, with his own voice notes and other voices
   * mixed in at the levels his phone reports (19 Dec 2026): with the place a quarter as loud as his voice the whole request was
   * heard 83% of the time instead of 81%, at 40% as loud 61% instead of 54%, and 93% instead of 54% where nothing had taken the
   * rumble out first. Quiet rooms stayed at 99 to 100%. A lower bar in loud places was tried too and dropped: it helped a little
   * at a quarter and lost a fifth of what was said where the place was as loud as him, as the crowd itself started pieces.
   */
  static final double CUT_HZ = 300;
  private static final double[] CUT = cut(CUT_HZ);
  private double x1, x2, y1, y2;

  private final short[][] before = new short[BEFORE_FRAMES][];
  private int beforeAt = 0;
  private final boolean[] recent = new boolean[START_WINDOW];
  private int recentAt = 0;
  private final double least;
  private double room = 80;
  private List<short[]> piece;
  private int loud = 0;
  private int quiet = 0;
  private double loudness = 0;
  private double spoken = 0;
  private static final int LOW_FRAMES = 50;
  private double low = Double.MAX_VALUE;
  private int lowOver = 0;
  private boolean parts = false;
  private boolean goesOn = false;
  private boolean continued = false;

  LiveVad() {
    this(LEAST_LEVEL);
  }

  /** least: no sound below this level is speech, however quiet the room. */
  LiveVad(double least) {
    this.least = least;
  }

  /** Whether long talk goes out in parts. */
  void parts(boolean on) {
    parts = on;
  }

  /** What feed() just gave is a part: more of the same talk follows, and its end always comes out too. */
  boolean goesOn() {
    return goesOn;
  }

  /** A second-order high-pass (b0, b1, b2, a1, a2, divided by a0). */
  private static double[] cut(double hz) {
    double w = 2 * Math.PI * hz / RATE, cos = Math.cos(w), alpha = Math.sin(w) / (2 * Math.sqrt(0.5)), a0 = 1 + alpha;
    return new double[]{(1 + cos) / 2 / a0, -(1 + cos) / a0, (1 + cos) / 2 / a0, -2 * cos / a0, (1 - alpha) / a0};
  }

  /** The frame's level above CUT_HZ: what is compared with the room. The sound itself goes out as it came. */
  private double voiced(short[] frame) {
    double sum = 0;
    for (short s : frame) {
      double y = CUT[0] * s + CUT[1] * x1 + CUT[2] * x2 - CUT[3] * y1 - CUT[4] * y2;
      x2 = x1;
      x1 = s;
      y2 = y1;
      y1 = y;
      sum += y * y;
    }
    return Math.sqrt(sum / Math.max(1, frame.length));
  }

  static double level(short[] frame) {
    double sum = 0;
    for (short s : frame) sum += (double) s * s;
    return Math.sqrt(sum / Math.max(1, frame.length));
  }

  /** How loud the last finished piece was, its pauses left out, and how loud the room is. */
  double spoken() {
    return spoken;
  }

  double room() {
    return room;
  }

  /** Somebody is speaking right now. */
  boolean speaking() {
    return piece != null;
  }

  /** One frame of sound; the finished piece when a pause (or the length limit) ended it, else null. */
  short[] feed(short[] frame) {
    double level = voiced(frame);
    boolean over = level > Math.max(least, room * ABOVE_ROOM);
    goesOn = false;
    if (piece == null) {
      before[beforeAt] = frame;
      beforeAt = (beforeAt + 1) % BEFORE_FRAMES;
      recent[recentAt] = over;
      recentAt = (recentAt + 1) % START_WINDOW;
      if (!over) room += (level - room) * 0.05;
      int hits = 0;
      for (boolean hit : recent) if (hit) hits++;
      if (hits < START_FRAMES) return null;
      piece = new ArrayList<short[]>();
      for (int i = 0; i < BEFORE_FRAMES; i++) {
        short[] old = before[(beforeAt + i) % BEFORE_FRAMES];
        if (old != null) piece.add(old);
      }
      loud = hits;
      loudness = level * hits;
      quiet = 0;
      return null;
    }
    piece.add(frame);
    if (over) {
      loud++;
      loudness += level;
      quiet = 0;
    } else {
      quiet++;
    }
    // A sound that never stops (a machine that just came on) slowly becomes the room. Speech has gaps, so only the quietest moment
    // of each second counts: with all of it the room rose from 100 to 700 in a long sentence, and the softer words after "telling her
    // let's" were cut off (19 Dec 2026).
    low = Math.min(low, level);
    if (++lowOver == LOW_FRAMES) {
      room += (low - room) * 0.1;
      low = Double.MAX_VALUE;
      lowOver = 0;
    }
    if (quiet < PAUSE_FRAMES && piece.size() < (parts ? PART_FRAMES : MOST_FRAMES)) return null;
    List<short[]> ended = piece;
    boolean speech = continued || loud >= LEAST_FRAMES;
    spoken = loudness / Math.max(1, loud);
    if (parts && quiet < PAUSE_FRAMES) {
      piece = new ArrayList<short[]>();
      goesOn = true;
      continued = true;
      return join(ended);
    }
    reset();
    return speech ? join(ended) : null;
  }

  /** Forgets the piece being heard; the room's level stays. */
  void reset() {
    piece = null;
    continued = false;
    loud = 0;
    quiet = 0;
    low = Double.MAX_VALUE;
    lowOver = 0;
    for (int i = 0; i < BEFORE_FRAMES; i++) before[i] = null;
    for (int i = 0; i < START_WINDOW; i++) recent[i] = false;
  }

  private static short[] join(List<short[]> frames) {
    int length = 0;
    for (short[] f : frames) length += f.length;
    short[] all = new short[length];
    int at = 0;
    for (short[] f : frames) {
      System.arraycopy(f, 0, all, at, f.length);
      at += f.length;
    }
    return all;
  }

  /** The sound as a WAV file: 16 kHz, one channel, 16 bit. */
  static byte[] wav(short[] sound) {
    int bytes = sound.length * 2;
    java.nio.ByteBuffer out = java.nio.ByteBuffer.allocate(44 + bytes).order(java.nio.ByteOrder.LITTLE_ENDIAN);
    out.put(new byte[]{'R', 'I', 'F', 'F'}).putInt(36 + bytes).put(new byte[]{'W', 'A', 'V', 'E', 'f', 'm', 't', ' '});
    out.putInt(16).putShort((short) 1).putShort((short) 1).putInt(RATE).putInt(RATE * 2);
    out.putShort((short) 2).putShort((short) 16);
    out.put(new byte[]{'d', 'a', 't', 'a'}).putInt(bytes);
    for (short s : sound) out.putShort(s);
    return out.array();
  }
}
