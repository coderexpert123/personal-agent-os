package com.personalagentos.voiceinbox;

import java.util.Arrays;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;

/**
 * Talking over the voice (LiveCutIn) on made-up sound. What must not happen: the phone takes its own words for the person's;
 * somebody who speaks over it is not heard; a knock stops it; it goes on cutting in after talk that was not for it.
 */
public final class LiveCutInTest {

  private static int failures = 0;
  private static int checks = 0;

  private static final int SEEDS = 20;
  private static final double VOICE = 3_500, ROOM = 8;
  /** The voice comes back through the microphone this many frames after it left. */
  private static final int DELAY = 6;
  private static final int REPLY = 20 * 50;

  /**
   * The made-up sound is drawn from a bank of noise frames of level 1, made once: scaled and added, it is white noise of a
   * wanted level, at a fraction of the cost of drawing every sample anew (minutes before, under one now).
   */
  private static final double[][] BANK = bank();

  public static void main(String[] args) {
    alone();
    fromTheStart();
    jump();
    person();
    knock();
    ownEngine();
    notForIt();
    mayNot();
    server();
    piece();
    loudness();
    echoes();
    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  // --- Made-up sound ----------------------------------------------------------------------------

  private static double[][] bank() {
    Random random = new Random(1);
    double[][] bank = new double[4_096][LiveVad.FRAME];
    for (double[] frame : bank) {
      double sum = 0;
      for (int i = 0; i < frame.length; i++) {
        frame[i] = random.nextGaussian();
        sum += frame[i] * frame[i];
      }
      double scale = 1 / Math.sqrt(sum / frame.length);
      for (int i = 0; i < frame.length; i++) frame[i] *= scale;
    }
    return bank;
  }

  private static double[] unit(Random random) {
    return BANK[random.nextInt(BANK.length)];
  }

  /** White noise of this level. */
  private static short[] noise(Random random, double level) {
    double[] unit = unit(random);
    short[] out = new short[LiveVad.FRAME];
    for (int i = 0; i < unit.length; i++) out[i] = clip(unit[i] * level);
    return out;
  }

  private static short clip(double s) {
    return (short) Math.max(-32768, Math.min(32767, Math.round(s)));
  }

  /** Speech, frame by frame: syllables of 120-200 ms, gaps of 40-80 ms, a sentence gap of 400 ms every 2 to 4 s. */
  private static final class Speech {
    private final Random random;
    private final double level;
    private int left, sentence;
    private boolean syllable;
    private double now;

    Speech(Random random, double level) {
      this.random = random;
      this.level = level;
      sentence = 100 + random.nextInt(101);
    }

    double next() {
      if (left == 0) {
        if (sentence <= 0) {
          left = 20;
          now = 0;
          syllable = false;
          sentence = 100 + random.nextInt(101);
        } else if (syllable) {
          left = 2 + random.nextInt(3);
          now = 0.1 * level;
          syllable = false;
        } else {
          left = 6 + random.nextInt(5);
          now = (0.6 + 0.8 * random.nextDouble()) * level;
          syllable = true;
        }
      }
      left--;
      sentence--;
      return now;
    }
  }

  /** The phone reading aloud, and what its call microphone hears of that, of the room and of a person. */
  private static final class Scene {
    final Random random;
    private final Speech voice;
    /** The levels of the voice's last frames, the newest first. */
    private final double[] sent = new double[15];
    private Speech person;
    /** How loud the voice is around now, as LiveLoudness gives it. */
    double loud;
    /** A knock of this many frames is still to come. */
    int knock;
    /** The echo stays at the loudest moment's level instead of following the sound: a room that rings. */
    boolean ringing;
    private final double[] louds = new double[DELAY + 1];

    Scene(long seed, double voiceLevel) {
      random = new Random(seed);
      voice = new Speech(random, voiceLevel);
    }

    void person(double level) {
      person = level > 0 ? new Speech(random, level) : null;
    }

    short[] frame(double leak) {
      System.arraycopy(sent, 0, sent, 1, sent.length - 1);
      sent[0] = voice.next();
      loud = 0;
      for (double level : sent) loud = Math.max(loud, level);
      double[] room = unit(random), echo = unit(random), other = unit(random);
      System.arraycopy(louds, 0, louds, 1, louds.length - 1);
      louds[0] = loud;
      double through = leak * (ringing ? louds[DELAY] : sent[DELAY]);
      double said = 0;
      if (person != null) said = person.next() * (loud > LiveCutIn.AUDIBLE ? 0.5 : 1);
      if (knock > 0) {
        knock--;
        said = 3_000;
      }
      short[] mic = new short[LiveVad.FRAME];
      for (int i = 0; i < mic.length; i++) mic[i] = clip(ROOM * room[i] + through * echo[i] + said * other[i]);
      return mic;
    }
  }

  private static int hears(LiveCutIn cut, Scene scene, double leak) {
    short[] frame = scene.frame(leak);
    return cut.hears(frame, scene.loud, ROOM, true);
  }

  /** So many frames; how many of them until the CUT, or -1. */
  private static int untilCut(LiveCutIn cut, Scene scene, double leak, int frames) {
    for (int i = 0; i < frames; i++) if (hears(cut, scene, leak) == LiveCutIn.CUT) return i;
    return -1;
  }

  // --- The cases --------------------------------------------------------------------------------

  private static void alone() {
    for (double leak : new double[]{0, 0.01, 0.03, 0.05, 0.1}) {
      int cuts = 0, lows = 0;
      for (int seed = 0; seed < SEEDS; seed++) {
        Scene scene = new Scene(1_000 + seed, VOICE);
        LiveCutIn cut = ready();
        for (int i = 0; i < 10 * 60 * 50; i++) {
          if (i % REPLY == 0) cut.reply();
          int heard = hears(cut, scene, leak);
          if (heard == LiveCutIn.CUT) cuts++;
          if (heard == LiveCutIn.LOW) lows++;
        }
      }
      System.out.println("1. nobody speaks, leak " + leak + ": " + cuts + " CUT, " + lows + " LOW in " + SEEDS + " x 10 min");
      check("nobody speaks, leak " + leak + ": no CUT", cuts == 0);
    }
  }

  /** Loud from the first word, before anything is learned: hearing LOW must not end the learning (emulator, 31 Dec 2026). */
  private static void fromTheStart() {
    int cuts = 0;
    for (int seed = 0; seed < SEEDS; seed++) {
      Scene scene = new Scene(1_500 + seed, VOICE);
      scene.ringing = true;
      LiveCutIn cut = ready();
      cut.reply();
      for (int i = 0; i < REPLY; i++) if (hears(cut, scene, 0.15) == LiveCutIn.CUT) cuts++;
    }
    System.out.println("1b. a ringing echo of 0.15 from the first word: " + cuts + " CUT in " + SEEDS + " first replies");
    check("nobody speaks, ringing echo from the first word: no CUT", cuts == 0);
  }

  private static void jump() {
    int cuts = 0, most = 0, after = 0, forced = 0;
    for (int seed = 0; seed < SEEDS; seed++) {
      Scene scene = new Scene(2_000 + seed, VOICE);
      LiveCutIn cut = ready();
      int echoes = 0;
      for (int reply = 0; reply < 10; reply++) {
        cut.reply();
        int here = 0;
        for (int i = 0; i < REPLY; i++) {
          if (hears(cut, scene, i < 3 * 50 ? 0 : 0.1) != LiveCutIn.CUT) continue;
          cuts++;
          here++;
          if (echoes >= 2) after++;
          cut.echo();
          echoes++;
        }
        most = Math.max(most, here);
      }
      // Where the jump did not make two echoes, somebody loud makes the cuts: after two echoes never another.
      for (int i = 0; i < 10 && echoes < 2; i++) {
        cut.reply();
        scene.person(20_000);
        if (untilCut(cut, scene, 0, 500) >= 0) {
          cut.echo();
          echoes++;
          forced++;
        }
        scene.person(0);
      }
      check("two echoes reached", echoes >= 2);
      cut.reply();
      untilCut(cut, scene, 0, 150);
      scene.person(20_000);
      if (untilCut(cut, scene, 0.1, 500) >= 0) after++;
    }
    System.out.println("2. leak jumps 0 -> 0.1: " + cuts + " CUT in " + SEEDS + " x 10 replies, at most " + most
        + " in a reply, " + forced + " forced, " + after + " after two echoes");
    check("at most one CUT in a reply", most <= 1);
    check("none after two echoes", after == 0);
  }

  private static void person() {
    int tries = 0, inTime = 0;
    for (double level : new double[]{800, 1_500}) {
      for (double leak : new double[]{0, 0.01, 0.03, 0.05}) {
        if (level == 800 && leak > 0.03) continue;
        for (int start : new int[]{75, 150, 250}) {
          int ok = 0, early = 0, late = 0;
          List<Integer> times = new ArrayList<Integer>();
          for (int seed = 0; seed < SEEDS; seed++) {
            Scene scene = new Scene(3_000 + seed, VOICE);
            LiveCutIn cut = ready();
            cut.reply();
            if (untilCut(cut, scene, leak, start) >= 0) {
              early++;
              continue;
            }
            scene.person(level);
            int at = untilCut(cut, scene, leak, 2 * 50);
            if (at < 0) continue;
            // From the start of the first loud frame to the end of the one that cut.
            int ms = (at + 1) * 20;
            times.add(ms);
            if (ms <= 600) ok++;
            else late++;
          }
          int[] sorted = new int[times.size()];
          for (int i = 0; i < sorted.length; i++) sorted[i] = times.get(i);
          Arrays.sort(sorted);
          String median = sorted.length == 0 ? "-" : String.valueOf((sorted[(sorted.length - 1) / 2] + sorted[sorted.length / 2]) / 2);
          String name = "person " + (int) level + " at " + (start / 50.0) + " s, leak " + leak;
          System.out.println("3. " + name + ": " + ok + "/" + SEEDS + " within 600 ms, median " + median + " ms, "
              + late + " later, " + (SEEDS - ok - late - early) + " never, " + early + " before they spoke");
          tries += SEEDS;
          inTime += ok;
          if (leak <= 0.01) {
            check(name + ": CUT within 600 ms in 95%", ok * 100 >= 95 * SEEDS);
          } else {
            check(name + ": median at most 400 ms", sorted.length > 0 && (sorted[(sorted.length - 1) / 2] + sorted[sorted.length / 2]) / 2 <= 400);
            check(name + ": never a CUT before they spoke", early == 0);
          }
        }
      }
    }
    System.out.println("3. all together: " + inTime + "/" + tries + " within 600 ms");
    check("a person is heard within 600 ms in 95% of all tries", inTime * 100 >= 95 * tries);
  }

  private static void knock() {
    int cuts = 0;
    for (double leak : new double[]{0, 0.01, 0.03}) {
      for (int seed = 0; seed < SEEDS; seed++) {
        Scene scene = new Scene(4_000 + seed, VOICE);
        LiveCutIn cut = ready();
        cut.reply();
        untilCut(cut, scene, leak, 150);
        scene.knock = 4;
        if (untilCut(cut, scene, leak, 100) >= 0) cuts++;
      }
    }
    System.out.println("4. knock of 80 ms at 3000: " + cuts + " CUT in " + (3 * SEEDS) + " tries");
    check("a knock does not cut", cuts == 0);
  }

  private static void ownEngine() {
    for (double leak : new double[]{0, 0.01, 0.03}) {
      int cuts = 0, lows = 0;
      for (int seed = 0; seed < SEEDS; seed++) {
        Scene scene = new Scene(5_000 + seed, 3_000);
        LiveCutIn cut = ready();
        for (int i = 0; i < 5 * 60 * 50; i++) {
          if (i % REPLY == 0) cut.reply();
          int heard = cut.hears(scene.frame(leak), -1, ROOM, true);
          if (heard == LiveCutIn.CUT) cuts++;
          if (heard == LiveCutIn.LOW) lows++;
        }
      }
      System.out.println("5. own engine, leak " + leak + ": " + cuts + " CUT, " + lows + " LOW in " + SEEDS + " x 5 min");
      check("own engine, leak " + leak + ": no CUT", cuts == 0);
    }
  }

  /** How often the same talk cuts a second time is a rate of about one in ten: 20 tries cannot judge it against 20%. */
  private static final int REPEATS = 200;

  private static void notForIt() {
    int first = 0, again = 0, second = 0, third = 0, next = 0;
    for (int seed = 0; seed < REPEATS; seed++) {
      // Once: the same talk at the same level does not cut again in that reply.
      Scene scene = new Scene(6_000 + seed, VOICE);
      LiveCutIn cut = ready();
      cut.reply();
      untilCut(cut, scene, 0.01, 150);
      scene.person(800);
      if (untilCut(cut, scene, 0.01, 100) >= 0) {
        first++;
        cut.notMine();
        if (untilCut(cut, scene, 0.01, 500) >= 0) again++;
      }
    }
    for (int seed = 0; seed < SEEDS; seed++) {
      // Twice: nothing cuts for the rest of the reply, and in the next one somebody can.
      Scene scene = new Scene(6_500 + seed, VOICE);
      LiveCutIn cut = ready();
      cut.reply();
      untilCut(cut, scene, 0.01, 150);
      scene.person(800);
      if (untilCut(cut, scene, 0.01, 100) < 0) continue;
      cut.notMine();
      scene.person(5_000);
      if (untilCut(cut, scene, 0.01, 200) < 0) continue;
      second++;
      cut.notMine();
      scene.person(20_000);
      if (untilCut(cut, scene, 0.01, 500) >= 0) third++;
      scene.person(0);
      cut.reply();
      untilCut(cut, scene, 0.01, 150);
      scene.person(1_500);
      if (untilCut(cut, scene, 0.01, 100) >= 0) next++;
    }
    System.out.println("6. not for it: " + first + "/" + REPEATS + " cut once, " + again + " cut again by the same talk; " + second + "/" + SEEDS
        + " cut twice, " + third + " a third time, " + next + " in the next reply");
    check("the talk cuts once", first == REPEATS);
    check("the same talk cuts again in at most 20%", again * 100 <= 20 * REPEATS);
    check("two cuts that were not for it", second == SEEDS);
    check("no third cut in that reply", third == 0);
    check("in the next reply somebody cuts in again", next == second);
  }

  private static void mayNot() {
    Map<String, Object> off = new HashMap<String, Object>();
    off.put("on", false);
    for (int way = 0; way < 2; way++) {
      int lowFirst = 0, back = 0, more = 0;
      for (int seed = 0; seed < SEEDS; seed++) {
        Scene scene = new Scene(7_000 + seed, VOICE);
        LiveCutIn cut = ready();
        cut.reply();
        untilCut(cut, scene, 0.01, 150);
        scene.person(1_500);
        boolean low = false;
        for (int i = 0; i < 100 && !low; i++) low = hears(cut, scene, 0.01) == LiveCutIn.LOW;
        if (low) lowFirst++;
        if (way == 1) cut.settings(off);
        short[] frame = scene.frame(0.01);
        if (cut.hears(frame, scene.loud, ROOM, way == 1) == LiveCutIn.BACK) back++;
        for (int i = 0; i < 500; i++) {
          frame = scene.frame(0.01);
          if (cut.hears(frame, scene.loud, ROOM, way == 1) != LiveCutIn.NOTHING) more++;
        }
      }
      String name = way == 0 ? "may = false" : "settings on:false";
      System.out.println("7. " + name + ": " + lowFirst + "/" + SEEDS + " LOW before, " + back + " BACK, " + more + " answers after");
      check(name + ": the LOW before is answered with BACK", lowFirst == SEEDS && back == SEEDS);
      check(name + ": never CUT or LOW", more == 0);
    }
  }

  /** As after the ready answer of a server that knows about cutting in. */
  private static LiveCutIn ready() {
    LiveCutIn cut = new LiveCutIn();
    cut.settings(new HashMap<String, Object>());
    return cut;
  }

  /** Whether somebody loud, after what the server answered, is heard at all. */
  private static boolean cutsAfter(LiveCutIn cut) {
    Scene scene = new Scene(7_500, VOICE);
    cut.reply();
    untilCut(cut, scene, 0.01, 150);
    scene.person(1_500);
    for (int i = 0; i < 100; i++) if (hears(cut, scene, 0.01) != LiveCutIn.NOTHING) return true;
    return false;
  }

  private static void server() {
    check("no answer yet: off", !cutsAfter(new LiveCutIn()));
    LiveCutIn old = new LiveCutIn();
    old.settings(null);
    check("an answer without cut_in: off", !cutsAfter(old));
    check("cut_in without on: on", cutsAfter(ready()));
    Map<String, Object> said = new HashMap<String, Object>();
    said.put("on", true);
    LiveCutIn on = new LiveCutIn();
    on.settings(said);
    check("cut_in on: on", cutsAfter(on));
    LiveCutIn gone = ready();
    gone.settings(null);
    check("an old server after a new one: off", !cutsAfter(gone));
    said.put("on", false);
    LiveCutIn off = ready();
    off.settings(said);
    check("cut_in not on: off", !cutsAfter(off));
    System.out.println("11. only what the server says switches cutting in on");
  }

  private static void piece() {
    int cuts = 0, kept = 0, hits = 0, out = 0;
    for (int seed = 0; seed < SEEDS; seed++) {
      Scene scene = new Scene(8_000 + seed, VOICE);
      LiveCutIn cut = ready();
      cut.reply();
      untilCut(cut, scene, 0.01, 150);
      scene.person(1_500);
      short[] first = scene.frame(0.01);
      int heard = cut.hears(first, scene.loud, ROOM, true);
      for (int i = 0; i < 100 && heard != LiveCutIn.CUT; i++) heard = hears(cut, scene, 0.01);
      if (heard != LiveCutIn.CUT) continue;
      cuts++;
      if (cut.frames().contains(first)) kept++;
      if (cut.hits() >= LiveVad.LEAST_FRAMES) hits++;
      LiveVad vad = new LiveVad();
      vad.begin(cut.frames(), cut.hits(), cut.level());
      short[] piece = null;
      for (int i = 0; i < LiveVad.PAUSE_FRAMES && piece == null; i++) piece = vad.feed(noise(scene.random, ROOM));
      if (piece != null && !vad.speaking() && piece.length >= cut.hits() * LiveVad.FRAME) out++;
    }
    System.out.println("8. " + cuts + "/" + SEEDS + " CUT, first loud frame kept in " + kept + ", enough hits in " + hits + ", piece given out in " + out);
    check("every try cuts", cuts == SEEDS);
    check("the first loud frame is kept", kept == cuts);
    check("enough hits for a piece", hits == cuts);
    check("LiveVad gives the piece out", out == cuts);
  }

  private static void loudness() {
    int rate = LiveVoiceStream.RATE, begin = rate / 2, end = begin + rate;
    double amplitude = 6_000, level = amplitude / Math.sqrt(2);
    byte[] pcm = new byte[(end + rate) * 2];
    for (int i = begin; i < end; i++) {
      short s = (short) Math.round(amplitude * Math.sin(2 * Math.PI * 500 * i / rate));
      pcm[2 * i] = (byte) s;
      pcm[2 * i + 1] = (byte) (s >> 8);
    }
    LiveLoudness given = new LiveLoudness();
    Random random = new Random(9);
    for (int at = 0; at < pcm.length; ) {
      // Whole samples, in pieces of any size.
      int bytes = Math.min(pcm.length - at, 2 * (1 + random.nextInt(1_500)));
      given.add(Arrays.copyOfRange(pcm, at, at + bytes), bytes);
      at += bytes;
    }
    double before = given.around(rate / 5), inside = given.around(begin + rate / 2), after = given.around(end + rate * 35 / 100);
    System.out.println("9. tone of level " + Math.round(level) + ": before " + Math.round(before) + ", at it " + Math.round(inside)
        + ", 0.35 s after it " + Math.round(after));
    check("silence before the tone is 0", before == 0);
    check("near the tone it is its level", Math.abs(inside - level) <= 0.05 * level);
    check("more than 0.3 s after it is 0", after == 0);
  }

  private static void echoes() {
    String floor = "The current floor for 482 Core and 186 visas is 79,423 dollars, up from 76,515.";
    String groups = "The four groups were Hospitality, Retail and Service Managers; Business.";
    String yes = "Say yes to send it now";
    String link = "The second link is from Fragomen and the third one from the government.";
    echo(true, "the current floor is 79,423 dollars", floor, 100);
    echo(true, "hospitality retail and service managers", groups, 5_000);
    echo(true, "send it", yes, 200);
    echo(false, "open the second link", link, 1_500);
    echo(false, "stop", link, 100);
    echo(false, "yes", link, 100);
    echo(false, "what about architects", link, 900);
    echo(false, "send it", yes, 900);
    echo(false, "", link, 0);
    echo(false, "stop the music", floor, 100);
    echo(false, "no the other one", link, 200);
  }

  private static void echo(boolean wanted, String heard, String said, long after) {
    boolean is = LiveCutIn.echo(heard, said, after);
    System.out.println("10. echo(\"" + heard + "\", after " + after + ") = " + is + ", wanted " + wanted);
    check("echo \"" + heard + "\" after " + after + " is " + wanted, is == wanted);
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }
}
