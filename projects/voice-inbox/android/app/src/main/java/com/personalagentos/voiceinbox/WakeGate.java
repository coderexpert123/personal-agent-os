package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Saves battery while waiting for "Hey buddy": the recogniser is not run while the last 2 s were quiet. The last
 * second is kept and handed over first when sound returns, so the start of the phrase is never lost. It also says
 * whether the wake phrase is switched on and when the microphone may be held at all. No Android types (WakeTest).
 */
final class WakeGate {

  /** 2 s of 20 ms frames without sound, and decoding stops. */
  static final int QUIET_FRAMES = 100;
  /** 1 s kept while it is stopped. */
  static final int KEPT_FRAMES = 50;
  /** A frame this loud (RMS) is sound. Low on purpose: skipping a quiet "hey" costs more than a little battery. */
  static final double SOUND_LEVEL = 100;

  private final ArrayList<short[]> kept = new ArrayList<short[]>();
  /** Frames since the last sound; at the start nothing has been heard. */
  private int quiet = QUIET_FRAMES;

  /** The frames the recogniser gets now: none while quiet, the kept second with the first sound after it. */
  List<short[]> feed(short[] frame) {
    if (LiveVad.level(frame) >= SOUND_LEVEL) quiet = 0;
    else if (quiet < QUIET_FRAMES) quiet++;
    if (quiet >= QUIET_FRAMES) {
      kept.add(frame);
      if (kept.size() > KEPT_FRAMES) kept.remove(0);
      return Collections.emptyList();
    }
    if (kept.isEmpty()) return Collections.singletonList(frame);
    List<short[]> out = new ArrayList<short[]>(kept);
    out.add(frame);
    kept.clear();
    return out;
  }

  void reset() {
    kept.clear();
    quiet = QUIET_FRAMES;
  }

  /** The setting as it counts: on unless switched off (operator, 28 Dec 2026: "hey buddy should be there always"). */
  static String mode(String stored) {
    return "off".equals(stored) ? "off" : "on";
  }

  /**
   * Whether the microphone may be held: it is switched on; live mode is off; no call; no dictation of ours; and no other
   * app records. "" when it may, else why not.
   */
  static String whyNot(String mode, boolean live, boolean call, boolean dictating, boolean othersRecord) {
    if (!"on".equals(mode)) return "off";
    if (live) return "live mode is on";
    if (call) return "a call";
    if (dictating) return "dictation";
    if (othersRecord) return "another app records";
    return "";
  }
}
