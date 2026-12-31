package com.personalagentos.voiceinbox;

import java.net.SocketTimeoutException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * The channel of quick hands on the phone: post, take one message, do its operation, post the answer, until the server
 * says the job has ended. The app ends it itself when live mode stops, words come, the phone locks, or a private app,
 * a password box or a PIN page is in front; nothing more is read or done then. The twin of Hands in mac/live_mac.py.
 * No Android types: PhoneJobRunner.Quick is the phone.
 */
final class HandsChannel {

  private static final int OUTLINE_MOST = 60_000, PICTURE_MOST = 800_000, BUTTON_MOST = 60;
  private static final int LONGEST_MOST = 1280, LONGEST_LEAST = 64;
  /** A screen between two pages has no window for a moment. */
  private static final int READ_TRIES = 5;

  /** One post to the server, over a connection that is kept; null when nobody is signed in. */
  interface Link {
    String post(String json, int waitMs) throws Exception;
  }

  /** What the person does meanwhile, and what they see. */
  interface Person {
    /** Live mode is off, or another request took over. */
    boolean over();
    /** They said something about this. */
    boolean added();
    boolean locked();
    void show(String line);
    String label(String pkg);
  }

  /** A picture, its size, and the screen's. */
  static final class Picture {
    final byte[] data;
    /** The part of the screen it shows: where it begins, and its size there. */
    final int left, top;
    final int width, height, w, h;
    /** The size of the picture itself: for a part, the frame round it counts. */
    final int wide, high;

    Picture(byte[] data, int width, int height, int left, int top, int w, int h, int wide, int high) {
      this.data = data;
      this.width = width;
      this.height = height;
      this.left = left;
      this.top = top;
      this.w = w;
      this.h = h;
      this.wide = wide;
      this.high = high;
    }
  }

  /** The phone's moves (PhoneJobRunner.Quick). A move answers "done", or why not. */
  interface Phone {
    PhoneSteps.Screen read() throws PhoneSteps.Stopped;
    /** The package in front at the last read. */
    String app();
    int[] size();
    boolean offLimits();
    LivePin gate(PhoneSteps.Screen screen);
    String tap(int x, int y, String label) throws PhoneSteps.Stopped;
    /** ms: how long the finger stays down; 0 for the usual time. */
    String longPress(int x, int y, int ms) throws PhoneSteps.Stopped;
    String doubleTap(int x, int y) throws PhoneSteps.Stopped;
    /** x below 0: into the field that has the keys. What the field then holds, or null when it cannot be read. */
    String type(int x, int y, String text, boolean replace) throws PhoneSteps.Stopped, PhoneSteps.Unable;
    String key(String name) throws PhoneSteps.Stopped;
    String swipe(int x1, int y1, int x2, int y2) throws PhoneSteps.Stopped;
    String drag(int x1, int y1, int x2, int y2) throws PhoneSteps.Stopped;
    /** part: {left, top, w, h} on the screen to take only that, or null for all of it. */
    Picture picture(int longest, boolean png, int[] part) throws PhoneSteps.Stopped;
    void end();
  }

  /** The job ends from this side. */
  private static final class Halt extends Exception {
    Halt(String why) {
      super(why);
    }
  }

  private final Link link;
  private final Phone phone;
  private final Person person;
  private final Map<String, Object> head;
  private final String job, said;
  private final int waitMs;
  private final HandsRules rules = new HandsRules();
  private boolean started;

  private HandsChannel(Link link, Phone phone, Person person, Map<String, Object> head, String job, int silenceS, String said) {
    this.link = link;
    this.phone = phone;
    this.person = person;
    this.head = head;
    this.job = job;
    this.said = said;
    this.waitMs = silenceS * 1000;
  }

  /**
   * One job. head: what every post carries. phone: null when it could not be had. said: the why when words came. The
   * result in the words of the next step; null when live mode stopped.
   */
  static Map<String, Object> run(Link link, Phone phone, Person person, Map<String, Object> head, String job, int silenceS,
      String said) {
    HandsChannel channel = new HandsChannel(link, phone, person, head, job, silenceS, said);
    try {
      return channel.work();
    } finally {
      if (phone != null) phone.end();
    }
  }

