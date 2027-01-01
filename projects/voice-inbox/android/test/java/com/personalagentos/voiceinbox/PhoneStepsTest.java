package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The on-phone steps (PhoneSteps) against a pretend phone and a pretend Jev:
 * the same rules as scripts/phone_steps.py, and the same screen outline and
 * question wording, checked against test/resources/phone-steps-parity.json,
 * which scripts/phone_steps.py wrote (18 Dec 2026).
 */
public final class PhoneStepsTest {

  private static int failures = 0;
  private static int checks = 0;
  private static String home;
  private static String next;

  /** Screens in turn; each act moves to the next screen given, or stays. */
  static class Pretend implements PhoneSteps.Phone {
    String screen;
    String after;
    String app = "com.example.clock";
    final List<String> acts = new ArrayList<String>();
    int looks = 0;
    boolean stopAt = false;

    Pretend(String screen, String after) {
      this.screen = screen;
      this.after = after;
    }

    @Override
    public String look() throws PhoneSteps.Stopped {
      looks++;
      return screen;
    }

    @Override
    public String app() {
      return app;
    }

    @Override
    public String act(String kind, PhoneSteps.Item item, String text) throws PhoneSteps.Stopped {
      if (stopAt) throw new PhoneSteps.Stopped("stopped: the person pressed Stop");
      acts.add(kind + (item == null ? "" : " " + item.id + "@" + item.index) + (text == null ? "" : " " + text));
      if (after != null) screen = after;
      return screen;
    }

    @Override
    public String act(String kind, PhoneSteps.Item item, String text, PhoneSteps.Item to) throws PhoneSteps.Stopped {
      acts.add(kind + " " + item.id + "@" + item.index + " onto " + to.id);
      if (after != null) screen = after;
      return screen;
    }

    @Override
    public void pause(long ms) {}

    @Override
    public long now() {
      return 0;
    }
  }

  /** A screen whose text never changes, with a picture to give (or null). */
  static class Snapping extends Pretend {
    final byte[] shot;
    int snaps = 0;

    Snapping(String screen, byte[] shot) {
      super(screen, null);
      this.shot = shot;
    }

    @Override
    public byte[] picture() {
      snaps++;
      return shot;
    }
  }

  private static int num(Object o) {
    return ((Number) o).intValue();
  }

  /** Answers from a plan, one map per question asked; unnamed questions get "none" / 0.02. */
  static class Plan implements PhoneSteps.Asker {
    final List<Map<String, Object>> says = new ArrayList<Map<String, Object>>();
    final List<Map<String, Object>> states = new ArrayList<Map<String, Object>>();
    final List<Map<String, Object>> asked = new ArrayList<Map<String, Object>>();

    Plan add(Object... pairs) {
      Map<String, Object> m = new LinkedHashMap<String, Object>();
      for (int i = 0; i < pairs.length; i += 2) m.put((String) pairs[i], pairs[i + 1]);
      says.add(m);
      return this;
    }

    @Override
    @SuppressWarnings("unchecked")
    public Map<String, Object> ask(Map<String, Object> state, Map<String, Object> questions) {
      states.add(state);
      asked.add(questions);
      Map<String, Object> say = says.isEmpty() ? new LinkedHashMap<String, Object>() : says.remove(0);
      Map<String, Object> answers = new LinkedHashMap<String, Object>();
      for (Map.Entry<String, Object> q : questions.entrySet()) {
        Map<String, Object> question = (Map<String, Object>) q.getValue();
        Map<String, Object> a = new LinkedHashMap<String, Object>();
        if ("noul".equals(question.get("type"))) {
          a.put("noul", say.containsKey(q.getKey()) ? say.get(q.getKey()) : 0.02);
        } else {
          String pick = say.containsKey(q.getKey()) ? (String) say.get(q.getKey()) : "none";
          Map<String, Object> odds = new LinkedHashMap<String, Object>();
          odds.put(pick, 0.9);
          a.put("choice", pick);
          a.put("probabilities", odds);
        }
        answers.put(q.getKey(), a);
      }
      return answers;
    }
  }

  /** Live mode with full access: a real finger may be had, and what cannot be read is left to the model's picture. */
  static class Guided extends Pretend {
    final List<String> touches = new ArrayList<String>();
    final List<String> onlyFinger = new ArrayList<String>();
    String touched; // the screen a real touch leads to; null: nothing happens
    boolean finger = true, cursor = false, floats = false;
    int snaps = 0, quicks = 0;

    Guided(String screen, String after) {
      super(screen, after);
    }

    @Override
    public boolean guided() {
      return true;
    }

    @Override
    public boolean fullAccess() {
      return true;
    }

    @Override
    public String touch(PhoneSteps.Item item, int x, int y) throws PhoneSteps.Unable {
      if (!finger) throw new PhoneSteps.Unable("no finger");
      touches.add(item == null ? x + "," + y : item.name);
      if (touched != null) screen = touched;
      return screen;
    }

    @Override
    public String touch(int x, int y, boolean quick) throws PhoneSteps.Unable {
      if (quick) quicks++;
      return touch(null, x, y);
    }

    @Override
    public String hold(int x, int y) throws PhoneSteps.Unable {
      return touch(new PhoneSteps.Item(), "hold " + x + "," + y);
    }

    @Override
    public String doubleTouch(int x, int y) throws PhoneSteps.Unable {
      return touch(new PhoneSteps.Item(), "double " + x + "," + y);
    }

    @Override
    public String slide(int x1, int y1, int x2, int y2, boolean quick) throws PhoneSteps.Unable {
      if (quick) quicks++;
      return touch(new PhoneSteps.Item(), x1 + "," + y1 + ">" + x2 + "," + y2);
    }

    private String touch(PhoneSteps.Item item, String name) throws PhoneSteps.Unable {
      item.name = name;
      return touch(item, 0, 0);
    }

    @Override
    public String closeFloating() throws PhoneSteps.Unable {
      if (!floats) throw new PhoneSteps.Unable(PhoneSteps.NO_FLOATING);
      floats = false;
      return screen;
    }

    @Override
    public void needsFinger(String app) {
      onlyFinger.add(app);
    }

    @Override
    public boolean typeAtCursor(String text) {
      if (cursor) acts.add("typed " + text);
      return cursor;
    }

    @Override
    public byte[] picture() {
      snaps++;
      return null;
    }
  }

  private static String page(String... nodes) {
    return "<hierarchy><node class=\"android.widget.FrameLayout\" package=\"com.example.food\" bounds=\"[0,0][1080,2400]\">"
        + String.join("", nodes) + "</node></hierarchy>";
  }

  private static String node(String cls, String text, String more, int top) {
    return "<node class=\"android.widget." + cls + "\" text=\"" + text + "\" " + more + " bounds=\"[40," + top + "][1040," + (top + 100) + "]\" />";
  }

  private static Map<String, String> values(String... pairs) {
    Map<String, String> out = new LinkedHashMap<String, String>();
    for (int i = 0; i < pairs.length; i += 2) out.put(pairs[i], pairs[i + 1]);
    return out;
  }

  private static Set<String> plain(Map<String, String> values) {
    return new HashSet<String>(values.keySet());
  }

  /** A new screen with each press; a pause brings the next of the late ones, when there are any. */
  static class Walk extends Pretend {
    final List<String> pages = new ArrayList<String>();
    final List<String> late = new ArrayList<String>();
    int pauses = 0;

    Walk(String first, String... more) {
      super(first, null);
      pages.addAll(Arrays.asList(more));
    }

    @Override
    public String act(String kind, PhoneSteps.Item item, String text) throws PhoneSteps.Stopped {
      super.act(kind, item, text);
      if (!pages.isEmpty()) screen = pages.remove(0);
      return screen;
    }

    @Override
    public void pause(long ms) {
      pauses++;
      if (!late.isEmpty()) screen = late.remove(0);
    }
  }

  private static Map<String, Object> checked(PhoneSteps.Phone phone, PhoneSteps.Asker jev, Map<String, Object> progress,
      List<String> steps, List<String> expect) {
    return PhoneSteps.run("use the settings", steps, expect, values(), values(), new HashSet<String>(), phone, jev, progress, null);
  }

  private static int count(Map<String, Object> progress, String name) {
    return progress.containsKey(name) ? num(progress.get(name)) : 0;
  }

  /** Asks that were a check on their own. */
  private static int alone(Plan jev) {
    int n = 0;
    for (Map<String, Object> q : jev.asked) if (q.size() == 1 && q.containsKey("expected")) n++;
    return n;
  }

  private static String button(String name) {
    return page(node("Button", name, "clickable=\"true\"", 300));
  }

