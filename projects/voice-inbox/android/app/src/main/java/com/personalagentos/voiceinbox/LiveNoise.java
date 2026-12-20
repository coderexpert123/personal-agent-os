package com.personalagentos.voiceinbox;

import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * A live mode session as a whole: how loud the place was, whether anything was said, and the last 30 s of sound, which the
 * computer gets only when the session heard nothing. Three tries outside on 19 Dec 2026 sent not one word and left nothing to
 * look at; the operator said yes to keeping that sound on the computer. In memory only: no sound is written on the phone. No
 * Android types: LiveModeTest runs it.
 */
final class LiveNoise {

  static final int KEEP = 30 * LiveVad.RATE;
  /**
   * The room level, on LiveVad's scale, from which his voice starts to get lost. His sentences measure about 1,900 (median of
   * 1,060 on his phone); in the crowd tests, places that measured 300 to 450 here lost a sixth to two in five of the requests.
   */
  static final double LOUD = 300;
  /** This long loud with nothing heard, and the person is told once to hold the phone closer. */
  static final long HINT_MS = 8_000;
  /** A session shorter than this is a switch flipped on and off: its sound is not worth sending. */
  static final int LEAST_SECONDS = 5;

  private final short[] kept = new short[KEEP];
  private int keptAt = 0;
  private boolean keptAll = false;
  private int frames = 0;
  private final int[] rooms = new int[3_600];
  private int seconds = 0;
  private int loudSeconds = 0;
  private int pieces = 0;
  private long quietSince;
  private boolean hinted = false;

  LiveNoise(long now) {
    quietSince = now;
  }

  /** Every frame the microphone gave, with the room's level as LiveVad has it now. */
  void frame(short[] frame, double room) {
    int from = 0;
    while (from < frame.length) {
      int n = Math.min(frame.length - from, KEEP - keptAt);
      System.arraycopy(frame, from, kept, keptAt, n);
      from += n;
      keptAt += n;
      if (keptAt == KEEP) {
        keptAt = 0;
        keptAll = true;
      }
    }
    if (++frames % (LiveVad.RATE / LiveVad.FRAME) != 0) return;
    if (seconds < rooms.length) rooms[seconds] = (int) Math.round(room);
    seconds++;
    if (room >= LOUD) loudSeconds++;
  }

  /** Something said went to the computer. */
  void piece(long now) {
    pieces++;
    quietSince = now;
  }

  /** True once a session: it is loud, nobody is speaking, and nothing was heard for a while. */
  boolean hint(double room, boolean speaking, long now) {
    if (hinted || speaking || room < LOUD || now - quietSince < HINT_MS) return false;
    hinted = true;
    return true;
  }

  /** For the computer's log: seconds listened, pieces sent, the room's median and highest level, seconds it was loud. */
  Map<String, Object> report() {
    Map<String, Object> out = new LinkedHashMap<String, Object>();
    int n = Math.min(seconds, rooms.length);
    int[] sorted = Arrays.copyOf(rooms, n);
    Arrays.sort(sorted);
    out.put("seconds", seconds);
    out.put("pieces", pieces);
    out.put("room", n == 0 ? 0 : sorted[n / 2]);
    out.put("room_most", n == 0 ? 0 : sorted[n - 1]);
    out.put("loud_seconds", loudSeconds);
    out.put("hinted", hinted);
    return out;
  }

  /** The last 30 s of sound, oldest first, when the session heard nothing; else null. */
  short[] unheard() {
    if (pieces > 0 || seconds < LEAST_SECONDS) return null;
    if (!keptAll) return Arrays.copyOf(kept, keptAt);
    short[] out = new short[KEEP];
    System.arraycopy(kept, keptAt, out, 0, KEEP - keptAt);
    System.arraycopy(kept, 0, out, KEEP - keptAt, keptAt);
    return out;
  }
}