  private Map<String, Object> work() {
    Map<String, Object> answer = null;
    while (true) {
      try {
        stops();
        if (phone == null) throw new Halt("the phone is busy with another job");
        Map<String, Object> message = post(answer);
        answer = null;
        if (message == null) return handedBack("the link to the assistant was lost");
        Map<String, Object> end = LiveText.map(message, "end");
        if (end != null) return ended(end);
        Map<String, Object> start = LiveText.map(message, "start");
        Map<String, Object> op = LiveText.map(message, "op");
        if (start != null) {
          rules.start(start);
          started = true;
          show(LiveText.text(start, "show"));
        } else if (op != null) {
          stops();
          answer = operate(op);
        } else if (Boolean.TRUE.equals(message.get("wait"))) {
          show(LiveText.text(message, "show"));
        } else {
          return handedBack("the assistant did not go on");
        }
      } catch (Halt e) {
        halt(e.getMessage());
        return person.over() ? null : handedBack(e.getMessage());
      } catch (PhoneSteps.Stopped e) {
        halt(e.getMessage());
        return person.over() ? null : handedBack(e.getMessage());
      }
    }
  }

  private void stops() throws Halt {
    if (person.over()) throw new Halt("live mode was stopped");
    if (person.added()) throw new Halt(said);
    if (person.locked()) throw new Halt("the phone is locked");
  }

  private void show(String line) {
    if (!line.isEmpty()) person.show(line);
  }

  private Map<String, Object> body() {
    Map<String, Object> body = new LinkedHashMap<String, Object>(head);
    body.put("job", job);
    return body;
  }

  /** The server's message; null when the link is lost. A post without an answer to an operation is tried once more. */
  @SuppressWarnings("unchecked")
  private Map<String, Object> post(Map<String, Object> answer) {
    Map<String, Object> body = body();
    if (answer != null) body.put("answer", answer);
    String json = MiniJson.write(body);
    for (int attempt = 0; ; attempt++) {
      try {
        String reply = link.post(json, waitMs);
        Object parsed = reply == null ? null : MiniJson.parse(reply);
        return parsed instanceof Map ? (Map<String, Object>) parsed : null;
      } catch (SocketTimeoutException e) {
        return null;
      } catch (Exception e) {
        if (answer != null || attempt > 0) return null;
      }
    }
  }

  private void halt(String why) {
    Map<String, Object> body = body();
    body.put("halt", why);
    try {
      link.post(MiniJson.write(body), waitMs);
    } catch (Exception e) {
      // The server ends a job it hears nothing of.
    }
  }

  private Map<String, Object> result(String status, String why) {
    Map<String, Object> out = new LinkedHashMap<String, Object>();
    out.put("status", status);
    out.put("why", why);
    out.put("hands_job", job);
    return out;
  }

  private Map<String, Object> handedBack(String why) {
    return result("handed_back", why);
  }

  private Map<String, Object> ended(Map<String, Object> end) throws PhoneSteps.Stopped, Halt {
    Map<String, Object> out = result(LiveText.text(end, "status"), LiveText.text(end, "why"));
    String button = LiveText.text(end, "button");
    Integer x = number(end, "x"), y = number(end, "y");
    if ("needs_you".equals(out.get("status")) && x != null && y != null) {
      // The press on a yes compares this very text, so it is read again from the place.
      button = buttonAt(x, y, button);
      if (button == null) return handedBack("the button moved while it was being looked at");
    }
    if (!button.isEmpty()) out.put("button", LiveText.clip(button, BUTTON_MOST));
    for (String name : new String[]{"x", "y", "key"}) if (end.get(name) != null) out.put(name, end.get(name));
    return out;
  }

  /** What LiveModeService reads as that button's label; the one the server named, else the smallest there. */
  private String buttonAt(int x, int y, String named) throws PhoneSteps.Stopped, Halt {
    PhoneSteps.Item found = null;
    boolean same = false;
    for (PhoneSteps.Item item : screen().items) {
      int[] b = item.box;
      if (x < b[0] || x >= b[2] || y < b[1] || y >= b[3]) continue;
      boolean is = HandsRules.fold(HandsRules.name(item)).equals(HandsRules.fold(named));
      if (found == null || is && !same || is == same && (long) (b[2] - b[0]) * (b[3] - b[1])
          < (long) (found.box[2] - found.box[0]) * (found.box[3] - found.box[1])) {
        found = item;
        same = is;
      }
    }
    if (found == null) return null;
    return found.name.isEmpty() ? PhoneSteps.describe(found) : found.name;
  }