  /** Step lists with checkpoints (27 Dec 2026): what the screen should show after a step. */
  private static void checkpoints() {
    String a = button("Display"), b = button("Theme"), c = button("Dark"), wrong = button("Sound");
    List<String> two = Arrays.asList("Tap Display", "Tap Theme");
    List<String> first = Arrays.asList("the display settings", "");
    Object[] tap = {"action", "tap", "target", "e1"};

    check("the question for a check, in its own words", ("{\"type\":\"noul\",\"instructions\":" + MiniJson.write(
        "Is this what the screen shows now: \"the display settings\"? Judge by meaning: the same thing under other words "
        + "counts. A page that only has a button, tab or row leading there is not there yet, and does not count. Nor does a "
        + "page still loading, an error, a sign-in page, a pop-up that covers it, or another page of the same app. "
        + PhoneSteps.UNTRUSTED) + "}").equals(MiniJson.write(PhoneSteps.expectedQuestion("the display settings", false)))
        && MiniJson.write(PhoneSteps.expectedQuestion("x", true)).contains("screen_picture"));
    check("the bar", PhoneSteps.EXPECTED_BAR == 0.8);

    Walk p = new Walk(a, b, c);
    Plan jev = new Plan().add(tap).add("step_done", 0.9, "expected", 0.95, "next_action", "tap", "next_target", "e1").add("step_done", 0.9);
    Map<String, Object> progress = new LinkedHashMap<String, Object>();
    Map<String, Object> out = checked(p, jev, progress, two, first);
    check("the check rides along with a tap's own ask", "done".equals(out.get("status")) && p.acts.size() == 2
        && jev.asked.size() == 3 && jev.asked.get(1).containsKey("expected") && !jev.asked.get(0).containsKey("expected")
        && !jev.asked.get(2).containsKey("expected") && alone(jev) == 0 && count(progress, "checks") == 1
        && count(progress, "checks_failed") == 0);

    p = new Walk(a, wrong, c);
    jev = new Plan().add(tap).add("step_done", 0.9, "expected", 0.79, "next_action", "tap", "next_target", "e1");
    progress = new LinkedHashMap<String, Object>();
    out = checked(p, jev, progress, two, first);
    check("a wrong page: handed back, and the next press is not made", "handed_back".equals(out.get("status"))
        && "after \"Tap Display\" the screen does not show: the display settings".equals(out.get("why"))
        && "Tap Display".equals(out.get("step")) && ((List<?>) progress.get("done")).equals(Arrays.asList("Tap Display"))
        && p.acts.size() == 1 && p.pauses == PhoneSteps.LOAD_TRIES && alone(jev) == 1
        && count(progress, "checks") == 2 && count(progress, "checks_failed") == 1);
    check("a check on its own carries the app and the text only", jev.states.get(2).keySet().equals(
        new HashSet<String>(Arrays.asList("app", "text"))));

    p = new Walk(a, wrong, c);
    p.late.add(b);
    jev = new Plan().add(tap).add("step_done", 0.9, "expected", 0.1).add("expected", 0.1).add("expected", 0.9)
        .add(tap).add("step_done", 0.9);
    progress = new LinkedHashMap<String, Object>();
    out = checked(p, jev, progress, two, first);
    check("a page that turns right after one wait goes on, from the new screen", "done".equals(out.get("status"))
        && p.acts.size() == 2 && p.pauses == 1 && alone(jev) == 2 && String.valueOf(jev.states.get(4).get("text")).contains("Theme"));

    Guided g = new Guided(a, c);
    g.touched = b;
    jev = new Plan().add("expected", 0.9).add(tap).add("step_done", 0.9);
    progress = new LinkedHashMap<String, Object>();
    out = checked(g, jev, progress, Arrays.asList("Touch 540,300: Display", "Tap Theme"), first);
    check("a touch by place is checked on its own, then the next step", "done".equals(out.get("status"))
        && g.touches.size() == 1 && g.acts.size() == 1 && alone(jev) == 1 && jev.asked.get(0).containsKey("expected")
        && count(progress, "checks") == 1);
    g = new Guided(a, null);
    jev = new Plan();
    out = checked(g, jev, new LinkedHashMap<String, Object>(),
        Arrays.asList("Touch 540,400: the video", "Drag 60,600 to 700,600: the bar"), Arrays.asList("the controls", ""));
    check("no check between two quick place steps", "done".equals(out.get("status")) && jev.asked.isEmpty() && g.quicks == 1);

    p = new Walk(a, button("Send"));
    out = checked(p, new Plan().add(tap).add("step_done", 0.9, "expected", 0.95, "next_action", "tap", "next_target", "e1"),
        new LinkedHashMap<String, Object>(), Arrays.asList("Tap Display", "Tap Send"), first);
    check("a passed check makes no final press allowed", "needs_you".equals(out.get("status")) && p.acts.size() == 1);

    String off = page(node("Switch", "Wi-Fi", "clickable=\"true\" checkable=\"true\" checked=\"false\"", 300));
    String locked = page(node("Switch", "Wi-Fi", "clickable=\"true\" checkable=\"true\" checked=\"true\"", 300),
        node("EditText", "", "password=\"true\"", 500));
    p = new Walk(off, locked);
    jev = new Plan().add("action", "turn_on", "target", "e1");
    progress = new LinkedHashMap<String, Object>();
    out = checked(p, jev, progress, Arrays.asList("Turn on Wi-Fi"), Arrays.asList("the list of networks"));
    check("a password field: handed back for that, and Jev is not asked the check",
        "a password field is on screen".equals(out.get("why")) && jev.asked.size() == 1 && alone(jev) == 0
        && ((List<?>) progress.get("done")).size() == 1);

    String blank = page(node("ImageView", "", "clickable=\"true\"", 300));
    g = new Guided(a, null) {
      @Override
      public byte[] picture() {
        return new byte[]{1};
      }
    };
    g.touched = blank;
    jev = new Plan().add("expected", 0.1).add("expected", 0.9);
    out = checked(g, jev, new LinkedHashMap<String, Object>(), Arrays.asList("Touch 540,300: Display"), Arrays.asList("a map"));
    check("a picture-only screen is checked with the picture, asked again after a wait", "done".equals(out.get("status"))
        && alone(jev) == 2 && "screen".equals(jev.states.get(0).get("screen_picture")));
    g = new Guided(a, null);
    g.touched = blank;
    jev = new Plan();
    progress = new LinkedHashMap<String, Object>();
    out = checked(g, jev, progress, Arrays.asList("Touch 540,300: Display", "Tap Theme"), first);
    check("no picture: it could not be checked", "handed_back".equals(out.get("status"))
        && "the screen after \"Touch 540,300: Display\" could not be checked".equals(out.get("why"))
        && jev.asked.isEmpty() && g.touches.size() == 1 && count(progress, "checks_failed") == 1);

    p = new Walk(a, b, c);
    jev = new Plan().add(tap).add("step_done", 0.9, "next_action", "tap", "next_target", "e1").add("step_done", 0.9);
    progress = new LinkedHashMap<String, Object>();
    out = checked(p, jev, progress, two, Arrays.asList("the display settings"));
    check("lists of different length: no check at all", "done".equals(out.get("status")) && alone(jev) == 0
        && !jev.asked.get(1).containsKey("expected") && !progress.containsKey("checks"));

    Walk before = new Walk(a, b, c);
    Plan old = new Plan().add(tap).add("step_done", 0.9, "next_action", "tap", "next_target", "e1").add("step_done", 0.9);
    PhoneSteps.run("use the settings", two, values(), values(), new HashSet<String>(), before, old, new LinkedHashMap<String, Object>());
    p = new Walk(a, b, c);
    jev = new Plan().add(tap).add("step_done", 0.9, "next_action", "tap", "next_target", "e1").add("step_done", 0.9);
    checked(p, jev, new LinkedHashMap<String, Object>(), two, new ArrayList<String>());
    check("no expect: the asks are what they were", MiniJson.write(old.asked).equals(MiniJson.write(jev.asked))
        && MiniJson.write(old.states).equals(MiniJson.write(jev.states)));

    final long[] clock = {0};
    PhoneSteps.Spent spent = new PhoneSteps.Spent(new PhoneSteps.Spent.Clock() {
      @Override
      public long now() {
        return clock[0];
      }
    });
    spent.enter("press");
    clock[0] = 10;
    spent.enter("screen");
    clock[0] = 25;
    spent.exit();
    clock[0] = 30;
    spent.exit();
    clock[0] = 100;
    spent.enter("screen");
    clock[0] = 101;
    spent.exit();
    check("time in a nested part counts for that part only", "{\"press\":15,\"screen\":16}".equals(MiniJson.write(spent.all())));

    Map<String, Object> job = new LinkedHashMap<String, Object>();
    job.put("steps", two);
    job.put("expect", first);
    check("the rest of a job keeps each check beside its step", LiveText.list(LiveText.rest(job, 1), "expect").equals(Arrays.asList(""))
        && LiveText.list(LiveText.rest(job, 1), "steps").equals(Arrays.asList("Tap Theme"))
        && !LiveText.rest(new LinkedHashMap<String, Object>(), 1).containsKey("expect"));
  }

  /** A touch whose screen reads as nothing once, or for good, and a pause that brings the late pages (F1, F4). */
  static class Shown extends Guided {
    final List<String> late = new ArrayList<String>();
    int unread = 0; // how many reads give nothing, the touch's own first

    Shown(String first, String touched) {
      super(first, null);
      this.touched = touched;
    }

    @Override
    public String touch(int x, int y, boolean quick) throws PhoneSteps.Unable {
      String now = super.touch(x, y, quick);
      return unread-- > 0 ? null : now;
    }

    @Override
    public String look() throws PhoneSteps.Stopped {
      String now = super.look();
      return !touches.isEmpty() && unread-- > 0 ? null : now;
    }

    @Override
    public void pause(long ms) {
      if (!late.isEmpty()) screen = late.remove(0);
    }

    @Override
    public byte[] picture() {
      snaps++;
      return new byte[]{1};
    }
  }

