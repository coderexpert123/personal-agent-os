package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The wall of quick hands on the phone: what a program may press, type and enter. The server says which final presses
 * the person said yes to, and with each operation what is free for it and which names it has judged; every operation
 * is judged here, against a reading of the screen taken for it (PhoneSteps.readScreen with the disabled ones). The
 * twin of the wall in mac/live_mac.py. No Android types:
 * HandsRulesTest runs it.
 */
final class HandsRules {

  static final int LABEL_MOST = 200;
  /** As much of a cut name as a reading sends beside it. */
  static final int WHOLE_MOST = 1000;
  /** As many items as a reading sends; with more, the server has not seen the whole screen. */
  static final int ITEMS_MOST = 400;
  private static final String TOO_MUCH = "there is too much on this screen to check it: scroll or open a smaller part";
  private static final String ONCE = "a button like this is pressed once, not twice";
  private static final String LINE_END = "a line end may send it here: type it without";
  private static final String NOT_CLEARED = "this key was not cleared";
  private static final String NO_FOCUS = "nothing is known to have the keys: press the button or the field instead";
  private static final String CHROME = "com.android.chrome";
  private static final Set<String> BROWSERS = new HashSet<String>(Arrays.asList(CHROME, "com.chrome.beta", "com.chrome.dev",
      "org.mozilla.firefox", "com.brave.browser", "com.microsoft.emmx", "com.sec.android.app.sbrowser", "com.opera.browser",
      "com.vivaldi.browser", "com.duckduckgo.mobile.android"));
  private static final Pattern HOST = Pattern.compile(
      "^(?:(?:[\\p{L}\\p{N}-]+\\.)+\\p{L}{2,}|(?:\\d{1,3}\\.){3}\\d{1,3}|localhost)(?::\\d{1,5})?$");

  /** What to do with an operation: go, or an error, or a refusal. */
  static final class Verdict {
    boolean go, spent;
    String error;
    /** Something the server has not judged lies there now; error says what. */
    boolean moved;
    /** "final" or "spent", with the button and the place. */
    String refused, button, key;
    int x = -1, y = -1;
    /** What a press names; "" where nothing named is. */
    String label = "";

    private static Verdict go() {
      Verdict v = new Verdict();
      v.go = true;
      return v;
    }

    private static Verdict error(String why) {
      Verdict v = new Verdict();
      v.error = why;
      return v;
    }

    private static Verdict refused(String kind, String button, int x, int y) {
      Verdict v = new Verdict();
      v.refused = kind;
      v.button = button;
      v.x = x;
      v.y = y;
      return v;
    }
  }

  /** One yes: these labels, or Enter in one field, left times in all. */
  private static final class Yes {
    final Set<String> labels = new HashSet<String>();
    String in;
    int left;
  }

  /** What one operation is judged with: it holds for that operation alone. */
  static final class Clearing {
    final String app;
    private final List<?> free;
    private final Set<String> names = new HashSet<String>();
    /** The server sent names, if only an empty list. */
    private final boolean named;
    /** A drag says for each end whether something nameless was let through there; null: "" among the names says it. */
    private Object ends;

    Clearing ends(Object bare) {
      ends = bare;
      return this;
    }

    Clearing(String app, Object free, Object names) {
      this.app = app;
      this.free = free instanceof List ? (List<?>) free : Collections.emptyList();
      this.named = names instanceof List;
      if (names instanceof List) for (Object name : (List<?>) names) this.names.add(fold(String.valueOf(name)));
    }
  }

  private String app = "";
  /** The server of this job sends "" among the names: said at the start of a run. */
  private boolean knows;
  private final List<Yes> approved = new ArrayList<Yes>();

  static String fold(String text) {
    if (text == null) return "";
    String s = text.length() > LABEL_MOST ? text.substring(0, LABEL_MOST) : text;
    return s.toLowerCase(Locale.ROOT).replaceAll("\\s+", " ").trim();
  }

