package com.personalagentos.voiceinbox;

import java.util.List;
import java.util.Random;

/** "Hey buddy": when the recogniser gets sound (WakeGate), when the microphone may be held, and what is read aloud. */
public final class WakeTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    gate();
    mic();
    numbers();
    spoken();
    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static short[] frame(int amplitude) {
    short[] frame = new short[LiveVad.FRAME];
    Random random = new Random(amplitude + 1L);
    for (int i = 0; i < frame.length; i++) frame[i] = (short) (amplitude == 0 ? 0 : random.nextInt(2 * amplitude) - amplitude);
    return frame;
  }

  private static void gate() {
    WakeGate gate = new WakeGate();
    int given = 0;
    for (int i = 0; i < 300; i++) given += gate.feed(frame(0)).size();
    check("a quiet room gives the recogniser nothing", given == 0);

    // The last second before the sound comes with it, oldest first.
    short[] marked = frame(1);
    gate.reset();
    for (int i = 0; i < 100; i++) gate.feed(frame(0));
    gate.feed(marked);
    for (int i = 0; i < WakeGate.KEPT_FRAMES - 1; i++) gate.feed(frame(0));
    short[] loud = frame(3000);
    List<short[]> out = gate.feed(loud);
    check("one second is kept and handed over", out.size() == WakeGate.KEPT_FRAMES + 1);
    check("in order, the sound last", out.get(0) == marked && out.get(out.size() - 1) == loud);
    check("then frame by frame", gate.feed(frame(3000)).size() == 1);

    // Pauses shorter than 2 s are decoded as they come.
    for (int i = 1; i < WakeGate.QUIET_FRAMES; i++) {
      if (gate.feed(frame(0)).size() != 1) {
        check("a pause under 2 s is decoded, at frame " + i, false);
        return;
      }
    }
    check("a pause under 2 s is decoded", true);
    check("after 2 s of quiet it stops", gate.feed(frame(0)).isEmpty());
    check("and starts again with sound", gate.feed(frame(3000)).size() == 2);
  }

  private static void mic() {
    check("nothing stored: on", WakeGate.mode(null).equals("on"));
    check("switched off stays off", WakeGate.mode("off").equals("off"));
    check("switched on is on", WakeGate.mode("on").equals("on"));
    check("the old car choice counts as on", WakeGate.mode("car").equals("on"));
    check("on: held", WakeGate.whyNot("on", false, false, false, false).isEmpty());
    check("off: not", !WakeGate.whyNot("off", false, false, false, false).isEmpty());
    check("live mode on: not", !WakeGate.whyNot("on", true, false, false, false).isEmpty());
    check("a call: not", !WakeGate.whyNot("on", false, true, false, false).isEmpty());
    check("dictation: not", !WakeGate.whyNot("on", false, false, true, false).isEmpty());
    check("another app records: not", !WakeGate.whyNot("on", false, false, false, true).isEmpty());
  }

  private static void numbers() {
    LiveTurn first = new LiveTurn();
    first.heard(0);
    first.heard(1);
    LiveTurn next = new LiveTurn();
    next.after(first.last());
    int[] piece = next.heard(2);
    check("a talk that goes on counts on", piece[0] == 3 && piece[1] == 3);
  }

  private static void spoken() {
    check("markdown and links are not spelled out", LiveText.spoken("**Done**: see [the mail](https://example.com/a?b=1).\n- one\n- two")
        .equals("Done: see the mail. one two"));
    check("a bare link is named", LiveText.spoken("It is at https://example.com/x.").equals("It is at a link."));
    check("plain words stay", LiveText.spoken("It's 5-10 minutes, about 250 rupees.").equals("It's 5-10 minutes, about 250 rupees."));
    check("nothing is nothing", LiveText.spoken(null).isEmpty() && LiveText.spoken(" ** ").isEmpty());
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