  /** What the check after 02 asked for (27 Dec 2026). */
  private static void checkFixes() {
    String a = button("Display"), b = button("Theme"), wrong = button("Sound");
    String blank = page(node("ImageView", "", "clickable=\"true\"", 300));
    List<String> two = Arrays.asList("Touch 540,300: Display", "Tap Theme");
    List<String> first = Arrays.asList("the display settings", "");
    String hides = "the screen after \"Touch 540,300: Display\" could not be checked: this app hides it";
    String bank = "com.phonepe.app"; // pii-scan:ignore-line (public app package id)
    check("the app of the next tests is one the denylist names", BubbleDenylist.isDenied(bank));

    Shown p = new Shown(a, blank);
    p.app = bank;
    Plan jev = new Plan().add("expected", 0.1).add("expected", 0.1).add("expected", 0.1);
    Map<String, Object> progress = new LinkedHashMap<String, Object>();
    Map<String, Object> out = checked(p, jev, progress, two, first);
    check("a wordless page of a bank app: no picture, no ask", "handed_back".equals(out.get("status"))
        && hides.equals(out.get("why")) && p.snaps == 0 && jev.asked.isEmpty() && p.acts.isEmpty()
        && p.touches.size() == 1 && count(progress, "checks_failed") == 1);
    p = new Shown(a, wrong);
    p.app = bank;
    p.late.add(blank);
    jev = new Plan().add("expected", 0.1).add("expected", 0.1).add("expected", 0.1);
    out = checked(p, jev, new LinkedHashMap<String, Object>(), two, first);
    check("the wordless page on the second look: no picture and no further ask", hides.equals(out.get("why"))
        && p.snaps == 0 && jev.asked.size() == 1 && p.acts.isEmpty() && p.touches.size() == 1);

    String pin = "<hierarchy><node class=\"android.widget.FrameLayout\" package=\"com.example.clock\" bounds=\"[0,0][1080,2400]\">"
        + "<node text=\"Enter your PIN\" bounds=\"[0,100][900,200]\" />"
        + "<node class=\"android.widget.EditText\" password=\"true\" bounds=\"[0,300][900,400]\" /></node></hierarchy>";
    p = new Shown(a, pin) {
      @Override
      public boolean stopsAtPin() {
        return true;
      }
    };
    jev = new Plan();
    progress = new LinkedHashMap<String, Object>();
    out = checked(p, jev, progress, two, first);
    check("a PIN page after a checked step: not the why that goes on with the rest", "handed_back".equals(out.get("status"))
        && "after \"Touch 540,300: Display\" a PIN or a finger was asked for, so what came up was not checked".equals(out.get("why"))
        && ((List<?>) progress.get("done")).equals(Arrays.asList("Touch 540,300: Display")) && p.acts.isEmpty() && jev.asked.isEmpty());
    Walk w = new Walk(a, pin) {
      @Override
      public boolean stopsAtPin() {
        return true;
      }
    };
    jev = new Plan().add("action", "tap", "target", "e1");
    progress = new LinkedHashMap<String, Object>();
    out = checked(w, jev, progress, Arrays.asList("Tap Display", "Tap Theme"), first);
    check("a tap that leads to a PIN page before it is done stays as it was", LivePin.WHY.equals(out.get("why"))
        && (progress.get("done") == null || ((List<?>) progress.get("done")).isEmpty()));

    p = new Shown(a, b);
    p.unread = 1;
    p.after = wrong; // the next press brings up something else
    jev = new Plan().add("expected", 0.9).add("action", "tap", "target", "e1").add("step_done", 0.9);
    out = checked(p, jev, new LinkedHashMap<String, Object>(), two, first);
    check("a screen that cannot be read once is waited for", "done".equals(out.get("status")) && alone(jev) == 1 && p.acts.size() == 1);
    p = new Shown(a, b);
    p.unread = 100;
    jev = new Plan();
    progress = new LinkedHashMap<String, Object>();
    out = checked(p, jev, progress, two, first);
    check("a screen that never reads: handed back after the waits, nothing asked",
        "the screen after \"Touch 540,300: Display\" could not be checked".equals(out.get("why")) && jev.asked.isEmpty()
        && p.looks >= PhoneSteps.LOAD_TRIES && p.acts.isEmpty() && count(progress, "checks_failed") == 1);
  }