  /** A new run: its yeses replace the earlier ones. */
  HandsRules start(Map<?, ?> start) {
    app = text(start, "app");
    knows = Boolean.TRUE.equals(start.get("nameless"));
    approved.clear();
    Object entries = start.get("approved");
    if (entries instanceof List) {
      for (Object o : (List<?>) entries) {
        if (!(o instanceof Map)) continue;
        Map<?, ?> entry = (Map<?, ?>) o;
        Yes yes = new Yes();
        yes.left = entry.get("times") instanceof Number ? ((Number) entry.get("times")).intValue() : 0;
        if ("enter".equals(entry.get("key"))) {
          yes.in = fold(text(entry, "in"));
        } else if (entry.get("labels") instanceof List) {
          for (Object label : (List<?>) entry.get("labels")) yes.labels.add(fold(String.valueOf(label)));
          yes.labels.remove("");
        }
        approved.add(yes);
      }
    }
    return this;
  }

  private static String text(Map<?, ?> from, String name) {
    Object value = from.get(name);
    return value instanceof String ? (String) value : "";
  }

  // --- What lies under a place ---------------------------------------------------------

  private static boolean holds(PhoneSteps.Item i, int x, int y) {
    return x >= i.box[0] && x < i.box[2] && y >= i.box[1] && y < i.box[3];
  }

  private static long area(PhoneSteps.Item i) {
    return (long) (i.box[2] - i.box[0]) * (i.box[3] - i.box[1]);
  }

  /**
   * What a press at this place may reach, smallest first: every item there but those the smallest one is inside of,
   * along the page's tree. Such a one stays only for a final word that nothing usable inside it says. A bigger thing
   * that merely lies over it stays: the press may reach that instead.
   */
  private static List<PhoneSteps.Item> at(List<PhoneSteps.Item> items, int x, int y) {
    List<PhoneSteps.Item> here = new ArrayList<PhoneSteps.Item>();
    Map<String, PhoneSteps.Item> byId = new HashMap<String, PhoneSteps.Item>();
    for (PhoneSteps.Item item : items) {
      byId.put(item.id, item);
      if (holds(item, x, y)) here.add(item);
    }
    Collections.sort(here, new Comparator<PhoneSteps.Item>() {
      @Override
      public int compare(PhoneSteps.Item a, PhoneSteps.Item b) {
        return Long.compare(area(a), area(b));
      }
    });
    Set<String> around = new HashSet<String>();
    for (PhoneSteps.Item item : here) {
      if (area(item) != area(here.get(0))) break;
      boolean named = !name(item).isEmpty();
      for (String up = item.up; byId.containsKey(up) && !around.contains(up); up = byId.get(up).up) {
        // A thing without a name goes by the nearest named one around it.
        if (!named && !name(byId.get(up)).isEmpty()) named = true;
        else around.add(up);
      }
    }
    List<PhoneSteps.Item> out = new ArrayList<PhoneSteps.Item>();
    for (PhoneSteps.Item item : here) {
      if (area(item) == area(here.get(0)) || !around.contains(item.id) || saysMore(item, items, byId)) out.add(item);
    }
    return out;
  }

  /** Has its name a final word that none of the usable items inside it has in theirs? */
  private static boolean saysMore(PhoneSteps.Item outer, List<PhoneSteps.Item> items, Map<String, PhoneSteps.Item> byId) {
    Set<String> more = PhoneSteps.finalsIn(sent(outer));
    for (PhoneSteps.Item item : items) {
      if (more.isEmpty()) return false;
      if (inside(item, outer, byId)) more.removeAll(PhoneSteps.finalsIn(sent(item)));
    }
    return !more.isEmpty();
  }

  private static boolean inside(PhoneSteps.Item item, PhoneSteps.Item outer, Map<String, PhoneSteps.Item> byId) {
    Set<String> seen = new HashSet<String>();
    for (String up = item.up; byId.containsKey(up) && seen.add(up); up = byId.get(up).up) {
      if (up.equals(outer.id)) return true;
    }
    return false;
  }

  /**
   * Is the thing on top at this place one without a name? The dump says nothing of depth but its order: what comes later
   * is drawn over what came before, and a thing over what holds it. A nameless part of a named item goes by that item,
   * which then has to be one the server cleared.
   */
  private Verdict nameless(PhoneSteps.Screen screen, Clearing c, int x, int y) {
    return nameless(screen, c, x, y, c.names.contains(""));
  }