  // --- One operation -------------------------------------------------------------------

  private static Integer number(Map<String, Object> from, String name) {
    Object value = from == null ? null : from.get(name);
    return value instanceof Number ? (int) Math.round(((Number) value).doubleValue()) : null;
  }

  private static void fail(Map<String, Object> answer, String why) {
    answer.put("ok", false);
    answer.put("why", why);
  }

  private static void done(Map<String, Object> answer, Map<String, Object> data) {
    answer.put("ok", true);
    answer.put("data", data);
  }

  private static void moved(Map<String, Object> answer, String made, Map<String, Object> data) {
    if ("done".equals(made)) done(answer, data);
    else fail(answer, made);
  }

  private static void judged(Map<String, Object> answer, HandsRules.Verdict v) {
    if (v.error != null) {
      if (v.moved) answer.put("moved", true);
      fail(answer, v.error);
      return;
    }
    Map<String, Object> refused = new LinkedHashMap<String, Object>();
    refused.put("kind", v.refused);
    refused.put("button", v.button);
    if (v.x >= 0) {
      refused.put("x", v.x);
      refused.put("y", v.y);
    }
    if (v.key != null) refused.put("key", v.key);
    answer.put("ok", false);
    answer.put("refused", refused);
  }

  private static Map<String, Object> spent(HandsRules.Verdict v) {
    Map<String, Object> data = new LinkedHashMap<String, Object>();
    if (v.spent) data.put("spent", true);
    return data;
  }

  /** The screen as it is; ends the job where nothing may be read or done. */
  private PhoneSteps.Screen screen() throws Halt, PhoneSteps.Stopped {
    PhoneSteps.Screen screen = phone.read();
    for (int i = 1; screen == null && i < READ_TRIES; i++) {
      try {
        Thread.sleep(100);
      } catch (InterruptedException e) {
        break;
      }
      stops();
      screen = phone.read();
    }
    if (screen == null) throw new Halt("the screen cannot be read");
    if (phone.offLimits()) throw new Halt("a private app is in front");
    if (LiveText.password(screen) || screen.focus != null && screen.focus.password) throw new Halt("a password box is on the screen");
    // Not LivePin.WHY: that one is a job's, whose steps go on afterwards.
    if (phone.gate(screen) != null) throw new Halt("the phone asks for a PIN or a finger");
    return screen;
  }

  private Map<String, Object> operate(Map<String, Object> op) throws Halt, PhoneSteps.Stopped {
    long began = System.nanoTime();
    Map<String, Object> answer = new LinkedHashMap<String, Object>();
    answer.put("id", op.get("id"));
    answer.put("ok", false);
    answer.put("ms", 0L);
    String name = LiveText.text(op, "name");
    Map<String, Object> args = LiveText.map(op, "args");
    if (args == null) args = new LinkedHashMap<String, Object>();
    try {
      if ("hold".equals(name)) fail(answer, "this app cannot hold");
      else if (!started && !"elements".equals(name) && !"picture".equals(name)) fail(answer, "no run has started");
      else act(answer, name, args, op.get("free"), screen());
    } catch (PhoneSteps.Unable e) {
      fail(answer, e.getMessage());
    } catch (RuntimeException e) {
      fail(answer, "the phone app failed: " + e.getClass().getSimpleName());
    }
    answer.put("ms", (System.nanoTime() - began) / 1_000_000);
    return answer;
  }