  /** "You're not able to click a lot of things, you're not able to see a lot of things" (operator, 18 Dec 2026). */
  private static void guided() {
    String tiles = page(node("Button", "To Mobile Number", "clickable=\"true\"", 300), node("Button", "History", "clickable=\"true\"", 500));
    String contacts = page(node("TextView", "Choose a contact", "", 300));

    // A place that only the picture shows is touched there, with no question to Jev.
    Pretend plainPhone;
    Guided p = new Guided(tiles, null);
    p.touched = contacts;
    Plan jev = new Plan();
    Map<String, Object> out = run(p, jev, "Touch 540,1260: the account Work");
    check("a place from the picture is touched", "done".equals(out.get("status")) && p.touches.equals(Arrays.asList("540,1260"))
        && jev.states.isEmpty() && p.acts.isEmpty());
    p = new Guided(tiles, null);
    out = run(p, new Plan().add("irreversible", 0.97), "touch (540, 1260) Pay now");
    check("a place that may be final is asked about, with where it is", "needs_you".equals(out.get("status")) && p.touches.isEmpty()
        && "Pay now".equals(out.get("button")) && num(out.get("x")) == 540 && num(out.get("y")) == 1260);
    p = new Guided(tiles, null);
    out = PhoneSteps.run("use the clock", Arrays.asList("Touch 540,1260: Pay now"), values(), values(), new HashSet<String>(), p, new PhoneSteps.Asker() {
      @Override
      public Map<String, Object> ask(Map<String, Object> state, Map<String, Object> questions) throws PhoneSteps.Unavailable {
        throw new PhoneSteps.Unavailable("no line");
      }
    }, new LinkedHashMap<String, Object>());
    check("with nobody to judge it, the person is asked", "needs_you".equals(out.get("status")) && p.touches.isEmpty());
    p = new Guided(tiles, contacts);
    out = run(p, new Plan().add("irreversible", 0.01), "Touch 540,1260: the tile Order history");
    check("a place that only opens something is touched", "done".equals(out.get("status")) && p.touches.size() == 1);

    // "Press Order history? Say yes or no." was asked over a name that only opens a list (18 Dec 2026).
    String orders = page(node("Button", "Order history", "clickable=\"true\"", 300), node("Button", "Place order", "clickable=\"true\"", 500));
    p = new Guided(orders, contacts);
    out = run(p, new Plan().add("action", "tap", "target", "e1", "irreversible", 0.0).add("step_done", 0.9), "Tap Order history");
    check("a final word in a name that only opens a list asks nothing", "done".equals(out.get("status")) && p.acts.size() == 1);
    p = new Guided(orders, contacts);
    out = run(p, new Plan().add("action", "tap", "target", "e2", "irreversible", 0.1), "Tap Place order");
    check("any doubt about it still asks", "needs_you".equals(out.get("status")) && p.acts.isEmpty());
    plainPhone = new Pretend(orders, contacts);
    out = run(plainPhone, new Plan().add("action", "tap", "target", "e1", "irreversible", 0.0), "Tap Order history");
    check("without full access a final word always asks", "needs_you".equals(out.get("status")) && plainPhone.acts.isEmpty());
    p = new Guided(tiles, null);
    out = run(p, jev, "Touch 540,200: the box Search for a dish to order");
    check("a search box is not a last press", "done".equals(out.get("status")) && p.touches.size() == 1);
    p = new Guided(tiles, null);
    p.finger = false;
    Map<String, Object> progress = new LinkedHashMap<String, Object>();
    out = PhoneSteps.run("use the clock", Arrays.asList("Touch 540,1260: the account Work"), values(), values(), new HashSet<String>(), p, jev, progress);
    check("no finger: handed back, and nothing is claimed", "no finger".equals(out.get("why"))
        && ((List<?>) progress.get("done")).isEmpty() && ((List<?>) progress.get("did")).isEmpty());
    plainPhone = new Pretend(tiles, contacts);
    run(plainPhone, new Plan().add("action", "tap", "target", "e1").add("step_done", 0.9), "Touch 540,1260: To Mobile Number");
    check("without full access it is a step like any other", plainPhone.acts.equals(Arrays.asList("tap e1@-1")));

    // A video hides its controls again after a moment: the second touch came 5 seconds after the first (18 Dec 2026).
    p = new Guided(tiles, null);
    out = run(p, new Plan(), "Touch 540,400: the middle of the video", "Drag 60,600 to 700,600: the bar of the video", "Touch 540,400: the middle of the video");
    check("the bar of a video is dragged, right after the touch that shows it", "done".equals(out.get("status"))
        && p.touches.equals(Arrays.asList("540,400", "60,600>700,600", "540,400")) && p.quicks == 2);
    // A WhatsApp message to react to is not in the screen's text: it is held by its place (19 Dec 2026, asked three times).
    for (String said : Arrays.asList("Long press 70,725: the message Wow", "Touch and hold 70,725: the message Wow", "Press and hold (70, 725): the message Wow", "Hold 70,725: the message Send")) {
      p = new Guided(tiles, null);
      out = run(p, new Plan().add("irreversible", 0.9), said);
      check("held by its place, never asked as a final press: " + said, "done".equals(out.get("status")) && p.touches.equals(Arrays.asList("hold 70,725")));
    }
    check("a plain touch is no hold", !PhoneSteps.HOLD.matcher("Touch 70,725: the message").matches() && !PhoneSteps.HOLD.matcher("Long press the message Wow").matches());
    p = new Guided(tiles, null);
    out = run(p, new Plan().add("irreversible", 0.9), "Drag 60,600 to 700,600: the slider Slide to pay 500");
    check("slide to pay is not made without a yes", "needs_you".equals(out.get("status")) && p.touches.isEmpty() && out.get("x") == null);
    p = new Guided(tiles, null);
    p.floats = true;
    out = run(p, new Plan(), "Close the floating video");
    check("the floating video is closed", "done".equals(out.get("status")) && !p.floats && p.touches.isEmpty());
    out = run(p, new Plan(), "Close the floating video");
    check("with none there it says so", PhoneSteps.NO_FLOATING.equals(out.get("why")));
    // Found on the pretend phone: the bar with Back and Home is a window of the launcher there.
    check("a bar along an edge does not float, a bubble and a small video do", !PhoneSteps.floatsAt(0, 2274, 1080, 2400, 1080, 2400)
        && !PhoneSteps.floatsAt(0, 0, 1080, 63, 1080, 2400) && !PhoneSteps.floatsAt(0, 0, 1080, 2400, 1080, 2400)
        && PhoneSteps.floatsAt(900, 700, 1080, 880, 1080, 2400) && PhoneSteps.floatsAt(560, 1300, 1020, 1620, 1080, 2400)
        && PhoneSteps.floatsAt(0, 900, 1080, 1300, 1080, 2400));
    String own = "com.personalagentos.voiceinbox";
    check("the phone maker's game panel is no floating window", !PhoneSteps.floatingApp("com.nothing.ntgamedashboard", own));
    check("nor are Android's own windows, this app's or a nameless one", !PhoneSteps.floatingApp("", own) && !PhoneSteps.floatingApp("android", own)
        && !PhoneSteps.floatingApp("com.android.systemui", own) && !PhoneSteps.floatingApp("com.android.systemui.overlay", own) && !PhoneSteps.floatingApp(own, own));
    check("another app's window is", PhoneSteps.floatingApp("com.whatsapp", own));
    for (String said : Arrays.asList("Double-tap 540,1260: the map", "double tap (540, 1260): the map", "Double click at 540,1260: the map", "DOUBLE TOUCH 540,1260: the map")) {
      p = new Guided(tiles, null);
      Map<String, Object> told = new LinkedHashMap<String, Object>();
      out = PhoneSteps.run("zoom the map", Arrays.asList(said), new LinkedHashMap<String, String>(), new LinkedHashMap<String, String>(),
          new HashSet<String>(), p, new Plan(), told);
      check("tapped twice by its place: " + said, "done".equals(out.get("status")) && p.touches.equals(Arrays.asList("double 540,1260"))
          && Arrays.asList("double tap the map").equals(told.get("did")) && LiveText.atPlace(told));
    }
    p = new Guided(tiles, null);
    out = run(p, new Plan().add("irreversible", 0.9), "Double-tap 540,1260: the button Pay 500");
    check("a double tap on a final button is not made without a yes", "needs_you".equals(out.get("status")) && p.touches.isEmpty()
        && Integer.valueOf(540).equals(out.get("x")));
    p = new Guided(tiles, null);
    out = run(p, new Plan(), "Touch 540,400: the middle of the video", "Double-tap 800,400: the right of the video");
    check("a touch right before a double tap does not wait for the page to rest", "done".equals(out.get("status"))
        && p.touches.equals(Arrays.asList("540,400", "double 800,400")) && p.quicks == 1);
    check("a card is no small player, and its cross is found in the corner only", PhoneSteps.isCard(1000, 1080) && !PhoneSteps.isCard(460, 1080)
        && PhoneSteps.inCorner(930, 620, 1010, 700, 40, 600, 1040, 1000) && !PhoneSteps.inCorner(40, 600, 1040, 1000, 40, 600, 1040, 1000)
        && !PhoneSteps.inCorner(800, 900, 1000, 980, 40, 600, 1040, 1000) && !PhoneSteps.inCorner(60, 620, 140, 700, 40, 600, 1040, 1000));
    check("that one is the same as the one", PhoneSteps.FLOATING.matcher("close that floating window please").matches()
        && PhoneSteps.FLOATING.matcher("close that small video").matches() && !PhoneSteps.FLOATING.matcher("close the video").matches());
    check("a window of any app is meant", PhoneSteps.FLOATING.matcher("Close the floating chat bubble").matches()
        && PhoneSteps.FLOATING.matcher("Dismiss the small floating window").matches() && !PhoneSteps.FLOATING.matcher("Close the floating rates page").matches());
    for (String name : new String[]{"Close", "Dismiss video", "\u00d7", "com.x:id/btn_close", "com.x:id/closeButton"}) check("closes: " + name, PhoneSteps.CLOSES.matcher(name).find());
    for (String name : new String[]{"Exit full screen", "End call", "Disclosed", "com.x:id/closet", "Enclose"}) check("does not close: " + name, !PhoneSteps.CLOSES.matcher(name).find());
    check("the player of an app is told from its other close buttons", PhoneSteps.CLOSES_PLAYER.matcher("Close mini player").find() && !PhoneSteps.CLOSES_PLAYER.matcher("Close search").find());
    check("a running time is no movement", PhoneSteps.TICKS.matcher("1:02 / 3:40").matches() && !PhoneSteps.TICKS.matcher("Meet at 3:40").matches());
    p = new Guided(tiles, null);
    out = run(p, new Plan().add("action", "scroll_down").add("action", "scroll_down"), "Scroll down to the end of the list");
    check("a page that does not move any more is said, and tried once", "handed_back".equals(out.get("status"))
        && String.valueOf(out.get("why")).startsWith("after scrolling down the text is the same") && p.acts.size() == 1);

    StringBuilder rules = new StringBuilder();
    for (int i = 0; i < 9; i++) rules.append("The house rules are read by every guest. ");
    rules.append("Doors close at ten.");
    String paragraph = page("<node class=\"android.widget.TextView\" text=\"" + rules + "\" bounds=\"[0,0][100,40]\" />");
    check("a program reads a long paragraph to its end", PhoneSteps.readScreen(paragraph, true).outline.contains("Doors close at ten."));
    check("the short reading says that a paragraph goes on", PhoneSteps.readScreen(paragraph, false).outline.contains("\u2026\"") && !PhoneSteps.readScreen(paragraph, false).outline.contains("Doors close"));

    String longBox = "<node class=\"android.widget.EditText\" editable=\"true\" text=\"" + rules + "%s\" bounds=\"[0,0][100,40]\" />";
    check("a box with much text shows what was added at its end", PhoneSteps.readScreen(page(String.format(longBox, " Feed the cat")), false).outline.contains("Feed the cat")
        && PhoneSteps.readScreen(page(String.format(longBox, " Feed the cat")), true).outline.contains("Feed the cat"));

    // Back is the phone's own key: no question, and it leaves a page without text too.
    String drawn = page("<node class=\"android.view.View\" clickable=\"true\" bounds=\"[0,300][1080,400]\" />");
    p = new Guided(drawn, tiles);
    jev = new Plan().add("action", "tap", "target", "e2").add("step_done", 0.9);
    out = run(p, jev, "Press Back to leave the list", "Tap History");
    check("Back leaves a page that cannot be read", p.acts.get(0).equals("back") && p.acts.size() == 2 && jev.states.size() >= 1);
    p = new Guided(tiles, contacts);
    run(p, new Plan().add("action", "tap", "target", "e2"), "Press Back until History shows");
    check("a step that is more than one Back is worked out", !p.acts.contains("back"));

    p = new Guided(tiles, contacts);
    run(p, new Plan().add("action", "back", "target", "none").add("step_done", 0.9), "Tap the button \"History\"");
    check("a button named in the step is pressed, not the key", p.acts.size() == 1 && !p.acts.contains("back"));

    // A payment app's tile: the app's own press does nothing, a finger does.
    p = new Guided(tiles, null);
    p.touched = contacts;
    out = run(p, new Plan().add("action", "tap", "target", "e1").add("step_done", 0.9), "Tap To Mobile Number");
    check("an ignored press is made again by a finger, once", "done".equals(out.get("status")) && p.acts.size() == 1
        && p.touches.equals(Arrays.asList("To Mobile Number")) && p.onlyFinger.equals(Arrays.asList("com.example.clock")));
    p = new Guided(tiles, null);
    out = run(p, new Plan().add("action", "tap", "target", "e1").add("action", "tap", "target", "e1"), "Tap To Mobile Number");
    check("neither worked: handed back after one of each", "handed_back".equals(out.get("status")) && p.acts.size() == 1 && p.touches.size() == 1
        && p.onlyFinger.isEmpty());
    p = new Guided(tiles, null);
    p.finger = false;
    out = run(p, new Plan().add("action", "tap", "target", "e1").add("action", "tap", "target", "e1"), "Tap To Mobile Number");
    check("no finger for an ignored press: it says so at once", "tapping it changed nothing, and no finger".equals(out.get("why")) && p.acts.size() == 1);
    plainPhone = new Pretend(tiles, null);
    out = run(plainPhone, new Plan().add("action", "tap", "target", "e1").add("action", "tap", "target", "e1"), "Tap To Mobile Number");
    check("without full access there is no finger", "handed_back".equals(out.get("status")) && plainPhone.acts.size() == 1);
    p = new Guided(page(node("SeekBar", "Seek", "clickable=\"true\"", 300)), null);
    run(p, new Plan().add("action", "tap", "target", "e1"), "Tap the slider");
    check("a slider is never touched in its middle", p.touches.isEmpty());

    // Nothing to read, or nothing that fits: the model has the picture, so nothing is guessed here.
    p = new Guided(page("<node class=\"android.view.View\" clickable=\"true\" bounds=\"[0,300][1080,400]\" />"), null);
    jev = new Plan();
    out = run(p, jev, "Tap the account");
    check("a page without text goes back at once", "handed_back".equals(out.get("status")) && jev.states.isEmpty() && p.snaps == 0);
    p = new Guided(tiles, contacts);
    jev = new Plan().add("action", "none");
    out = run(p, jev, "Tap the account Work");
    check("what is not there is not guessed", "handed_back".equals(out.get("status")) && jev.states.size() == 1 && p.acts.isEmpty() && p.snaps == 0);

    // A note of 900 letters in four lines: the screen gives the first 300, in one line (18 Dec 2026: typed three times over).
    StringBuilder lines = new StringBuilder("Big ideas\n");
    while (lines.length() < 900) lines.append("- a thought worth keeping\n");
    String note = lines.toString().trim();
    check("a long note is known by its start", PhoneSteps.holds(note.substring(0, 300).replace('\n', ' '), note)
        && !PhoneSteps.holds("Big ideas - another", note) && PhoneSteps.holds("say hello there", "hello") && !PhoneSteps.holds("", "hello"));
    // 18 Dec 2026: Keep turned the dashes into bullets, and a list kept the first line in the box.
    check("bullets and lists keep a text their own way", PhoneSteps.holds("Run plan \u2022 Gel at 18 km \u2022 Water", "Run plan\n- Gel at 18 km\n- Water")
        && PhoneSteps.holds("Run plan", "Run plan\nGel at 18 km") && !PhoneSteps.holds("Run", "Run plan\nGel at 18 km")
        && PhoneSteps.holds("\ud83d\udc4d", "\ud83d\udc4d") && !PhoneSteps.holds("", "\ud83d\udc4d"));

    // Zomato's search: it looks like a box and only opens one.
    String looks = page(node("Button", "Search for a dish to order", "clickable=\"true\"", 100), node("ImageButton", "Voice", "clickable=\"true\"", 300));
    String box = page(node("EditText", "", "content-desc=\"Search\" clickable=\"true\" focused=\"true\"", 100));
    final String typed = page(node("EditText", "sushi", "content-desc=\"Search\" clickable=\"true\" focused=\"true\"", 100));
    Map<String, String> dish = values("dish", "sushi");
    Guided food = new Guided(looks, box) {
      @Override
      public String act(String kind, PhoneSteps.Item item, String text) throws PhoneSteps.Stopped {
        if ("type".equals(kind)) after = typed;
        return super.act(kind, item, text);
      }
    };
    out = run(food, new Plan().add("action", "type", "target", "e1", "value", "dish").add("action", "type", "target", "e1", "value", "dish"),
        dish, plain(dish), "Type the dish in the search box");
    check("a look-alike box is pressed once, then typed into", "done".equals(out.get("status"))
        && food.acts.equals(Arrays.asList("tap e1@-1", "type e1@-1 sushi")));
    p = new Guided(contacts, null);
    p.cursor = true;
    out = run(p, new Plan().add("action", "none"), dish, plain(dish), "Type the dish");
    check("a box that is not listed is typed into at the cursor", "done".equals(out.get("status")) && p.acts.equals(Arrays.asList("typed sushi")));
    p = new Guided(page(), null);
    p.cursor = true;
    out = run(p, new Plan(), dish, plain(dish), "Type the dish");
    check("a typing step is typed at the cursor when the screen gives no text",
        "done".equals(out.get("status")) && p.acts.equals(Arrays.asList("typed sushi")));
    p = new Guided(page(), null);
    out = run(p, new Plan(), dish, plain(dish), "Type the dish");
    check("without a cursor a screen without text still hands back", "handed_back".equals(out.get("status")) && p.acts.isEmpty());
    p = new Guided(box, typed);
    out = run(p, new Plan().add("action", "type", "target", "e1", "value", "none"), dish, plain(dish), "Type the dish");
    check("the only value there is needs no second guess", "done".equals(out.get("status")) && p.acts.equals(Arrays.asList("type e1@-1 sushi")));

    check("a typing step names its value", "to_name".equals(PhoneSteps.meantValue("Type to_name in the box", values("name", "a", "to_name", "b").keySet()))
        && PhoneSteps.meantValue("Type it", values("name", "a", "to_name", "b").keySet()) == null
        && "name".equals(PhoneSteps.meantValue("Type it", values("name", "a").keySet())));
    PhoneSteps.Screen two = PhoneSteps.readScreen(page(node("EditText", "", "content-desc=\"To\"", 100),
        node("EditText", "", "content-desc=\"Subject\" focused=\"true\"", 300), node("EditText", "", "password=\"true\" content-desc=\"Key\"", 500)));
    check("the box is the one with the cursor", "Subject".equals(PhoneSteps.boxFor(null, two.items).name)
        && PhoneSteps.boxFor(null, PhoneSteps.readScreen(tiles).items) == null);
  }