  private Verdict nameless(PhoneSteps.Screen screen, Clearing c, int x, int y, boolean let) {
    // From a server that does not send "", only a name that was cleared here says that nothing nameless lay on top.
    if (knows ? !c.named : c.names.isEmpty()) return null;
    Map<String, PhoneSteps.Item> byId = new HashMap<String, PhoneSteps.Item>();
    for (PhoneSteps.Item item : screen.items) byId.put(item.id, item);
    PhoneSteps.Item top = null;
    for (PhoneSteps.Item item : screen.items) {
      // Not one that holds the thing found so far: that lies under it.
      if (holds(item, x, y) && (top == null || !inside(top, item, byId))) top = item;
    }
    Set<String> seen = new HashSet<String>();
    PhoneSteps.Item by = top;
    while (by != null && name(by).isEmpty() && seen.add(by.id)) by = byId.get(by.up);
    // One with its own name is judged by name already. "": something nameless was let through here; without it, what
    // lies on top now came after the last reading.
    if (top == null || !name(top).isEmpty() || knows && let || by != null && c.names.contains(fold(name(by)))) return null;
    Verdict v = Verdict.error("something without a name is there now");
    v.moved = true;
    return v;
  }

  /**
   * What an item is called for a program and for a yes: its label, never what it holds. A field: its description, else
   * its hint. A list or slider: its text. Items of a whole reading.
   */
  static String name(PhoneSteps.Item item) {
    if (item.field) return flat(item.said[1].trim().isEmpty() ? item.said[2] : item.said[1]);
    if (chooses(item)) return flat(item.said[0]);
    return clip(item.name);
  }

  /** What it holds; null when it is nothing that holds something. */
  static String value(PhoneSteps.Item item) {
    if (item.password) return null;
    if (item.field) return item.holds;
    return chooses(item) ? flat(item.said[1]) : null;
  }

  private static boolean chooses(PhoneSteps.Item item) {
    return "Select".equals(item.role) || "Slider".equals(item.role);
  }

  private static String flat(String text) {
    return clip(text.trim().replaceAll("\\s+", " "));
  }

  /** The name before it is cut at 200: what the item is called, never what a field holds. */
  static String whole(PhoneSteps.Item item) {
    String said = item.field ? item.said[1].trim().isEmpty() ? item.said[2] : item.said[1]
        : chooses(item) ? item.said[0] : item.raw;
    return said.trim().replaceAll("\\s+", " ");
  }

  /** Longer than what is sent beside a cut name, or cut before it got here. */
  static boolean endless(PhoneSteps.Item item) {
    return item.unread || whole(item).length() > WHOLE_MOST;
  }

  /** The longest form of the name that a reading sends. */
  private static String sent(PhoneSteps.Item item) {
    String whole = whole(item);
    if (whole.length() <= LABEL_MOST) return name(item);
    return whole.length() > WHOLE_MOST ? whole.substring(0, WHOLE_MOST) : whole;
  }

  /** The name a press is judged by. A slider without a text goes by its description, so none is pressed unjudged. */
  private static String judgedBy(PhoneSteps.Item item) {
    String name = name(item);
    return name.isEmpty() && "Slider".equals(item.role) ? flat(item.said[1]) : name;
  }

  /** A press on it may be final; on a text field it only takes the cursor. The whole raw name counts. */
  static boolean isFinal(PhoneSteps.Item item) {
    // A name that could not be read to its end may say anything further on.
    return !item.field && (endless(item) || PhoneSteps.finalWord(item.raw) || PhoneSteps.finalWord(judgedBy(item)));
  }

  private static String clip(String name) {
    return name.length() > LABEL_MOST ? name.substring(0, LABEL_MOST) : name;
  }

  private static String called(PhoneSteps.Item item) {
    String name = name(item);
    return name.isEmpty() ? "that" : name;
  }

  /** There is more on the screen than a reading holds. */
  static boolean full(PhoneSteps.Screen screen) {
    return screen.cut || screen.items.size() > ITEMS_MOST;
  }

  // --- A part of the screen as a picture ------------------------------------------------

  static final String NO_PART = "no such part of the screen";

  /**
   * The part {left, top, w, h} of a width by height screen that a box {left, top, w, h} in screen pixels names, clipped
   * to the screen; null when it is no box, is empty or lies outside.
   */
  static int[] part(Object box, int width, int height) {
    if (!(box instanceof Map)) return null;
    Map<?, ?> named = (Map<?, ?>) box;
    Long left = pixels(named.get("left")), top = pixels(named.get("top")), w = pixels(named.get("w")), h = pixels(named.get("h"));
    if (left == null || top == null || w == null || h == null || w <= 0 || h <= 0) return null;
    long x = Math.max(0, left), y = Math.max(0, top), right = Math.min(width, left + w), bottom = Math.min(height, top + h);
    return right <= x || bottom <= y ? null : new int[]{(int) x, (int) y, (int) (right - x), (int) (bottom - y)};
  }