  private void act(Map<String, Object> answer, String name, Map<String, Object> args, Object free, PhoneSteps.Screen screen)
      throws PhoneSteps.Stopped, PhoneSteps.Unable {
    int[] size = phone.size();
    String pkg = phone.app();
    String app = HandsRules.app(pkg, person.label(pkg), screen.items, size[1]);
    HandsRules.Clearing c = new HandsRules.Clearing(app, free, args.get("names"));
    Integer x = number(args, "x"), y = number(args, "y");
    String label = LiveText.text(args, "label");
    if ("elements".equals(name)) {
      done(answer, reading(screen, app, size));
    } else if ("picture".equals(name)) {
      picture(answer, args);
    } else if ("press".equals(name)) {
      if (x == null || y == null) {
        fail(answer, "a press needs a place");
        return;
      }
      Integer times = number(args, "times");
      boolean longer = Boolean.TRUE.equals(args.get("long")), twice = !longer && times != null && times > 1;
      HandsRules.Verdict v = rules.press(screen, c, x, y, label, twice);
      if (!v.go) {
        judged(answer, v);
        return;
      }
      Integer held = number(args, "held");
      int ms = held == null ? 0 : Math.min(3000, Math.max(50, held));
      String made = longer ? phone.longPress(x, y, ms) : twice ? phone.doubleTap(x, y) : phone.tap(x, y, label);
      Map<String, Object> data = spent(v);
      data.put("label", v.label);
      moved(answer, made, data);
    } else if ("type".equals(name)) {
      type(answer, args, screen, c, x, y, label);
    } else if ("key".equals(name)) {
      key(answer, args, screen, c);
    } else if ("drag".equals(name)) {
      Integer x1 = number(args, "x1"), y1 = number(args, "y1"), x2 = number(args, "x2"), y2 = number(args, "y2");
      if (x1 == null || y1 == null || x2 == null || y2 == null) {
        fail(answer, "a drag needs two places");
        return;
      }
      HandsRules.Verdict v = rules.drag(screen, c.ends(args.get("bare")), x1, y1, x2, y2);
      if (!v.go) judged(answer, v);
      else moved(answer, phone.drag(x1, y1, x2, y2), spent(v));
    } else if ("scroll".equals(name)) {
      scroll(answer, number(args, "dy"), x, y, size);
    } else {
      fail(answer, "no such operation on the phone");
    }
  }

  /** The finger goes the other way than the page. A very short swipe would be a tap, so it is never that short. */
  private void scroll(Map<String, Object> answer, Integer dy, Integer x, Integer y, int[] size) throws PhoneSteps.Stopped {
    if (dy == null) {
      fail(answer, "a scroll needs dy");
      return;
    }
    Map<String, Object> data = new LinkedHashMap<String, Object>();
    if (dy == 0) {
      done(answer, data);
      return;
    }
    int w = size[0], h = size[1];
    int top = h * 15 / 100, bottom = h * 85 / 100;
    int length = Math.min(bottom - top, Math.max(h / 10, Math.abs(dy)));
    int middle = Math.max(top + length / 2, Math.min(bottom - (length - length / 2), y == null ? h / 2 : y));
    int low = middle + (length - length / 2), high = middle - length / 2;
    int across = x == null ? w / 2 : Math.max(1, Math.min(w - 2, x));
    moved(answer, phone.swipe(across, dy > 0 ? low : high, across, dy > 0 ? high : low), data);
  }

  private void type(Map<String, Object> answer, Map<String, Object> args, PhoneSteps.Screen screen, HandsRules.Clearing c,
      Integer x, Integer y, String label) throws PhoneSteps.Stopped, PhoneSteps.Unable {
    String text = HandsRules.typed(LiveText.text(args, "text"));
    HandsRules.Verdict v = rules.type(screen, c, x, y, label, text);
    if (!v.go) {
      judged(answer, v);
      return;
    }
    boolean placed = x != null && y != null;
    Map<String, Object> data = spent(v);
    data.put("value", phone.type(placed ? x : -1, placed ? y : -1, text, Boolean.TRUE.equals(args.get("replace"))));
    done(answer, data);
  }

  private void key(Map<String, Object> answer, Map<String, Object> args, PhoneSteps.Screen screen, HandsRules.Clearing c)
      throws PhoneSteps.Stopped {
    String keys = LiveText.text(args, "keys"), name = HandsRules.key(keys);
    if (name == null) {
      fail(answer, HandsRules.NO_KEY);
      return;
    }
    HandsRules.Verdict meant = rules.marked(screen, name, args.get("free"), args.get("on"), Boolean.TRUE.equals(args.get("unfocused")));
    if (!meant.go) {
      judged(answer, meant);
      return;
    }
    Map<String, Object> data = new LinkedHashMap<String, Object>();
    if ("enter".equals(name)) {
      HandsRules.Verdict v = rules.enter(screen, c, Boolean.TRUE.equals(args.get("unfocused")));
      if (!v.go) {
        judged(answer, v);
        return;
      }
      data = spent(v);
    }
    moved(answer, phone.key(name), data);
  }