  /** The list of ordinary steps is shorter than the one of quick hands. */
  private static void ordinaryWords() {
    for (String name : new String[]{"McCall", "Payment methods", "Deposit", "Sell", "Renew", "Pay\u200bnow"}) {
      Pretend p = new Pretend(page(node("Button", name, "clickable=\"true\"", 300)), page(node("TextView", "Opened", "", 300)));
      Map<String, Object> out = run(p, new Plan().add("action", "tap", "target", "e1", "irreversible", 0.0).add("step_done", 0.9), "Tap it");
      boolean held = name.equals("Pay\u200bnow");
      check("an ordinary step on " + name, held == "needs_you".equals(out.get("status")) && held == p.acts.isEmpty());
    }
  }

  /** Keeps apart the waits that may be cut short from the ones that may not. */
  static class Timed extends Pretend {
    final List<Long> pauses = new ArrayList<Long>();
    final List<Long> untilAnother = new ArrayList<Long>();
    final List<String> was = new ArrayList<String>();
    boolean full;

    Timed(String screen) {
      super(screen, null);
    }

    @Override
    public void pause(long ms) {
      pauses.add(ms);
    }

    @Override
    public void pauseUntilAnother(long ms, String before) {
      untilAnother.add(ms);
      was.add(before);
    }

    @Override
    public boolean guided() {
      return full;
    }

    @Override
    public String touch(int x, int y, boolean quick) {
      return screen;
    }
  }

  private static String lines(String... texts) {
    String[] nodes = new String[texts.length];
    for (int i = 0; i < texts.length; i++) nodes[i] = node("TextView", texts[i], "", 100 + 120 * i);
    return page(nodes);
  }

  /** A page of toolbar texts that stay, then others; named by letters, as digits do not count. */
  private static String kept(int toolbar, String other, int others) {
    String[] texts = new String[toolbar + others];
    for (int i = 0; i < texts.length; i++) {
      texts[i] = (i < toolbar ? "bar " + (char) ('a' + i) : other + " " + (char) ('a' + i - toolbar));
    }
    return lines(texts);
  }

  /** Shorter waits (1 Jan 2027): only a page that is clearly another one ends a wait early. */
  private static void waits() {
    String a = lines("Alpha", "Bravo", "Charlie", "Kilo", "Lima");
    String b = lines("Delta", "Echo", "Foxtrot", "Golf", "Hotel");
    check("a page with other texts is another", PhoneSteps.another(a, b));
    check("nothing is another than no screen", !PhoneSteps.another(null, b) && !PhoneSteps.another(a, null) && !PhoneSteps.another(null, null));
    check("the same page is not another", !PhoneSteps.another(a, a));
    check("a changed digit is no other page",
        !PhoneSteps.another(lines("12:01", "Alarm", "Timer"), lines("12:02", "Alarm", "Timer")));
    check("one changed line of six is no other page",
        !PhoneSteps.another(lines("a", "b", "c", "d", "e", "f"), lines("a", "b", "c", "d", "e", "g")));
    check("a new page with only two texts is not clear enough", !PhoneSteps.another(a, lines("Delta", "Echo")));
    check("a list of ten that keeps six is no other page", !PhoneSteps.another(
        lines("a", "b", "c", "d", "e", "f", "g", "h", "i", "j"),
        lines("a", "b", "c", "d", "e", "f", "k", "l", "m", "n", "o")));
    check("one that keeps exactly half is no other page", !PhoneSteps.another(
        lines("a", "b", "c", "d", "e", "f", "g", "h"), lines("a", "b", "c", "d", "v", "w", "x", "y", "z")));
    String full = lines("a", "b", "c", "d", "e", "f", "g", "h");
    check("a page with under half as many texts may be a skeleton", !PhoneSteps.another(full, lines("Loading", "Wait", "Cancel")));
    check("five new texts for eight gone is another", PhoneSteps.another(full, b));
    check("a loading page beside a kept toolbar is no other page",
        !PhoneSteps.another(kept(6, "old", 12), kept(6, "load", 3)));
    check("nor when half as many texts show", !PhoneSteps.another(kept(6, "old", 7), kept(6, "load", 3)));
    check("a kept toolbar beside twelve new texts is another", PhoneSteps.another(kept(6, "old", 7), kept(6, "new", 12)));
    String blank = page(node("ImageView", "", "", 300));
    check("from a page with no text to one with four is not clear",
        !PhoneSteps.another(blank, lines("Delta", "Echo", "Foxtrot", "Golf")));
    check("from a page with no text to one with five", PhoneSteps.another(blank, b));
    check("digits alone and spaces are no texts",
        !PhoneSteps.another(blank, lines("12", "  ", "Echo", "Foxtrot", "Golf", "Hotel")));
    String described = page(node("ImageView", "", "content-desc=\"Delta\"", 100), node("EditText", "", "hint=\"Echo\"", 300),
        node("TextView", "Foxtrot", "", 500),
        node("TextView", "Golf", "", 700), node("TextView", "Hotel", "", 900));
    check("what a thing is called and its hint count too", PhoneSteps.another(a, described));

    Timed tap = new Timed(button("Display"));
    run(tap, new Plan().add("action", "tap", "target", "e1"), "Tap Display");
    check("a tap that changes nothing waits only until another page", tap.untilAnother.contains(PhoneSteps.RECHECK_MS)
        && !tap.pauses.contains(PhoneSteps.RECHECK_MS) && button("Display").equals(tap.was.get(0)));
    Timed place = new Timed(button("Display"));
    place.full = true;
    run(place, new Plan().add("irreversible", 0.0), "Touch 540,300: Display");
    check("and so does a touch at a place", place.untilAnother.equals(Arrays.asList(400L)) && place.pauses.isEmpty()
        && button("Display").equals(place.was.get(0)));
    Timed loading = new Timed(page("<node class=\"android.view.View\" clickable=\"true\" bounds=\"[0,300][1080,400]\" />"));
    loading.full = true;
    run(loading, new Plan(), "Tap the account");
    check("a loading screen is still waited for in full", loading.pauses.contains(PhoneSteps.LOAD_WAIT_MS) && loading.untilAnother.isEmpty());
    check("the first rest and its steps", PhoneSteps.REST_FIRST_MS == 80 && PhoneSteps.REST_STEP_MS == 40);
    check("before a read was timed it is taken to be slow", PhoneSteps.READ_MS_FIRST == 120);
    check("a read that ends before the wait does is made", PhoneSteps.canRead(140, 120) && PhoneSteps.canRead(70, 30));
    check("one that could outlast it is not", !PhoneSteps.canRead(139, 120) && !PhoneSteps.canRead(200, 300)
        && !PhoneSteps.canRead(0, 0));
  }

  static Map<String, Object> run(Pretend phone, Plan jev, Map<String, String> values, Set<String> plain,
      String... steps) {
    return PhoneSteps.run("use the clock", Arrays.asList(steps), values, new LinkedHashMap<String, String>(), plain,
        phone, jev, new LinkedHashMap<String, Object>());
  }

  static Map<String, Object> run(Pretend phone, Plan jev, String... steps) {
    return run(phone, jev, new LinkedHashMap<String, String>(), new HashSet<String>(), steps);
  }

  @SuppressWarnings("unchecked")
  /** The cases the Python twin and the Mac read too. */
  private static void backCases() throws Exception {
    Map<?, ?> shared = (Map<?, ?>) MiniJson.parse(new String(java.nio.file.Files.readAllBytes(
        java.nio.file.Paths.get(System.getProperty("voiceinbox.pkg", ".."), "tests", "fixtures", "back-cases.json")), java.nio.charset.StandardCharsets.UTF_8));
    List<PhoneSteps.Item> items = new ArrayList<PhoneSteps.Item>();
    for (Object name : (List<?>) shared.get("names")) {
      PhoneSteps.Item item = new PhoneSteps.Item();
      item.name = (String) name;
      items.add(item);
    }
    for (Object one : (List<?>) shared.get("cases")) {
      String step = (String) ((Map<?, ?>) one).get("step");
      PhoneSteps.Item got = PhoneSteps.pointedAt(step, items);
      check("what " + step + " presses", java.util.Objects.equals(got == null ? null : got.name, ((Map<?, ?>) one).get("presses")));
    }
  }

  /** A paragraph cut for a program says so. */
  private static void longParagraph() {
    for (int size : new int[]{2000, 2500}) {
      String words = new String(new char[size]).replace('\0', 'w');
      String said = PhoneSteps.readScreen("<hierarchy><node class=\"android.widget.TextView\" package=\"a.b\" text=\"" + words
          + "\" bounds=\"[0,0][900,90]\"/></hierarchy>", true).outline.split("\"")[1];
      check("a paragraph of " + size + " letters", said.equals(size == 2000 ? words : words.substring(0, 1999) + "\u2026"));
    }
  }