  /** A number of screen pixels, held far inside what two of them can be added in; null when it is no number. */
  private static Long pixels(Object value) {
    return value instanceof Number ? Math.round(Math.max(-1e9, Math.min(1e9, ((Number) value).doubleValue()))) : null;
  }

  /** How much a picture of w by h is made smaller so that its longest side is at most longest: never larger. */
  static float scale(int longest, int w, int h) {
    return Math.min(1f, longest / (float) Math.max(w, h));
  }

  /** A part is given with sides of at least this: the judge refuses a picture with a side under about 300. */
  static final int PART_LEAST = 320;

  /**
   * How a part of w by h is given: {across, down, wide, high}. The part is across by down, enlarged until its shorter side is
   * PART_LEAST as far as its longer side stays within longest, or made smaller to that; the picture is wide by high, and
   * what the part leaves free of it is a frame.
   */
  static int[] framed(int w, int h, int longest) {
    float scale = Math.max(1f, Math.min(PART_LEAST / (float) Math.min(w, h), longest / (float) Math.max(w, h)));
    scale = Math.min(scale, longest / (float) Math.max(w, h));
    int across = Math.max(1, Math.round(w * scale)), down = Math.max(1, Math.round(h * scale));
    return new int[]{across, down, Math.max(across, PART_LEAST), Math.max(down, PART_LEAST)};
  }

  // --- The keys and the text ------------------------------------------------------------

  /** A phone has no other keys than those key() knows. */
  static final String NO_KEY = "the phone's only keys are enter, and escape, which goes back; text goes in with type";

  private static final Pattern ENTER = Pattern.compile("(?:shift\\+)?enter|(?:shift\\+)?ctrl\\+(?:shift\\+)?[mMjJ]");

  /** "enter" or "back": the keys a phone has. null: no other one. ctrl+m and ctrl+j are Enter. */
  static String key(String keys) {
    if (ENTER.matcher(keys).matches()) return "enter";
    return "escape".equals(keys) ? "back" : null;
  }

  /** What has the keys, shown in the read or not; null: nothing is known to. */
  static PhoneSteps.Item keyed(PhoneSteps.Screen screen) {
    for (PhoneSteps.Item item : screen.items) if (item.focused) return item;
    return screen.focus;
  }

  /**
   * Is a key still meant for what the server saw? Its mark says what it was cleared for: free "nav" or "text", on the
   * thing that had the keys, or unfocused. Without one it is refused.
   */
  Verdict marked(PhoneSteps.Screen screen, String key, Object free, Object on, boolean unfocused) {
    PhoneSteps.Item has = keyed(screen);
    if (free != null) {
      // Enter presses something, so no mark makes it free.
      if ("enter".equals(key)) return Verdict.error(NOT_CLEARED);
      if ("nav".equals(free)) return Verdict.go();
      if (!"text".equals(free)) return Verdict.error(NOT_CLEARED);
      return has != null && has.field ? Verdict.go() : Verdict.error("no text field has the keys");
    }
    if (on instanceof Map) {
      Map<?, ?> seen = (Map<?, ?>) on;
      if (has != null && has.role.equals(seen.get("role")) && fold(name(has)).equals(fold(text(seen, "name")))) return Verdict.go();
    } else if (!unfocused) {
      return Verdict.error(NOT_CLEARED);
    } else if (has == null) {
      return Verdict.go();
    }
    Verdict v = Verdict.error((has == null ? "nothing" : "\"" + name(has) + "\"") + " has the keys now");
    v.moved = true;
    return v;
  }

  /** Text as it is typed: line ends alike, and no other control character (the tab stays). */
  static String typed(String text) {
    return text.replace("\r\n", "\n").replace('\r', '\n').replaceAll("[^\\P{Cc}\n\t]|[\\u2028\\u2029]", "");
  }

  // --- The operations -------------------------------------------------------------------