  private static Map<String, Object> reading(PhoneSteps.Screen screen, String app, int[] size) {
    List<Object> items = new ArrayList<Object>();
    Set<String> listed = new HashSet<String>();
    for (PhoneSteps.Item i : screen.items) {
      if (items.size() >= HandsRules.ITEMS_MOST) break;
      listed.add(i.id);
      Map<String, Object> item = new LinkedHashMap<String, Object>();
      item.put("id", i.id);
      item.put("role", i.role);
      item.put("name", HandsRules.name(i));
      String whole = HandsRules.whole(i);
      if (whole.length() > HandsRules.LABEL_MOST || HandsRules.endless(i)) {
        item.put("whole", whole.length() > HandsRules.WHOLE_MOST ? whole.substring(0, HandsRules.WHOLE_MOST) : whole);
      }
      if (HandsRules.endless(i)) item.put("endless", true);
      if (i.sends != null) item.put("sends", i.sends);
      item.put("x", (i.box[0] + i.box[2]) / 2);
      item.put("y", (i.box[1] + i.box[3]) / 2);
      item.put("w", i.box[2] - i.box[0]);
      item.put("h", i.box[3] - i.box[1]);
      if (HandsRules.value(i) != null) item.put("value", HandsRules.value(i));
      if (i.on != null) item.put("on", i.on);
      if (listed.contains(i.up)) item.put("up", i.up);
      if (i.disabled) item.put("disabled", true);
      if (i.focused) item.put("focused", true);
      if (i.password) item.put("secure", true);
      if (HandsRules.isFinal(i)) item.put("final", true);
      items.add(item);
    }
    String outline = screen.outline;
    if (outline.length() > OUTLINE_MOST) {
      int cut = outline.lastIndexOf('\n', OUTLINE_MOST);
      outline = outline.substring(0, cut > 0 ? cut : OUTLINE_MOST) + "\n(more: scroll or seek)";
    }
    Map<String, Object> out = new LinkedHashMap<String, Object>();
    out.put("app", app);
    out.put("w", size[0]);
    out.put("h", size[1]);
    out.put("items", items);
    out.put("outline", outline);
    if (HandsRules.full(screen)) out.put("full", true);
    // Only one that is no item: the server finds the others by their mark.
    PhoneSteps.Item focus = HandsRules.keyed(screen);
    if (focus != null && focus == screen.focus) {
      Map<String, Object> has = new LinkedHashMap<String, Object>();
      has.put("role", focus.role);
      has.put("name", HandsRules.name(focus));
      out.put("focus", has);
    }
    return out;
  }

  private void picture(Map<String, Object> answer, Map<String, Object> args) throws PhoneSteps.Stopped {
    Integer asked = number(args, "longest");
    int longest = Math.max(LONGEST_LEAST, Math.min(LONGEST_MOST, asked == null ? 800 : asked));
    boolean png = Boolean.TRUE.equals(args.get("png"));
    int[] part = null;
    if (args.get("box") != null) {
      int[] size = phone.size();
      part = HandsRules.part(args.get("box"), size[0], size[1]);
      if (part == null) {
        fail(answer, HandsRules.NO_PART);
        return;
      }
    }
    for (int tries = 0; tries <= 3; tries++, longest = longest * 7 / 10) {
      Picture shot = phone.picture(longest, png, part);
      if (shot == null) break;
      String data = Base64.getEncoder().encodeToString(shot.data);
      if (data.length() > PICTURE_MOST) continue;
      Map<String, Object> out = new LinkedHashMap<String, Object>();
      out.put("data", data);
      out.put("type", png ? "png" : "jpeg");
      out.put("width", shot.width);
      out.put("height", shot.height);
      out.put("left", shot.left);
      out.put("top", shot.top);
      out.put("w", shot.w);
      out.put("h", shot.h);
      if (part != null) {
        out.put("wide", shot.wide);
        out.put("high", shot.high);
      }
      out.put("age_ms", 0);
      done(answer, out);
      return;
    }
    fail(answer, "no picture could be taken");
  }
}
