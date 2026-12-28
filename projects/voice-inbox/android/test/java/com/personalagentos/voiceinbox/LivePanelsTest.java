package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Floating notes in live mode (operator, 27 Dec 2026). Failure modes these cover:
 * a fourth note covers the others instead of the oldest going small; ids are reused; a close or save of an unknown
 * number breaks; a saved note forgets it was saved; the server gets more than 12 or the wrong ones, or other names than
 * agreed; a soft move makes a note small; a fling leaves the screen; a title bar is out of reach after turning the
 * phone; a tall picture grows past the screen or a zoomed one is panned away; markers show as text; a button under a
 * second note goes unread; a note opened after one was closed, or brought back, lies on another's title bar; a pinch to
 * the smallest moves the note away; a touch of the computer's lands on a solid note.
 */
public final class LivePanelsTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    contract();
    openAndSmall();
    keeping();
    moving();
    pictures();
    lines();
    reading();
    several();
    madeAndActedOn();
    turned();
    orbAside();
    sizes();
    captionGround();
    arranging();
    System.out.println("LivePanelsTest: " + (checks - failures) + "/" + checks + " ok");
    if (failures > 0) System.exit(1);
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }

  private static Object json(String text) {
    return MiniJson.parse(text);
  }

  private static LivePanels.Panel add(LivePanels all, String title) {
    return all.add(json("{\"title\":\"" + title + "\",\"text\":\"words\"}"), "live-1", "p");
  }

  private static String sent(LivePanels all) {
    return MiniJson.write(all.forServer());
  }

  /** The reply as the server writes it, and what goes back, byte for byte. */
  private static void contract() {
    Map<?, ?> reply = (Map<?, ?>) json("{\"show\":\"On your screen\",\"panel\":{\"title\":\"Cab prices\",\"text\":\"- Uber 240\\n- Ola 260\"}}");
    LivePanels all = new LivePanels();
    check("no note, an empty list", sent(all).equals("[]"));
    all.apply(reply.get("panel"), null, "live-1", "p");
    check("what goes back has the agreed names", sent(all).equals("[{\"id\":\"p1\",\"title\":\"Cab prices\",\"state\":\"open\",\"saved\":false}]"));
    all.apply(null, json("{\"do\":\"small\",\"ids\":[\"p1\",\"p9\"]}"), "live-1", "p");
    check("made small by number, an unknown number passed over", sent(all).contains("\"state\":\"small\""));
    all.apply(null, json("{\"do\":\"show\",\"ids\":[\"p1\"]}"), "live-1", "p");
    check("brought back", sent(all).contains("\"state\":\"open\""));
    List<LivePanels.Panel> save = all.apply(null, json("{\"do\":\"save\",\"ids\":[\"p1\",\"p9\"]}"), "live-1", "p");
    check("save names only notes there are", save.size() == 1 && save.get(0).id.equals("p1"));
    all.apply(json("{\"title\":\"New\",\"text\":\"b\"}"), json("{\"do\":\"close\",\"ids\":[\"p1\"]}"), "live-1", "p");
    check("a new version closes the old one", all.get("p1") == null && all.get("p2") != null);
    check("nothing in a panel, no note", all.add(json("{\"title\":\"x\",\"text\":\"\"}"), "s", "p") == null
        && all.add("junk", "s", "p") == null && all.add(null, "s", "p") == null);
    StringBuilder long_ = new StringBuilder();
    for (int i = 0; i < 70000; i++) long_.append('a');
    LivePanels.Panel cut = all.add(json("{\"title\":\"" + long_.substring(0, 90) + "\",\"text\":\"" + long_.substring(0, 5000) + "\"}"), "s", "p");
    check("title and text are held to their lengths", cut.title.length() == 60 && cut.text.length() == 4000);
    check("a picture too big is dropped, and with nothing else there is no note",
        all.add(json("{\"title\":\"x\",\"svg\":\"" + long_ + "\",\"ratio\":1}"), "s", "p") == null);
    LivePanels.Panel drawn = all.add(json("{\"title\":\"Flow\",\"text\":\"\",\"svg\":\"<svg/>\",\"ratio\":0.5,\"bare\":true}"), "live-9", "p");
    check("a picture alone is a note", drawn != null && drawn.ratio == 0.5f && drawn.bare);
    Map<String, Object> body = all.keepBody(drawn.id);
    check("keep sends the agreed names, the picture too", MiniJson.write(body).equals("{\"session\":\"live-9\",\"id\":\"" + drawn.id
        + "\",\"title\":\"Flow\",\"text\":\"\",\"svg\":\"<svg/>\",\"ratio\":0.5}"));
    check("no picture, no picture fields", !all.keepBody("p2").containsKey("svg") && !all.keepBody("p2").containsKey("ratio"));
  }

  private static void openAndSmall() {
    LivePanels all = new LivePanels();
    add(all, "a");
    add(all, "b");
    add(all, "c");
    check("three stay open", all.open().size() == 3);
    add(all, "d");
    check("a fourth makes the oldest open one small", all.open().size() == 3 && all.get("p1").small && !all.get("p4").small);
    all.show("p1");
    check("brought back, the then oldest goes small", !all.get("p1").small && all.get("p2").small && all.open().size() == 3);
    check("closing an unknown number is nothing", !all.close("p77") && !all.close(null) && all.all().size() == 4);
    all.close("p4");
    add(all, "e");
    check("a number is never used again", all.get("p4") == null && all.get("p5") != null);
    all.allSmall();
    check("all small when the screen goes off", all.open().isEmpty() && all.all().size() == 4);
    for (int i = 0; i < 12; i++) add(all, "n" + i);
    String said = sent(all);
    check("the newest twelve go to the server, oldest first", all.forServer().size() == 12 && !said.contains("\"p1\"")
        && said.indexOf("\"p6\"") > 0 && said.indexOf("\"p6\"") < said.indexOf("\"p17\""));
    check("none is dropped by itself", all.all().size() == 16);
  }

  private static void keeping() {
    LivePanels all = new LivePanels();
    add(all, "a");
    check("not saved yet", all.get("p1").conversation.isEmpty());
    all.saved("p1", "vi-1");
    all.small("p1");
    all.show("p1");
    check("saved survives small and show", "vi-1".equals(all.get("p1").conversation) && sent(all).contains("\"saved\":true"));
    all.saved("p9", "vi-2");
    check("saving an unknown number is nothing", all.keepBody("p9") == null);
  }

  private static void moving() {
    check("a soft move does not make it small", !LivePanels.thrownAway(900, 0, 1f) && !LivePanels.thrownAway(900 * 3, 0, 3f));
    check("thrown hard at a side it goes small", LivePanels.thrownAway(-3000, 200, 1f) && LivePanels.thrownAway(9000, 0, 3f));
    check("thrown hard up or down it does not", !LivePanels.thrownAway(2600, 5000, 1f));
    float[] at = {50, -4000};
    boolean inside = true, turned = false;
    for (int i = 0; i < 300; i++) {
      at = LivePanels.glide(at[0], at[1], 0.016f, 0, 600);
      inside &= at[0] >= 0 && at[0] <= 600;
      turned |= at[1] > 0;
    }
    check("a fling bounces and stays on the screen", inside && turned);
    check("and comes to rest", Math.abs(at[1]) < 5);
    check("no room to move, it stays at the edge", LivePanels.glide(10, 500, 0.1f, 0, -40)[0] == 0);
    int[] was = {700, 1900, 900, 800};
    int[] now = LivePanels.reachable(was, 2400, 1080, 80);
    check("after turning, the title bar is on the screen", now[0] >= 0 && now[0] + now[2] <= 2400 && now[1] >= 80 && now[1] + now[3] <= 1080);
    int[] small = LivePanels.reachable(new int[]{-500, -500, 3000, 3000}, 1080, 2400, 80);
    check("a window larger than the screen is brought to its size", small[0] == 0 && small[1] == 80 && small[2] == 1080 && small[3] == 2320);
    int[] first = LivePanels.place(new int[0], 1000, 600, 1080, 2400, 72);
    int[] third = LivePanels.place(new int[]{first[1], first[1] + 72}, 1000, 600, 1080, 2400, 72);
    check("the first in the upper third, each next one lower", first[1] > 0 && first[1] < 800 && third[1] == first[1] + 144 && first[0] == 40);
    // The first of two was closed: the new one must not lie exactly on the one that is left, or its title bar is gone.
    check("after one was closed the next goes below what is there",
        LivePanels.place(new int[]{first[1] + 72}, 1000, 600, 1080, 2400, 72)[1] == first[1] + 144);
    check("one dragged to the bottom does not push the next one down",
        LivePanels.place(new int[]{2000}, 1000, 600, 1080, 2400, 72)[1] == first[1]);
    check("a note brought back over the title bar of one opened meanwhile is seen as hiding it",
        LivePanels.hides(new int[]{40, 300, 1000, 600}, new int[]{40, 300, 1000, 600}, 60));
    check("one that lies lower leaves the title bar above it in sight",
        !LivePanels.hides(new int[]{40, 372, 1000, 600}, new int[]{40, 300, 1000, 600}, 60));
    check("one that ends above it, or lies beside it, hides nothing",
        !LivePanels.hides(new int[]{40, 100, 1000, 150}, new int[]{40, 300, 1000, 600}, 60)
        && !LivePanels.hides(new int[]{0, 300, 500, 600}, new int[]{500, 300, 500, 600}, 60));
    int[] tiny = LivePanels.pinched(new int[]{100, 500, 800, 600}, 0.1f, 480, 360, 1080, 2300);
    check("pinched to the smallest it stays about its middle", tiny[2] == 480 && tiny[3] == 360 && tiny[0] == 260 && tiny[1] == 620);
    int[] huge = LivePanels.pinched(new int[]{100, 500, 800, 600}, 9f, 480, 360, 1080, 2300);
    check("pinched to the largest it is the screen's", huge[2] == 1080 && huge[3] == 2300);
    // Live mode on with its banner up is a job of its own running.
    check("notes are no ghosts while a job runs", !LivePanels.ghost(true, true, 10, 0) && !LivePanels.ghost(false, true, 10, 0));
    check("ghost while the assistant has the phone without live mode",
        LivePanels.ghost(true, false, 10, 0) && !LivePanels.ghost(false, false, 10, 0));
    check("a touch of the computer's finds them out of the way, live mode on or not, and only for a moment",
        LivePanels.ghost(true, true, 1000, 3500) && !LivePanels.ghost(true, true, 3500, 3500));
    check("long text is wider than short", LivePanels.widthShare("x") < LivePanels.widthShare(
        "a line that is long enough to need the whole width of a note on a phone") && LivePanels.widthShare(
        "a line that is long enough to need the whole width of a note on a phone") <= 0.86f);
  }

  private static void pictures() {
    check("zoom between one and four", LivePanels.zoom(1f, 0.2f) == 1f && LivePanels.zoom(3f, 2f) == 4f && LivePanels.zoom(1f, 2f) == 2f);
    check("unzoomed it cannot be panned", LivePanels.pan(300f, 1f, 800) == 0f);
    check("zoomed, only as far as its edge", LivePanels.pan(5000f, 2f, 800) == 400f && LivePanels.pan(-5000f, 2f, 800) == -400f
        && LivePanels.pan(100f, 2f, 800) == 100f);
  }

  private static void lines() {
    List<LivePanels.Line> lines = LivePanels.lines("Prices:\n- **Uber** 240\n12. Walk **far\n\nlast");
    check("one line each", lines.size() == 5);
    check("a dash is a bullet, not text", lines.get(1).marker.equals("\u2022") && lines.get(1).words.equals("Uber 240"));
    check("bold is marked and its stars are gone", lines.get(1).bold.size() == 1 && lines.get(1).bold.get(0)[0] == 0 && lines.get(1).bold.get(0)[1] == 4);
    check("a number keeps its number", lines.get(2).marker.equals("12.") && lines.get(2).words.equals("Walk far"));
    check("stars without a partner are dropped, nothing bold", lines.get(2).bold.isEmpty());
    check("a plain line has no marker", lines.get(0).marker.isEmpty() && lines.get(3).words.isEmpty());
  }

  /** More than one thing to a note in one breath: the server's own reply, the file its test reads too. */
  private static void several() {
    Map<?, ?> reply;
    try {
      reply = (Map<?, ?>) json(new String(java.nio.file.Files.readAllBytes(java.nio.file.Paths.get(
          System.getProperty("voiceinbox.pkg", "."), "android/test/fixtures/panel-dos-reply.json")), "UTF-8"));
    } catch (java.io.IOException e) {
      throw new AssertionError(e);
    }
    LivePanels all = new LivePanels();
    for (int i = 1; i <= 4; i++) add(all, "n" + i);
    all.small("p4");
    Object what = LivePanels.actions(reply.get("panel_dos"), reply.get("panel_do"));
    List<LivePanels.Panel> save = all.apply(null, what, "live-1", "p");
    check("shown and saved, both, once", !all.get("p4").small && save.size() == 1 && save.get(0).id.equals("p4"));
    check("an older server's single action still works", LivePanels.actions(null, reply.get("panel_do")) == reply.get("panel_do"));
    all = new LivePanels();
    add(all, "gone");
    save = all.apply(null, json("[{\"do\":\"save\",\"ids\":[\"p1\"]},{\"do\":\"close\",\"ids\":[\"p1\"]}]"), "live-1", "p");
    check("save and close: there is still something to save", all.get("p1") == null && save.size() == 1
        && all.keepBody(save.get(0)).get("title").equals("gone"));
    all.restore(save.get(0));
    check("a closed note that could not be saved comes back, small", all.get("p1") != null && all.get("p1").small);
  }

  /** "new" is the note this very reply carries: the server's own reply, the file its test reads too. */
  private static void madeAndActedOn() {
    Map<?, ?> reply;
    try {
      reply = (Map<?, ?>) json(new String(java.nio.file.Files.readAllBytes(java.nio.file.Paths.get(
          System.getProperty("voiceinbox.pkg", "."), "android/test/fixtures/panel-new-reply.json")), "UTF-8"));
    } catch (java.io.IOException e) {
      throw new AssertionError(e);
    }
    LivePanels all = new LivePanels();
    add(all, "old");
    List<LivePanels.Panel> save = all.apply(reply.get("panel"), LivePanels.actions(reply.get("panel_dos"), reply.get("panel_do")), "live-1", "p");
    check("the note of this reply is shown and saved, and no other", all.all().size() == 2 && !all.get("p2").small
        && save.size() == 1 && save.get(0).id.equals("p2") && all.keepBody(save.get(0)).get("title").equals("Goa packing list"));
    all = new LivePanels();
    for (int i = 1; i <= 3; i++) add(all, "n" + i);
    save = all.apply(json("{\"title\":\"t\",\"text\":\"w\"}"), json("[{\"do\":\"small\",\"ids\":[\"new\"]}]"), "live-1", "p");
    check("made small at once: it is small, and no other note is pushed off for it", all.get("p4") != null && all.get("p4").small && all.open().size() == 3);
    all = new LivePanels();
    add(all, "old");
    save = all.apply(json("{\"title\":\"t\",\"text\":\"w\"}"), json("[{\"do\":\"close\",\"ids\":[\"p1\"]},{\"do\":\"save\",\"ids\":[\"new\"]}]"), "live-1", "p");
    check("closes the old one and saves the new one", all.get("p1") == null && save.size() == 1 && save.get(0).id.equals("p2"));
    all = new LivePanels();
    add(all, "old");
    save = all.apply(null, json("[{\"do\":\"save\",\"ids\":[\"new\"]}]"), "live-1", "p");
    check("with no note in the reply \"new\" does nothing", save.isEmpty() && all.all().size() == 1);
  }

  /** A note the person sized keeps its size through a turn, and counts on the screen as it is now. */
  private static void turned() {
    LivePanels all = new LivePanels();
    LivePanels.Panel p = add(all, "sized");
    p.on = 1080;
    p.sized = true;
    LivePanels.laid(p, new int[]{10, 20, 300, 200}, 2400);
    check("laid: its place and the screen it was laid on", p.x == 10 && p.y == 20 && p.w == 300 && p.h == 200 && p.on == 2400);
  }

  /** The orb never comes to rest over the buttons of an open note: along its edge to the nearest free spot. */
  private static void orbAside() {
    // A note on a 1080x2400 screen at density 2.625, its buttons at the top right; the orb is 168 px, at the right edge.
    int[] note = {76, 300, 928, 700};
    int[] b = LivePanels.buttons(note, 2.625f);
    check("the buttons are at the top right of the glass", b[1] >= note[1] && b[1] < note[1] + 40 && b[0] + b[2] <= note[0] + note[2]
        && b[0] + b[2] > note[0] + note[2] - 40 && b[2] >= 300 && b[3] >= 100);
    List<int[]> one = new ArrayList<int[]>();
    one.add(b);
    int left = 912, size = 168;
    check("clear of them it stays where it was put", LivePanels.orbY(one, left, size, 1200, 60, 2232) == 1200);
    int moved = LivePanels.orbY(one, left, size, b[1] - size + 10, 60, 2232);
    check("just above, the nearest", moved == b[1] - size && !LivePanels.overlaps(new int[]{left, moved, size, size}, b));
    moved = LivePanels.orbY(one, left, size, b[1] + b[3] - 10, 60, 2232);
    check("or just below", moved == b[1] + b[3]);
    check("at the other edge nothing is in the way", LivePanels.orbY(one, 0, size, b[1] + 10, 60, 2232) == b[1] + 10);
    // A second one right under the first: past both.
    one.add(new int[]{b[0], b[1] + b[3] + 50, b[2], b[3]});
    moved = LivePanels.orbY(one, left, size, b[1] + b[3] - 10, 60, 2232);
    check("past a second note's too", moved == b[1] + 2 * b[3] + 50 && !LivePanels.overlaps(new int[]{left, moved, size, size}, one.get(1)));
    one.clear();
    one.add(new int[]{b[0], 60, b[2], b[3]});
    check("no room above: below", LivePanels.orbY(one, left, size, 80, 60, 2232) == 60 + b[3]);
    one.clear();
    one.add(new int[]{b[0], 0, b[2], 2400});
    check("nowhere free: it stays", LivePanels.orbY(one, left, size, 500, 60, 2232) == 500);
  }

  /** {screen width, height, density}: an upright and a sideways phone, a small one of each, a tablet of each. */
  private static void sizes() {
    float[][] screens = {{1080, 2400, 2.625f}, {2400, 1080, 2.625f}, {720, 1280, 2f}, {1280, 720, 2f}, {1600, 2560, 2f}, {2560, 1600, 2f}};
    double[] ratios = {0.3, 1, 2.5};
    for (float[] s : screens) {
      int w = (int) s[0], h = (int) s[1];
      float d = s[2];
      String at = " on " + w + "x" + h;
      for (double ratio : ratios) {
        for (float legible : new float[]{0, 330}) {
          int width = LivePanels.pictureWidth(ratio, legible, w, h, d), most = LivePanels.tallest(true, w, h, d);
          check("a picture is never wider than comfortable, " + ratio + at, width <= Math.round(420 * d) && width <= w);
          check("room for the three buttons, " + ratio + at, width >= Math.round(180 * d));
          check("about four fifths of the height at most sideways, " + ratio + at, w < h || most <= 0.83f * h);
          int shown = width - Math.round(20 * d);
          boolean whole = shown / ratio <= most - Math.round(54 * d) + 1;
          double room = (most - 54 * d) * ratio;
          if (w > h && room >= Math.max(legible, 180) * d) check("whole at once when it can be read so, " + ratio + " " + legible + at, whole);
        }
      }
      int text = LivePanels.textWidth("a long line of words that goes on and on and on for a while", w, d);
      check("a text note is at most 480dp" + at, text <= Math.round(480 * d) && text <= w);
    }
    check("upright stays as it was", LivePanels.pictureWidth(1, 0, 1080, 2400, 2.625f) == Math.round(1080 * 0.92f)
        && LivePanels.tallest(false, 1080, 2400, 2.625f) == Math.round(2400 * 0.45f)
        && LivePanels.tallest(true, 1080, 2400, 2.625f) == Math.round(2400 * 0.6f) + Math.round(54 * 2.625f));
    check("a square drawing with no words is whole on the sideways phone", LivePanels.pictureWidth(1, 0, 2400, 1080, 2.625f) < 900);
    check("labels of 12 in 360 need 330dp", Math.round(LivePanels.legibleDp("<svg viewBox=\"0 0 360 455\"><text font-size=\"14\">a</text><text font-size=\"12\">b</text></svg>")) == 330);
    check("a drawing without words can be any size", LivePanels.legibleDp("<svg viewBox=\"0 0 360 360\"><path stroke-width=\"2\"/></svg>") == 0);
  }

  /** Sideways three tall notes have no room to step down: every title must still show. Phone 2400x1080 at 2.625. */
  private static void arranging() {
    int h = LivePanels.tallest(true, 2400, 1080, 2.625f), w = 1102, bar = 121, top = 66;
    java.util.List<int[]> up = new java.util.ArrayList<int[]>();
    for (int i = 0; i < 3; i++) {
      int[] at = LivePanels.arrange(up, w, h, 2400, 1080, top, bar);
      up.add(new int[]{at[0], at[1], w, h});
    }
    for (int i = 0; i < 3; i++) {
      int[] under = up.get(i);
      int shown = 0;
      for (int x = under[0]; x < under[0] + under[2]; x += 10) {
        boolean covered = false;
        for (int k = i + 1; k < 3; k++) {
          int[] over = up.get(k);
          if (LivePanels.overlaps(new int[]{x, under[1], 10, bar / 2}, over)) covered = true;
        }
        if (!covered) shown += 10;
      }
      check("sideways, note " + (i + 1) + " of three keeps a part of its title bar to grab", shown >= 300);
      check("and is on the screen", under[0] >= 0 && under[0] + under[2] <= 2400 && under[1] >= top && under[1] + under[3] <= 1080);
    }
    int[] alone = LivePanels.arrange(new java.util.ArrayList<int[]>(), w, h, 2400, 1080, top, bar);
    check("alone it is in the middle, and a second turn puts it there again", alone[0] == (2400 - w) / 2 && alone[1] == 135);
    java.util.List<int[]> one = new java.util.ArrayList<int[]>();
    one.add(new int[]{128, 300, 823, 400});
    int[] below = LivePanels.arrange(one, 823, 400, 1080, 2400, top, bar);
    check("upright they step down in the middle as before", below[0] == 128 && below[1] == 421);
  }

  private static void captionGround() {
    check("words over a note get a ground", LivePanels.overlaps(new int[]{0, 100, 200, 50}, new int[]{150, 120, 100, 100}));
    check("words beside or under it do not", !LivePanels.overlaps(new int[]{0, 100, 200, 50}, new int[]{200, 100, 100, 100})
        && !LivePanels.overlaps(new int[]{0, 100, 200, 50}, new int[]{0, 150, 100, 100}));
  }

  private static void reading() {
    int[][] areas = {{0, 0, 1080, 200}, {100, 600, 900, 1200}};
    check("a button wholly under the second area is listed", PhoneSteps.underBanner(new int[]{200, 700, 300, 800}, areas, false));
    check("one half out with its middle outside is not", !PhoneSteps.underBanner(new int[]{850, 700, 1050, 800}, areas, false));
    check("a bar partly under it is gone through", PhoneSteps.underBanner(new int[]{0, 500, 1080, 700}, areas, true));
    check("with nothing of ours up nothing is under it", !PhoneSteps.underBanner(new int[]{0, 0, 10, 10}, new int[0][], true));
  }
}