  /** A press at x, y; label: only while an item so named is there. twice: a double press. */
  Verdict press(PhoneSteps.Screen screen, Clearing c, int x, int y, String label, boolean twice) {
    PhoneSteps.Item named = labelled(screen, x, y, label);
    if (!label.isEmpty() && named == null) return Verdict.error(label + " is no longer there");
    List<PhoneSteps.Item> here = at(screen.items, x, y);
    Verdict v = judged(screen, c, here);
    if (v == null) v = nameless(screen, c, x, y);
    if (v != null) return v;
    // One yes is one press, so only what is free for this operation is pressed twice.
    if (twice) {
      for (PhoneSteps.Item item : here) if (isFinal(item) && !freely(c, "label", judgedBy(item))) return Verdict.error(ONCE);
    }
    v = settle(c, here, x, y);
    for (PhoneSteps.Item item : here) {
      if (named == null && !name(item).isEmpty()) named = item;
    }
    if (v.go && named != null) v.label = name(named);
    return v;
  }

  /** A drag is a press on what lies where it begins and where it ends. */
  Verdict drag(PhoneSteps.Screen screen, Clearing c, int x1, int y1, int x2, int y2) {
    List<PhoneSteps.Item> here = at(screen.items, x1, y1);
    for (PhoneSteps.Item item : at(screen.items, x2, y2)) if (!here.contains(item)) here.add(item);
    Verdict v = judged(screen, c, here);
    List<?> ends = c.ends instanceof List && ((List<?>) c.ends).size() == 2 ? (List<?>) c.ends : null;
    if (v == null) v = nameless(screen, c, x1, y1, ends != null ? Boolean.TRUE.equals(ends.get(0)) : c.names.contains(""));
    if (v == null) v = nameless(screen, c, x2, y2, ends != null ? Boolean.TRUE.equals(ends.get(1)) : c.names.contains(""));
    return v != null ? v : settle(c, here, x2, y2);
  }

  /**
   * Text, as typed() leaves it. With a place (x not null) the click that puts the cursor there is a press; without,
   * it goes into the field that has the keys. A password box ends the job: the channel sees to that.
   */
  Verdict type(PhoneSteps.Screen screen, Clearing c, Integer x, Integer y, String label, String text) {
    boolean placed = x != null && y != null;
    List<PhoneSteps.Item> here = new ArrayList<PhoneSteps.Item>();
    if (placed) {
      if (!label.isEmpty() && labelled(screen, x, y, label) == null) return Verdict.error(label + " is no longer there");
      here = at(screen.items, x, y);
      Verdict v = judged(screen, c, here);
      if (v == null) v = nameless(screen, c, x, y);
      if (v != null) return v;
    } else {
      for (PhoneSteps.Item item : screen.items) if (item.focused) here.add(item);
    }
    PhoneSteps.Item field = null;
    for (PhoneSteps.Item item : here) {
      if (item.password) return Verdict.error("a password box is on the screen");
      if (field == null && item.field) field = item;
    }
    if (field == null) return Verdict.error("that is no text field");
    if (field.disabled) return Verdict.error(called(field) + " is disabled");
    // A line end may send it, as Enter would: free for this operation, or not typed.
    if (text.indexOf('\n') >= 0 && !freely(c, "in", name(field))) return Verdict.error(LINE_END);
    return placed ? settle(c, here, x, y) : Verdict.go();
  }

  /**
   * Enter goes to what has the keys. On a button it is a press on it; in a field it needs that field free for this
   * operation, or a yes. unfocused: the server has cleared an Enter although nothing is known to have the keys.
   */
  Verdict enter(PhoneSteps.Screen screen, Clearing c, boolean unfocused) {
    PhoneSteps.Item has = keyed(screen);
    boolean field = has != null && has.field;
    boolean button = has != null && !has.field && !"Slider".equals(has.role);
    if (!field && !button) return unfocused ? Verdict.go() : Verdict.error(NO_FOCUS);
    int x = (has.box[0] + has.box[2]) / 2, y = (has.box[1] + has.box[3]) / 2;
    if (button) {
      List<PhoneSteps.Item> here = Collections.singletonList(has);
      Verdict v = judged(screen, c, here);
      return v != null ? v : settle(c, here, has == screen.focus ? -1 : x, has == screen.focus ? -1 : y);
    }
    String name = name(has), wanted = fold(name);
    if (freely(c, "in", name)) return Verdict.go();
    boolean used = false;
    for (Yes one : approved) {
      if (!c.app.equals(this.app) || !wanted.equals(one.in)) continue;
      if (one.left > 0) {
        one.left--;
        Verdict v = Verdict.go();
        v.spent = true;
        return v;
      }
      used = true;
    }
    Verdict v = Verdict.refused(used ? "spent" : "final", clip("Enter in \"" + name + "\""), -1, -1);
    v.key = "enter";
    return v;
  }