  public static void main(String[] args) throws Exception {
    backCases();
    longParagraph();
    Map<String, Object> parity = (Map<String, Object>) MiniJson.parse(new String(Files.readAllBytes(
        Paths.get("test", "resources", "phone-steps-parity.json")), StandardCharsets.UTF_8));
    home = (String) parity.get("home");
    next = home.replace("Count down", "Running").replace("checked=\"false\"", "checked=\"true\"");

    // The same outline and items as the Mac's phone_steps.py.
    PhoneSteps.Screen s = PhoneSteps.readScreen(home);
    check("outline matches phone_steps.py", parity.get("outline").equals(s.outline));
    List<Object> items = (List<Object>) parity.get("items");
    boolean same = items.size() == s.items.size();
    for (int i = 0; same && i < items.size(); i++) {
      List<Object> want = (List<Object>) items.get(i);
      PhoneSteps.Item got = s.items.get(i);
      same = want.get(0).equals(got.id) && want.get(1).equals(got.name) && want.get(2).equals(got.role)
          && want.get(3).equals(got.line) && (want.get(4) == null ? got.on == null : want.get(4).equals(got.on));
    }
    check("items match phone_steps.py", same);

    // The same questions, word for word.
    PhoneSteps.Hider plainText = new PhoneSteps.Hider() {
      @Override
      public String hide(String text) {
        return text;
      }
    };
    Map<String, String> none = new LinkedHashMap<String, String>();
    check("questions with the next step match phone_steps.py",
        parity.get("q1").equals(MiniJson.write(PhoneSteps.questionsFor(s.items, none, plainText, "turn on Vibrate"))));
    Map<String, String> city = new LinkedHashMap<String, String>();
    city.put("city", "where to go");
    check("questions with a value match phone_steps.py",
        parity.get("q2").equals(MiniJson.write(PhoneSteps.questionsFor(s.items, city, plainText, ""))));
    check("questions from the goal match phone_steps.py",
        parity.get("q3").equals(MiniJson.write(PhoneSteps.missionQuestions(s.items, city, plainText))));
    check("questions with going in circles match phone_steps.py",
        parity.get("q4").equals(MiniJson.write(PhoneSteps.questionsFor(s.items, none, plainText, "", false, true))));

    // A row is found and pressed by its node.
    String indexed = home.replace("clickable=\"true\" bounds=\"[0,300]", "i=\"7\" clickable=\"true\" bounds=\"[0,300]");
    Pretend p = new Pretend(indexed, next);
    Map<String, Object> out = run(p, new Plan().add("action", "tap", "target", "e1").add("step_done", 0.6), "open Timer");
    check("tap: done", "done".equals(out.get("status")) && p.acts.equals(Arrays.asList("tap e1@7")));

    // Nothing fits: read again once; a settled screen gets one picture; refused, it is handed back untouched.
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "none"), "open Timer");
    check("nothing fits, picture refused: handed back untouched", "handed_back".equals(out.get("status"))
        && p.acts.isEmpty() && !Boolean.TRUE.equals(out.get("picture_may_help")) && p.looks == 2);

    // Nothing fits, then the picture settles it: asked again with the picture.
    final int[] snaps = {0};
    p = new Pretend(home, next) {
      @Override
      public byte[] picture() {
        snaps[0]++;
        return new byte[]{1, 2, 3};
      }
    };
    final List<byte[]> sentPictures = new ArrayList<byte[]>();
    Plan seeing = new Plan() {
      @Override
      public Map<String, Object> ask(Map<String, Object> state, Map<String, Object> questions, byte[] picture) {
        sentPictures.add(picture);
        return ask(state, questions);
      }
    };
    seeing.add("action", "none").add("action", "tap", "target", "e1").add("step_done", 0.6);
    out = run(p, seeing, "open Timer");
    check("picture: asked again with it and done", "done".equals(out.get("status")) && snaps[0] == 1
        && p.acts.equals(Arrays.asList("tap e1@-1")) && sentPictures.size() == 3
        && sentPictures.get(0) == null && sentPictures.get(1) != null && sentPictures.get(2) == null
        && "screen".equals(seeing.states.get(1).get("screen_picture"))
        && MiniJson.write(seeing.asked.get(1)).contains("screen_picture is a picture")
        && !MiniJson.write(seeing.asked.get(0)).contains("screen_picture"));
    // Jev refuses the picture: handed back as without one, never a dead end.
    p = new Pretend(home, next) {
      @Override
      public byte[] picture() {
        return new byte[]{9};
      }
    };
    Plan refusing = new Plan() {
      @Override
      public Map<String, Object> ask(Map<String, Object> state, Map<String, Object> questions, byte[] picture)
          throws PhoneSteps.Unavailable {
        if (picture != null) throw new PhoneSteps.Unavailable("TypeSafe did not answer (HTTP 400: Invalid image dimensions.)");
        return ask(state, questions);
      }
    };
    refusing.add("action", "none");
    Map<String, Object> progress = new LinkedHashMap<String, Object>();
    out = PhoneSteps.run("use the clock", Arrays.asList("open Timer"), new LinkedHashMap<String, String>(),
        new LinkedHashMap<String, String>(), new HashSet<String>(), p, refusing, progress);
    check("picture refused by Jev: handed back, a picture may still help", "handed_back".equals(out.get("status"))
        && Boolean.TRUE.equals(out.get("picture_may_help")) && String.valueOf(out.get("why")).contains("Invalid image")
        && Integer.valueOf(1).equals(progress.get("pictures_refused")) && p.acts.isEmpty());

    // A supplied value on screen: no picture, since a picture cannot hide it.
    snaps[0] = 0;
    Map<String, String> secret = new LinkedHashMap<String, String>();
    secret.put("city", "Pune");
    p = new Pretend(home.replace("Count down", "Pune soon"), next) {
      @Override
      public byte[] picture() {
        snaps[0]++;
        return new byte[]{1};
      }
    };
    out = run(p, new Plan().add("action", "none"), secret, new HashSet<String>(), "open Timer");
    check("picture: never with a hidden value on screen", "handed_back".equals(out.get("status")) && snaps[0] == 0);
    check("ambiguous: handed back", "handed_back".equals(run(new Pretend(home, next),
        new Plan().add("action", "tap", "target", "ambiguous"), "open Timer").get("status")));

    // Results still loading: the fresh screen is asked about again.
    final String loaded = home.replace("Count down", "Loaded");
    p = new Pretend(home, next) {
      @Override
      public String look() throws PhoneSteps.Stopped {
        looks++;
        return looks == 1 ? screen : (screen = loaded);
      }
    };
    Plan jev = new Plan().add("action", "none").add("action", "tap", "target", "e1").add("step_done", 0.6);
    out = run(p, jev, "open Timer");
    check("loading: read again and done", "done".equals(out.get("status"))
        && ((String) jev.states.get(1).get("text")).contains("Loaded"));

    // A final press stays with the assistant.
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "tap", "target", "e2"), "go on");
    check("final word: needs_you", "needs_you".equals(out.get("status")) && p.acts.isEmpty());
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "tap", "target", "e1", "irreversible", 0.7), "go on");
    check("final odds: needs_you", "needs_you".equals(out.get("status")) && p.acts.isEmpty());

    // Enter never in a chat app.
    p = new Pretend(home, next);
    p.app = "com.whatsapp";
    out = run(p, new Plan().add("action", "enter"), "press Enter to show the search results");
    check("enter in a chat: needs_you", "needs_you".equals(out.get("status")) && p.acts.isEmpty());
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "enter", "irreversible", 0.7).add("step_done", 0.9),
        "press Enter to show the search results");
    check("enter for a search goes through", "done".equals(out.get("status")) && p.acts.equals(Arrays.asList("enter")));

    // A switch already right is left alone; one that is off is turned on.
    p = new Pretend(next, next);
    out = run(p, new Plan().add("action", "turn_on", "target", "e3"), "turn on Vibrate");
    check("switch already on: untouched", "done".equals(out.get("status")) && p.acts.isEmpty());
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "turn_on", "target", "e3"), "turn on Vibrate");
    check("switch turned on", "done".equals(out.get("status")) && p.acts.equals(Arrays.asList("turn_on e3@-1")));

    // A password field: hands back before asking.
    jev = new Plan();
    out = run(new Pretend(home.replace("content-desc=\"Label\"", "content-desc=\"Label\" password=\"true\""), next),
        jev, "open Timer");
    check("password: handed back, nothing asked", "handed_back".equals(out.get("status")) && jev.states.isEmpty());

    // Live mode waits at a PIN page itself; with full access a password box is filled in like any other.
    final String locked = home.replace("content-desc=\"Label\"", "content-desc=\"Label\" password=\"true\"");
    final String asksPin = "<hierarchy><node class=\"android.widget.FrameLayout\" package=\"com.example.clock\" bounds=\"[0,0][1080,2400]\">"
        + "<node text=\"Enter your PIN\" bounds=\"[0,100][900,200]\" />"
        + "<node class=\"android.widget.EditText\" password=\"true\" bounds=\"[0,300][900,400]\" /></node></hierarchy>";
    jev = new Plan();
    out = run(new Pretend(asksPin, next) {
      @Override
      public boolean stopsAtPin() {
        return true;
      }
    }, jev, "open Timer");
    check("a PIN page: live mode takes over", LivePin.WHY.equals(out.get("why")) && jev.states.isEmpty());
    out = run(new Pretend(home, next) {
      @Override
      public boolean offLimits() {
        return true;
      }
    }, jev, "open Timer");
    check("a bank without full access: handed back, nothing asked", "this app is private".equals(out.get("why")) && jev.states.isEmpty());
    Map<String, String> word = new LinkedHashMap<String, String>();
    word.put("password", "mango7");
    p = new Pretend(locked, locked) {
      @Override
      public boolean fullAccess() {
        return true;
      }
    };
    jev = new Plan().add("action", "type", "target", "e5", "value", "password").add("step_done", 0.9);
    out = run(p, jev, word, new HashSet<String>(), "type the value named password into Label");
    check("full access: a password is typed, and Jev does not read it", "done".equals(out.get("status"))
        && p.acts.equals(Arrays.asList("type e5@-1 mango7")) && !MiniJson.write(jev.states).contains("mango7"));

    // Values: hidden unless plain; typed into the chosen box.
    String typed = home.replace("text=\"\" content-desc=\"Label\"", "text=\"Pune\" content-desc=\"Label\" focused=\"true\"");
    Map<String, String> values = new LinkedHashMap<String, String>();
    values.put("city", "Pune");
    p = new Pretend(home.replace("Count down", "Pune soon"), typed);
    jev = new Plan().add("action", "type", "target", "e5", "value", "city");
    out = run(p, jev, values, new HashSet<String>(), "type the value named city into Label");
    check("typed into the box", "done".equals(out.get("status")) && p.acts.equals(Arrays.asList("type e5@-1 Pune")));
    check("a value never leaves", !MiniJson.write(jev.states).contains("Pune")
        && MiniJson.write(jev.states).contains("(supplied value) soon"));
    p = new Pretend(home.replace("Count down", "Pune soon"), typed);
    jev = new Plan().add("action", "type", "target", "e5", "value", "city");
    run(p, jev, values, new HashSet<String>(Arrays.asList("city")), "type the value named city into Label");
    check("a plain value stays readable", MiniJson.write(jev.states).contains("Pune soon"));

    // Text that is gone a moment later is typed again, and handed back when it never stays.
    final String empty = home.replace("Count down", "New note");
    p = new Pretend(home, typed) {
      @Override
      public String look() {
        if (acts.size() == 1) screen = empty;
        return screen;
      }
    };
    jev = new Plan().add("action", "type", "target", "e5", "value", "city").add("action", "type", "target", "e5", "value", "city");
    out = run(p, jev, values, new HashSet<String>(), "type the value named city into Label");
    check("text that did not stay is typed again", "done".equals(out.get("status")) && p.acts.size() == 2
        && MiniJson.write(jev.states).contains("the text is not in the box"));
    p = new Pretend(home, typed) {
      @Override
      public String look() {
        if (!acts.isEmpty()) screen = home.replace("Count down", "Try " + acts.size());
        return screen;
      }
    };
    jev = new Plan();
    for (int i = 0; i < 4; i++) jev.add("action", "type", "target", "e5", "value", "city");
    out = run(p, jev, values, new HashSet<String>(), "type the value named city into Label");
    check("text that never stays comes back", "handed_back".equals(out.get("status")) && p.acts.size() == PhoneSteps.TYPE_TRIES
        && String.valueOf(out.get("why")).contains("did not stay"));

    // The step check also answers the next step: two steps, two questions.
    p = new Pretend(home, next);
    jev = new Plan().add("action", "tap", "target", "e1")
        .add("step_done", 0.6, "next_action", "turn_on", "next_target", "e3");
    out = run(p, jev, "open Timer", "turn on Vibrate");
    check("next step carried", "done".equals(out.get("status")) && jev.asked.size() == 2
        && !jev.asked.get(0).containsKey("next_action") && jev.asked.get(1).containsKey("next_target")
        && !jev.states.get(1).containsKey("next_step"));

    // The goal is the mission (operator, 18 Dec 2026): the step's element is missing, so one move toward the goal.
    p = new Pretend(home, next);
    jev = new Plan().add("action", "none").add("action", "tap", "target", "e1")
        .add("step_done", 0.4, "action", "tap", "target", "e1").add("step_done", 0.9);
    progress = new LinkedHashMap<String, Object>();
    out = PhoneSteps.run("use the clock", Arrays.asList("tap Directions"), new LinkedHashMap<String, String>(),
        new LinkedHashMap<String, String>(), new HashSet<String>(), p, jev, progress);
    List<Object> history = (List<Object>) jev.states.get(2).get("history");
    check("goal move: done, marked and remembered", "done".equals(out.get("status"))
        && "tap Group \"Timer\" (toward the goal)".equals(((List<Object>) progress.get("did")).get(0))
        && MiniJson.write(jev.asked.get(1)).contains("Set the step aside") && !jev.asked.get(1).containsKey("step_done")
        && history.size() == 1 && "the goal".equals(((Map<String, Object>) history.get(0)).get("for")));
    check("not on this screen: nothing leads toward the goal either", String.valueOf(run(new Pretend(home, next),
        new Plan().add("action", "tap", "target", "none"), "open Timer").get("why"))
        .equals("not on this screen; nothing here leads toward the goal either"));

    // The history runs across steps.
    p = new Pretend(home, next);
    jev = new Plan().add("action", "tap", "target", "e1")
        .add("step_done", 0.6, "next_action", "tap", "next_target", "e1").add("step_done", 0.9);
    out = run(p, jev, "open Timer", "open Timer again");
    history = (List<Object>) jev.states.get(2).get("history");
    check("history across steps", "done".equals(out.get("status")) && history.size() == 2
        && Integer.valueOf(1).equals(((Map<String, Object>) history.get(0)).get("step"))
        && Integer.valueOf(2).equals(((Map<String, Object>) history.get(1)).get("step")));

    // Going in circles: the same screen acted on a third time.
    p = new Pretend(home, home);
    out = run(p, new Plan().add("action", "scroll_down").add("action", "scroll_down").add("action", "scroll_down"),
        "find the Alarm row");
    check("same screen a third time: circles", "handed_back".equals(out.get("status"))
        && String.valueOf(out.get("why")).contains("third time") && p.acts.size() == 2);

    // Jev's own "going in circles", asked once the job has four actions.
    p = new Pretend(home, null) {
      int moved = 0;

      @Override
      public String act(String kind, PhoneSteps.Item item, String text) throws PhoneSteps.Stopped {
        acts.add(kind);
        screen = home.replace("Count down", "Page " + (++moved));
        return screen;
      }
    };
    jev = new Plan().add("action", "scroll_down").add("action", "scroll_down").add("action", "scroll_down")
        .add("action", "scroll_down").add("circles", 0.9);
    out = run(p, jev, "find the Alarm row");
    check("Jev says circles: handed back", "handed_back".equals(out.get("status"))
        && String.valueOf(out.get("why")).contains("no closer") && p.acts.size() == 4
        && !jev.asked.get(3).containsKey("circles") && jev.asked.get(4).containsKey("circles"));

    // A long job: up to 25 actions in full, then the oldest five at a time as a short summary.
    p = new Pretend(home, null) {
      int moved = 0;

      @Override
      public String act(String kind, PhoneSteps.Item item, String text) throws PhoneSteps.Stopped {
        acts.add(kind);
        screen = home.replace("Count down", "Page " + (++moved));
        return screen;
      }
    };
    jev = new Plan();
    for (int i = 0; i < 26; i++) jev.add("action", "scroll_down");
    jev.add("step_done", 0.9);
    out = run(p, jev, "find the Alarm row");
    Map<String, Object> earlier = (Map<String, Object>) jev.states.get(26).get("earlier");
    check("long job: 25 in full, then 5 summed up", "done".equals(out.get("status"))
        && ((List<Object>) jev.states.get(25).get("history")).size() == 25 && !jev.states.get(25).containsKey("earlier")
        && ((List<Object>) jev.states.get(26).get("history")).size() == 21 && earlier != null
        && Integer.valueOf(5).equals(earlier.get("actions")));
    check("folding five at a time", PhoneSteps.folded(25) == 0 && PhoneSteps.folded(26) == 5
        && PhoneSteps.folded(30) == 5 && PhoneSteps.folded(31) == 10);

    // About three minutes alone: a check-in with the assistant.
    p = new Pretend(home, next) {
      int clock = 0;

      @Override
      public long now() {
        return clock++ == 0 ? 0 : PhoneSteps.MAX_MS + 1;
      }
    };
    out = run(p, new Plan(), "open Timer");
    check("three minutes: check-in", "handed_back".equals(out.get("status"))
        && String.valueOf(out.get("why")).startsWith("check-in"));

    // Stop ends it at once.
    p = new Pretend(home, next);
    p.stopAt = true;
    out = run(p, new Plan().add("action", "tap", "target", "e1"), "open Timer");
    check("stop: stopped", "stopped".equals(out.get("status")));

    // Every move a hand can make (operator, 18 Dec 2026): the same words and the same swipes as phone_steps.py.
    check("drop questions match phone_steps.py",
        parity.get("q5").equals(MiniJson.write(PhoneSteps.dropQuestions(s.items, plainText))));
    check("the look question matches phone_steps.py",
        parity.get("q6").equals(MiniJson.write(PhoneSteps.chosenQuestion(PhoneSteps.describe(s.items.get(0))))));
    check("results read as in phone_steps.py", parity.get("results").equals(
        Arrays.asList(PhoneSteps.CHANGED, PhoneSteps.NOTHING, PhoneSteps.CHOSEN)));
    check("hand-backs read as in phone_steps.py", parity.get("pressed").equals(Arrays.asList(
        PhoneSteps.pressedWhy(PhoneSteps.CHOSEN), PhoneSteps.pressedWhy(PhoneSteps.NOTHING),
        PhoneSteps.pressedWhy("unseen"))));

    // A press that leaves the text as it was (District's times, 18 Dec 2026): a picture decides.
    Snapping still = new Snapping(home, new byte[]{1});
    jev = new Plan().add("action", "tap", "target", "e1").add("chosen", 0.98).add("step_done", 0.4);
    out = run(still, jev, "open Timer");
    check("chosen by its look alone: done, pressed once", "done".equals(out.get("status")) && still.acts.size() == 1
        && still.snaps == 1 && jev.asked.get(1).keySet().equals(new HashSet<String>(Arrays.asList("chosen")))
        && "screen".equals(jev.states.get(1).get("screen_picture"))
        && MiniJson.write(jev.states.get(2)).contains("chosen now") && !jev.states.get(2).containsKey("screen_picture"));
    still = new Snapping(home, new byte[]{1});
    out = run(still, new Plan().add("action", "tap", "target", "e1").add("chosen", 0.98)
        .add("action", "tap", "target", "e1"), "open Timer");
    check("already chosen: never pressed again", String.valueOf(out.get("why")).startsWith("already chosen")
        && still.acts.size() == 1);
    still = new Snapping(home, new byte[]{1});
    jev = new Plan().add("action", "tap", "target", "e1").add("chosen", 0.02).add("action", "tap", "target", "e1");
    out = run(still, jev, "open Timer");
    check("a failed press: a picture was looked at", PhoneSteps.pressedWhy(PhoneSteps.NOTHING).equals(out.get("why"))
        && still.acts.size() == 1 && still.snaps == 1 && jev.states.get(2).containsKey("screen_picture"));
    still = new Snapping(home, null);
    out = run(still, new Plan().add("action", "tap", "target", "e1").add("action", "tap", "target", "e1"), "open Timer");
    check("no picture: not called a failure", PhoneSteps.pressedWhy("unseen").equals(out.get("why"))
        && still.acts.size() == 1);
    still = new Snapping(home, new byte[]{1}) {
      @Override
      public String look() throws PhoneSteps.Stopped {
        looks++;
        return looks == 1 ? screen : (screen = next);
      }
    };
    jev = new Plan().add("action", "tap", "target", "e1").add("step_done", 0.6);
    out = run(still, jev, "open Timer");
    check("a page that comes late is a change", "done".equals(out.get("status")) && still.snaps == 0
        && MiniJson.write(jev.states.get(1)).contains("screen changed"));

    boolean swipesSame = true;
    for (Object c : (List<Object>) parity.get("swipes")) {
      List<Object> sw = (List<Object>) c;
      List<Object> b = (List<Object>) sw.get(1);
      int[] box = b == null ? null : new int[]{num(b.get(0)), num(b.get(1)), num(b.get(2)), num(b.get(3))};
      int[] got = PhoneSteps.swipePoints((String) sw.get(0), box, num(sw.get(2)), num(sw.get(3)));
      List<Object> want = (List<Object>) sw.get(4);
      for (int i = 0; i < 4; i++) swipesSame &= got[i] == num(want.get(i));
    }
    check("swipe points match phone_steps.py", swipesSame && ((List<Object>) parity.get("swipes")).size() >= 9);
    Map<String, Object> lineOf = new LinkedHashMap<String, Object>();
    lineOf.put("step", 2);
    lineOf.put("action", "tap");
    lineOf.put("item", "Button \"Directions\"");
    lineOf.put("result", "screen changed");
    lineOf.put("for", "the goal");
    check("action line matches phone_steps.py", parity.get("line").equals(PhoneSteps.actionLine(lineOf)));
    lineOf.remove("for");
    lineOf.put("item", "");
    check("action line without an element", "step 2: tap -> screen changed".equals(PhoneSteps.actionLine(lineOf)));
    PhoneSteps.Screen boxed = PhoneSteps.readScreen(home);
    check("an element knows its box", Arrays.equals(new int[]{0, 300, 1080, 500}, boxed.items.get(0).box));

    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "long_press", "target", "e1").add("step_done", 0.9), "hold Timer");
    check("press and hold: on the element", "done".equals(out.get("status"))
        && p.acts.equals(Arrays.asList("long_press e1@-1")));
    check("press and hold needs an element", "handed_back".equals(run(new Pretend(home, next),
        new Plan().add("action", "long_press", "target", "none"), "hold Timer").get("status")));
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "swipe_left").add("step_done", 0.9), "next page");
    check("swipe with no element: across the screen", "done".equals(out.get("status"))
        && p.acts.equals(Arrays.asList("swipe_left")));
    p = new Pretend(home, next);
    progress = new LinkedHashMap<String, Object>();
    out = PhoneSteps.run("use the clock", Arrays.asList("pull the panel up"), new LinkedHashMap<String, String>(),
        new LinkedHashMap<String, String>(), new HashSet<String>(), p,
        new Plan().add("action", "swipe_up", "target", "e1").add("step_done", 0.9), progress);
    check("swipe across an element", "done".equals(out.get("status")) && p.acts.equals(Arrays.asList("swipe_up e1@-1"))
        && "swipe_up Group \"Timer\"".equals(((List<Object>) progress.get("did")).get(0)));
    for (String key : new String[]{"home", "recent_apps", "notifications", "quick_settings"}) {
      p = new Pretend(home, next);
      out = run(p, new Plan().add("action", key).add("step_done", 0.9), "go there");
      check(key + ": made with no element", "done".equals(out.get("status")) && p.acts.equals(Arrays.asList(key)));
    }
    // Pressed again, a phone key closes what it opened: once it has landed, the step is done.
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "recent_apps").add("action", "recent_apps"), "show recent apps");
    check("a phone key is not pressed twice", "done".equals(out.get("status"))
        && p.acts.equals(Arrays.asList("recent_apps")));
    // A swipe that may be final (slide to pay, swipe to delete) stays with the assistant.
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "swipe_right", "irreversible", 0.7), "slide to pay");
    check("final swipe: needs_you", "needs_you".equals(out.get("status")) && p.acts.isEmpty()
        && String.valueOf(out.get("why")).contains("swipe"));
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "swipe_left", "target", "e2"), "swipe it away");
    check("swipe on a final word: needs_you", "needs_you".equals(out.get("status")) && p.acts.isEmpty());
    // A drag asks where to drop, in one more question.
    p = new Pretend(home, next);
    jev = new Plan().add("action", "drag", "target", "e1").add("drop", "e3").add("step_done", 0.9);
    progress = new LinkedHashMap<String, Object>();
    out = PhoneSteps.run("use the clock", Arrays.asList("move Timer below Vibrate"), new LinkedHashMap<String, String>(),
        new LinkedHashMap<String, String>(), new HashSet<String>(), p, jev, progress);
    check("drag: dropped where Jev said", "done".equals(out.get("status"))
        && p.acts.equals(Arrays.asList("drag e1@-1 onto e3")) && jev.asked.get(1).size() == 1
        && jev.asked.get(1).containsKey("drop")
        && "drag Group \"Timer\" onto Group \"Vibrate\" (off)".equals(((List<Object>) progress.get("did")).get(0))
        && Integer.valueOf(3).equals(progress.get("jev_calls")));
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "drag", "target", "e1"), "move Timer");
    check("drag with nowhere to drop: handed back", "handed_back".equals(out.get("status")) && p.acts.isEmpty()
        && "not sure where to drop it".equals(out.get("why")));
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "drag", "target", "e1").add("drop", "e2"), "move Timer");
    check("drop on a final word: needs_you", "needs_you".equals(out.get("status")) && p.acts.isEmpty());
    // A finger gesture nobody can make: the step goes back, and nothing is claimed as done.
    final Pretend base = new Pretend(home, next);
    PhoneSteps.Phone noFinger = new PhoneSteps.Phone() {
      @Override
      public String look() throws PhoneSteps.Stopped {
        return base.look();
      }

      @Override
      public String app() {
        return base.app();
      }

      @Override
      public String act(String kind, PhoneSteps.Item item, String text) throws PhoneSteps.Unable {
        throw new PhoneSteps.Unable("this move needs a finger gesture");
      }

      @Override
      public void pause(long ms) {}

      @Override
      public long now() {
        return 0;
      }
    };
    progress = new LinkedHashMap<String, Object>();
    out = PhoneSteps.run("use the clock", Arrays.asList("pull the panel up"), new LinkedHashMap<String, String>(),
        new LinkedHashMap<String, String>(), new HashSet<String>(), noFinger,
        new Plan().add("action", "swipe_up", "target", "e1"), progress);
    check("a gesture nobody can make: handed back", "handed_back".equals(out.get("status"))
        && "this move needs a finger gesture".equals(out.get("why")) && ((List<Object>) progress.get("did")).isEmpty());

    // The server's running summary rides in the state; the one made here fills the gap (operator, 18 Dec 2026).
    final List<Integer> offered = new ArrayList<Integer>();
    final Map<String, Object>[] made = new Map[]{null};
    PhoneSteps.Notes notes = new PhoneSteps.Notes() {
      @Override
      public void offer(String goal, List<Map<String, Object>> history) {
        offered.add(history.size());
      }

      @Override
      public Map<String, Object> latest() {
        return made[0];
      }
    };
    p = new Pretend(home, null) {
      int moved = 0;

      @Override
      public String act(String kind, PhoneSteps.Item item, String text) throws PhoneSteps.Stopped {
        acts.add(kind);
        screen = home.replace("Count down", "Page " + (++moved));
        if (moved == 7) {
          Map<String, Object> m = new LinkedHashMap<String, Object>();
          m.put("text", "Scrolled five pages; no Alarm row yet.");
          m.put("actions", 5);
          made[0] = m;
        }
        return screen;
      }
    };
    jev = new Plan();
    for (int i = 0; i < 31; i++) jev.add("action", "scroll_down");
    jev.add("step_done", 0.9);
    out = PhoneSteps.run("find the Alarm row", Arrays.asList("find the Alarm row"), new LinkedHashMap<String, String>(),
        new LinkedHashMap<String, String>(), new HashSet<String>(), p, jev, new LinkedHashMap<String, Object>(), notes);
    Map<String, Object> late = jev.states.get(31);
    check("summary: offered every five actions", "done".equals(out.get("status"))
        && offered.equals(Arrays.asList(5, 10, 15, 20, 25, 30)));
    check("summary: rides in the state once it has come", !jev.states.get(6).containsKey("summary")
        && "Scrolled five pages; no Alarm row yet.".equals(((Map<String, Object>) jev.states.get(7).get("summary")).get("text")));
    check("summary: covers the folded actions, so the one made here is left out",
        ((List<Object>) jev.states.get(26).get("history")).size() == 21 && !jev.states.get(26).containsKey("earlier")
            && jev.states.get(26).containsKey("summary"));
    check("summary: a late one leaves the gap to the one made here", late.containsKey("summary")
        && Integer.valueOf(10).equals(((Map<String, Object>) late.get("earlier")).get("actions")));

    checkpoints();
    checkFixes();
    guided();
    ordinaryWords();
    waits();

    // Answers that were not offered are refused.
    Map<String, Object> qs = PhoneSteps.questionsFor(s.items, none, plainText, "");
    boolean refused = false;
    try {
      PhoneSteps.check("{\"answers\":{\"action\":{\"choice\":\"fly\",\"probabilities\":{\"fly\":1}}}}", qs);
    } catch (PhoneSteps.Unavailable e) {
      refused = true;
    }
    check("an answer that was not offered is refused", refused);

    // MiniJson round trip.
    Object back = MiniJson.parse("{\"a\":[1,2.5,\"x\\\"y\\n\",true,null],\"b\":{}}");
    check("json round trip", "{\"a\":[1,2.5,\"x\\\"y\\n\",true,null],\"b\":{}}".equals(MiniJson.write(back)));

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }
}