  /** The smallest item at the place that is called so; null when there is none. */
  private static PhoneSteps.Item labelled(PhoneSteps.Screen screen, int x, int y, String label) {
    PhoneSteps.Item named = null;
    for (PhoneSteps.Item item : screen.items) {
      if (!label.isEmpty() && holds(item, x, y) && fold(name(item)).equals(fold(label))
          && (named == null || area(item) < area(named))) named = item;
    }
    return named;
  }

  /** Why what lies here may not be judged at all; null when it may. No yes is used by this. */
  private static Verdict judged(PhoneSteps.Screen screen, Clearing c, List<PhoneSteps.Item> here) {
    if (full(screen)) return Verdict.error(TOO_MUCH);
    for (PhoneSteps.Item item : here) {
      String name = name(item);
      if (name.isEmpty() || c.names.contains(fold(name))) continue;
      Verdict v = Verdict.error("\"" + (name.length() > 80 ? name.substring(0, 80) : name) + "\" is there now");
      v.moved = true;
      return v;
    }
    return null;
  }

  /** All of the final ones are free or said yes to, or nothing is used up. */
  private Verdict settle(Clearing c, List<PhoneSteps.Item> here, int x, int y) {
    for (PhoneSteps.Item item : here) if (item.disabled) return Verdict.error(called(item) + " is disabled");
    List<Yes> taken = new ArrayList<Yes>();
    for (PhoneSteps.Item item : here) {
      if (!isFinal(item) || freely(c, "label", judgedBy(item))) continue;
      String wanted = fold(judgedBy(item));
      Yes yes = null;
      boolean used = false;
      for (Yes one : approved) {
        if (!c.app.equals(this.app) || !one.labels.contains(wanted)) continue;
        if (one.left > 0) yes = one;
        else used = true;
        if (yes != null) break;
      }
      if (yes == null) return Verdict.refused(used ? "spent" : "final", clip(judgedBy(item)), x, y);
      if (!taken.contains(yes)) taken.add(yes);
    }
    for (Yes yes : taken) yes.left--;
    Verdict v = Verdict.go();
    v.spent = !taken.isEmpty();
    return v;
  }

  /** field: "label" of a button, or "in" for Enter in a field. */
  private static boolean freely(Clearing c, String field, String name) {
    for (Object o : c.free) {
      if (!(o instanceof Map)) continue;
      Map<?, ?> one = (Map<?, ?>) o;
      if (!c.app.equals(one.get("app"))) continue;
      if ("in".equals(field) && !"enter".equals(one.get("key"))) continue;
      if (one.get(field) instanceof String && fold((String) one.get(field)).equals(fold(name))) return true;
    }
    return false;
  }

  // --- Where this is --------------------------------------------------------------------

  /** What a browser's address field holds; null when the app in front is no browser or shows none. */
  private static String address(String pkg, List<PhoneSteps.Item> items, int height) {
    if (!BROWSERS.contains(pkg)) return null;
    for (PhoneSteps.Item item : items) {
      // The address field also where Android does not call it editable.
      if ((item.field || item.entry) && item.res.endsWith("url_bar")) return item.holds;
    }
    // Chrome's own field is known by name; a page's field near the top must not pass for it.
    if (pkg.startsWith("com.chrome") || CHROME.equals(pkg)) return null;
    for (PhoneSteps.Item item : items) {
      if ((item.field || item.entry) && (item.box[1] + item.box[3]) / 2 < height * 15 / 100 && host(item.holds) != null) return item.holds;
    }
    return null;
  }

  /** The host with its port, in small letters, without "www."; null when this is no web address. */
  static String host(String address) {
    if (address == null) return null;
    String s = address.trim().toLowerCase(Locale.ROOT).replaceFirst("^https?://", "");
    Matcher end = Pattern.compile("[/?#]").matcher(s);
    if (end.find()) s = s.substring(0, end.start());
    if (!HOST.matcher(s).matches()) return null;
    return s.startsWith("www.") ? s.substring(4) : s;
  }

  /** Where a press is valid: a web page's host in a browser, else the app's label. */
  static String app(String pkg, String label, List<PhoneSteps.Item> items, int height) {
    String host = host(address(pkg, items, height));
    return host == null ? label : host;
  }
}
