package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The floating notes of live voice control (operator, 27 Dec 2026), without Android types (LivePanelsTest): which
 * there are, open or small, and how they move and fit. "Note" is taken in this code, so here one is a panel.
 * Kept in memory only; no text of it is ever logged or written to disk. Read from the threads that talk to the
 * server as well as from the main one, so what changes it is synchronized.
 */
final class LivePanels {

  static final int MOST_OPEN = 3;
  /** The server is told of the newest ones only. */
  static final int SENT = 12;
  static final int TITLE = 60, TEXT = 4000, SVG = 60_000;

  static final class Panel {
    final String id, title, text, svg;
    /** Width to height of the picture. */
    final double ratio;
    /** No glass behind it: the lines lie straight over the app. */
    final boolean bare;
    /** The live session it came in and the profile live mode worked with: where it is kept. */
    final String session, profile;
    volatile boolean small;
    /** The inbox conversation it was kept in, "" while it was not. */
    volatile String conversation = "";
    /** When it was last opened, to find the oldest open one. */
    int opened;
    /** Where its window is and how large, for the deck; w 0 until it was laid out. */
    int x, y, w, h;
    /** The screen's width it was laid out on, and whether the person has given it a size since. */
    int on;
    boolean sized;

    private Panel(String id, String title, String text, String svg, double ratio, boolean bare, String session, String profile) {
      this.id = id;
      this.title = title;
      this.text = text;
      this.svg = svg;
      this.ratio = ratio;
      this.bare = bare;
      this.session = session;
      this.profile = profile;
    }
  }

  private final List<Panel> panels = new ArrayList<Panel>();
  private int ids = 0, opens = 0;

  private static String text(Map<?, ?> from, String name, int most) {
    Object value = from.get(name);
    if (!(value instanceof String)) return "";
    String s = ((String) value).trim();
    if (s.length() <= most) return s;
    int end = Character.isHighSurrogate(s.charAt(most - 1)) ? most - 1 : most;
    return s.substring(0, end);
  }

  /** A reply's "panel" as a new open note; null when there is nothing to show in it. */
  synchronized Panel add(Object panel, String session, String profile) {
    return add(panel, session, profile, false);
  }

  /** small: it goes behind the orb at once, so no open one makes room for it. */
  private Panel add(Object panel, String session, String profile, boolean small) {
    if (!(panel instanceof Map)) return null;
    Map<?, ?> from = (Map<?, ?>) panel;
    String words = text(from, "text", TEXT);
    Object drawn = from.get("svg");
    // Too big is dropped, not cut: half a picture is no picture.
    String svg = drawn instanceof String && ((String) drawn).length() <= SVG ? (String) drawn : "";
    if (words.isEmpty() && svg.isEmpty()) return null;
    Object r = from.get("ratio");
    double ratio = r instanceof Number ? ((Number) r).doubleValue() : 1;
    if (!(ratio >= 0.05 && ratio <= 20)) ratio = 1;
    String title = text(from, "title", TITLE);
    Panel made = new Panel("p" + (++ids), title.isEmpty() ? "Note" : title, words, svg, ratio,
        !svg.isEmpty() && Boolean.TRUE.equals(from.get("bare")), session, profile);
    panels.add(made);
    if (small) made.small = true;
    else open(made);
    return made;
  }

  /** A reply's "panel_dos" when it has them, else its "panel_do"; never both. */
  static Object actions(Object dos, Object one) {
    return dos instanceof List ? dos : one;
  }

  /** The actions of a reply, one or a list in order, each as a map. */
  static List<Map<?, ?>> each(Object actions) {
    List<Map<?, ?>> out = new ArrayList<Map<?, ?>>();
    for (Object one : actions instanceof List ? (List<?>) actions : java.util.Collections.singletonList(actions)) {
      if (one instanceof Map && ((Map<?, ?>) one).get("ids") instanceof List) out.add((Map<?, ?>) one);
    }
    return out;
  }

  /**
   * A reply's actions and "panel". The notes to be saved come back as they are now, since a later action may close one
   * before it is sent.
   */
  synchronized List<Panel> apply(Object panel, Object actions, String session, String profile) {
    List<Panel> save = new ArrayList<Panel>();
    boolean small = false;
    for (Map<?, ?> one : each(actions)) {
      for (Object id : (List<?>) one.get("ids")) {
        if (NEW.equals(id)) small |= "small".equals(one.get("do"));
        else act(one.get("do"), get(String.valueOf(id)), save);
      }
    }
    // After the old one is closed, so a new version does not make another note small first.
    Panel made = add(panel, session, profile, small);
    // Then what is done to the note just shown.
    for (Map<?, ?> one : each(actions)) {
      for (Object id : (List<?>) one.get("ids")) if (NEW.equals(id)) act(one.get("do"), made, save);
    }
    return save;
  }

  /** In a reply's actions, the note of its own "panel". */
  private static final String NEW = "new";

  private void act(Object what, Panel p, List<Panel> save) {
    if (p == null) return;
    if ("show".equals(what)) show(p.id);
    else if ("small".equals(what)) small(p.id);
    else if ("close".equals(what)) close(p.id);
    else if ("save".equals(what)) save.add(p);
  }

  /** A closed note whose save failed: back among the small ones, or what they asked to keep is lost. */
  synchronized void restore(Panel closed) {
    if (get(closed.id) != null) return;
    closed.small = true;
    panels.add(closed);
  }

  /** Opens it, and the oldest open one goes small when that makes too many. */
  private void open(Panel made) {
    made.small = false;
    made.opened = ++opens;
    while (open().size() > MOST_OPEN) {
      Panel oldest = null;
      for (Panel p : panels) if (!p.small && (oldest == null || p.opened < oldest.opened)) oldest = p;
      oldest.small = true;
    }
  }

  synchronized Panel get(String id) {
    for (Panel p : panels) if (p.id.equals(id)) return p;
    return null;
  }

  synchronized List<Panel> all() {
    return new ArrayList<Panel>(panels);
  }

  synchronized List<Panel> open() {
    return those(false);
  }

  synchronized List<Panel> smalls() {
    return those(true);
  }

  private List<Panel> those(boolean small) {
    List<Panel> out = new ArrayList<Panel>();
    for (Panel p : panels) if (p.small == small) out.add(p);
    return out;
  }

  synchronized boolean show(String id) {
    Panel p = get(id);
    if (p == null) return false;
    if (p.small) open(p);
    return true;
  }

  synchronized boolean small(String id) {
    Panel p = get(id);
    if (p != null) p.small = true;
    return p != null;
  }

  synchronized boolean close(String id) {
    Panel p = get(id);
    return p != null && panels.remove(p);
  }

  /** The screen went off: they come back as small ones. */
  synchronized void allSmall() {
    for (Panel p : panels) p.small = true;
  }

  synchronized void saved(String id, String conversation) {
    Panel p = get(id);
    if (p != null && conversation != null) p.conversation = conversation;
  }

  /** "panels_open" for the server: oldest first. */
  synchronized List<Object> forServer() {
    List<Object> out = new ArrayList<Object>();
    for (Panel p : panels.subList(Math.max(0, panels.size() - SENT), panels.size())) {
      Map<String, Object> one = new LinkedHashMap<String, Object>();
      one.put("id", p.id);
      one.put("title", p.title);
      one.put("state", p.small ? "small" : "open");
      one.put("saved", !p.conversation.isEmpty());
      out.add(one);
    }
    return out;
  }

  /** The body of voice-live/keep; null when there is no such note. */
  synchronized Map<String, Object> keepBody(String id) {
    Panel p = get(id);
    return p == null ? null : keepBody(p);
  }

  synchronized Map<String, Object> keepBody(Panel p) {
    Map<String, Object> body = new LinkedHashMap<String, Object>();
    body.put("session", p.session);
    body.put("id", p.id);
    body.put("title", p.title);
    body.put("text", p.text);
    if (!p.svg.isEmpty()) {
      body.put("svg", p.svg);
      body.put("ratio", p.ratio);
    }
    return body;
  }

  // --- Moving -----------------------------------------------------------------------

  /** Thrown towards a side hard enough, it goes small. Speeds in pixels a second. */
  static boolean thrownAway(float vx, float vy, float density) {
    return Math.abs(vx) > 2800 * density && Math.abs(vx) > 1.5f * Math.abs(vy);
  }

  /** One frame of a glide along one axis, {place, speed}: friction, and a soft bounce at both ends. */
  static float[] glide(float place, float speed, float seconds, float min, float max) {
    if (max <= min) return new float[]{min, 0};
    float v = speed * (float) Math.exp(-3.5 * seconds);
    float p = place + v * seconds;
    if (p < min) {
      p = min;
      v = -v * 0.55f;
    } else if (p > max) {
      p = max;
      v = -v * 0.55f;
    }
    return new float[]{p, Math.abs(v) < 30 ? 0 : v};
  }

  private static int within(int value, int min, int max) {
    return Math.max(min, Math.min(value, max));
  }

  /** {x, y, width, height} brought onto a screen of this size, below top, so its title bar can be grabbed. */
  static int[] reachable(int[] r, int screenWidth, int screenHeight, int top) {
    int w = Math.min(r[2], screenWidth), h = Math.min(r[3], screenHeight - top);
    return new int[]{within(r[0], 0, screenWidth - w), within(r[1], top, screenHeight - h), w, h};
  }

  /**
   * {x, y} of a new note: in the upper third, and a step below the lowest one in the upper half, since it lies over
   * the older ones and their title bars must show above it. taken: the tops of the open ones.
   */
  static int[] place(int[] taken, int width, int height, int screenWidth, int screenHeight, int step) {
    int first = screenHeight / 8, y = first;
    for (int top : taken) if (top >= first - step / 2 && top <= screenHeight / 2) y = Math.max(y, top + step);
    return new int[]{(screenWidth - width) / 2, Math.max(0, Math.min(y, screenHeight - height))};
  }

  /**
   * Whether a note at {x, y, width, height} "over" would hide the title bar of the one "under" it: it starts no lower
   * and reaches into the bar by more than "bar" pixels, side by side with it. So a note brought back to its old place
   * does not bury one that opened there meanwhile.
   */
  static boolean hides(int[] over, int[] under, int bar) {
    return over[1] <= under[1] && over[1] + over[3] >= under[1] + bar
        && over[0] < under[0] + under[2] && over[0] + over[2] > under[0];
  }

  /** {x, y, width, height} of a note pinched by this factor from start: held to its sizes first, then about its middle. */
  static int[] pinched(int[] start, float factor, int minWidth, int minHeight, int maxWidth, int maxHeight) {
    int w = within(Math.round(start[2] * factor), minWidth, maxWidth);
    int h = within(Math.round(start[3] * factor), minHeight, maxHeight);
    return new int[]{start[0] + (start[2] - w) / 2, start[1] + (start[3] - h) / 2, w, h};
  }

  /**
   * Whether the notes let touches through: the assistant has the phone without live mode, or one of the computer's
   * touches is about to come (it says no place, so none of them may be in its way). A job of live mode alone leaves
   * them usable: they step aside only for its own touches under them (operator, 28 Dec 2026).
   */
  static boolean ghost(boolean banner, boolean liveOn, long now, long touchUntil) {
    return banner && !liveOn || now < touchUntil;
  }

  /** How much of the screen's width a note with this text takes: less for short lines. */
  static float widthShare(String text) {
    int longest = 0;
    for (String line : text.split("\n")) longest = Math.max(longest, line.length());
    return Math.max(0.62f, Math.min(0.86f, 0.62f + (longest - 10) * 0.008f));
  }

  // --- Sizes (the phone held sideways, 27 Dec 2026: a flow chart showed two huge boxes, a cat only its ears) ---

  static int textWidth(String text, int screenWidth, float density) {
    return Math.min(Math.round(screenWidth * widthShare(text)), Math.round(480 * density));
  }

  /** The most height a note takes by itself: upright as before, sideways about four fifths of the screen. */
  static int tallest(boolean picture, int screenWidth, int screenHeight, float density) {
    if (screenWidth > screenHeight) return Math.round(screenHeight * 0.82f);
    return picture ? Math.round(screenHeight * 0.6f) + Math.round(54 * density) : Math.round(screenHeight * 0.45f);
  }

  /**
   * The width of a picture note. Never past what is comfortable; sideways, narrower than that when the whole picture can
   * be seen so and still be read (legible: dp the picture needs for its labels). Else it keeps its width and scrolls.
   * Around the picture: 20dp beside it, 54dp above and below.
   */
  static int pictureWidth(double ratio, float legible, int screenWidth, int screenHeight, float density) {
    int comfortable = Math.min(Math.round(screenWidth * 0.92f), Math.round(420 * density));
    if (screenHeight >= screenWidth) return comfortable;
    int room = tallest(true, screenWidth, screenHeight, density) - Math.round(54 * density);
    int whole = (int) Math.floor(room * ratio) + Math.round(20 * density);
    if (whole >= comfortable) return comfortable;
    // Not narrower than its three buttons and a bit of title.
    float needs = Math.max(legible, 180) * density;
    return whole - Math.round(20 * density) >= needs ? Math.max(whole, Math.round(200 * density)) : comfortable;
  }

  private static final Pattern BOX = Pattern.compile("viewBox\\s*=\\s*[\"']\\s*\\S+[\\s,]+\\S+[\\s,]+([\\d.]+)");
  private static final Pattern LETTERS = Pattern.compile("font-size\\s*[=:]\\s*[\"']?\\s*([\\d.]+)");

  /** The width in dp at which the smallest letters of this drawing are 11sp; 0 when it has no words. */
  static float legibleDp(String svg) {
    if (!svg.contains("<text")) return 0;
    Matcher box = BOX.matcher(svg), size = LETTERS.matcher(svg);
    float wide = 360, least = 0;
    try {
      if (box.find()) wide = Float.parseFloat(box.group(1));
      while (size.find()) {
        float one = Float.parseFloat(size.group(1));
        if (one > 0 && (least == 0 || one < least)) least = one;
      }
    } catch (NumberFormatException e) {
      return 0;
    }
    // The server's drawings are 360 wide with letters of 14, never under 12.
    return 11 * wide / (least == 0 ? 14 : least);
  }

  /** {x, y} of a note among those up, each {x, y, width, height}. */
  static int[] arrange(List<int[]> others, int width, int height, int screenWidth, int screenHeight, int top, int bar) {
    int[] tops = new int[others.size()];
    for (int i = 0; i < tops.length; i++) tops[i] = others.get(i)[1];
    int[] at = place(tops, width, height, screenWidth, screenHeight, bar);
    at[1] = Math.max(top, at[1]);
    // No room to step down (sideways): beside instead, where the most of every title bar below stays in sight.
    int best = shown(others, at[0], at[1], width, height, bar), centre = at[0];
    for (int x = 0; x <= screenWidth - width && best < Integer.MAX_VALUE; x += 10) {
      int would = shown(others, x, at[1], width, height, bar);
      if (would > best || would == best && Math.abs(x - centre) < Math.abs(at[0] - centre)) {
        best = would;
        at[0] = x;
      }
    }
    return at;
  }

  private static boolean overBar(int[] over, int[] under, int bar) {
    return over[1] < under[1] + bar && over[1] + over[3] > under[1];
  }

  /**
   * The least width of title bar left in sight among those a note laid at x, y would cover; the largest number when it
   * covers none. others: from the back to the front.
   */
  private static int shown(List<int[]> others, int x, int y, int width, int height, int bar) {
    int least = Integer.MAX_VALUE;
    int[] added = {x, y, width, height};
    for (int i = 0; i < others.size(); i++) {
      int[] under = others.get(i);
      int end = under[0] + under[2];
      if (!overBar(added, under, bar) || x >= end || x + width <= under[0]) continue;
      List<int[]> over = new ArrayList<int[]>(others.subList(i + 1, others.size()));
      over.add(added);
      java.util.Collections.sort(over, new java.util.Comparator<int[]>() {
        @Override
        public int compare(int[] a, int[] b) {
          return a[0] - b[0];
        }
      });
      int seen = 0, from = under[0];
      for (int[] one : over) {
        if (!overBar(one, under, bar)) continue;
        seen += Math.max(0, Math.min(one[0], end) - from);
        from = Math.max(from, Math.min(one[0] + one[2], end));
      }
      least = Math.min(least, seen + Math.max(0, end - from));
    }
    return least;
  }

  /** A note's glass went to {x, y, width, height} on a screen of this width. */
  static void laid(Panel p, int[] r, int screenWidth) {
    p.x = r[0];
    p.y = r[1];
    p.w = r[2];
    p.h = r[3];
    p.on = screenWidth;
  }

  /** {x, y, width, height} of the three buttons of a note whose glass is at r: 40dp each, at the right of its 44dp title bar. */
  static int[] buttons(int[] r, float density) {
    int width = Math.round(120 * density);
    return new int[]{r[0] + r[2] - Math.round(4 * density) - width, r[1], width, Math.round(44 * density)};
  }

  /**
   * The top of the orb, {left, size} square at its edge: where it is wanted, else the nearest place along that edge that
   * is over nobody's buttons (between min and max); where it is wanted when there is none.
   */
  static int orbY(List<int[]> buttons, int left, int size, int wanted, int min, int max) {
    if (free(buttons, left, size, wanted)) return wanted;
    int best = wanted, far = Integer.MAX_VALUE;
    for (int[] b : buttons) {
      for (int y : new int[]{b[1] - size, b[1] + b[3]}) {
        if (y >= min && y <= max && Math.abs(y - wanted) < far && free(buttons, left, size, y)) {
          best = y;
          far = Math.abs(y - wanted);
        }
      }
    }
    return best;
  }

  private static boolean free(List<int[]> buttons, int left, int size, int y) {
    int[] orb = {left, y, size, size};
    for (int[] b : buttons) if (overlaps(orb, b)) return false;
    return true;
  }

  /** Whether two {x, y, width, height} lie over each other. */
  static boolean overlaps(int[] a, int[] b) {
    return a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
  }

  // --- Pictures ---------------------------------------------------------------------

  static float zoom(float zoom, float factor) {
    return Math.max(1f, Math.min(4f, zoom * factor));
  }

  /** How far a zoomed picture of this size may be moved from its middle. */
  static float pan(float moved, float zoom, int size) {
    float most = (zoom - 1) * size / 2;
    return Math.max(-most, Math.min(most, moved));
  }

  // --- Its words --------------------------------------------------------------------

  /** One line of a note: the marker that hangs before it, its words without markers, and what is bold in them. */
  static final class Line {
    String marker = "";
    String words = "";
    final List<int[]> bold = new ArrayList<int[]>();
  }

  private static final Pattern NUMBERED = Pattern.compile("^(\\d{1,3}\\.)\\s+(.*)$");

  static List<Line> lines(String text) {
    List<Line> out = new ArrayList<Line>();
    for (String raw : text.split("\n", -1)) {
      Line line = new Line();
      String rest = raw.trim();
      Matcher numbered = NUMBERED.matcher(rest);
      if (rest.startsWith("- ")) {
        line.marker = "\u2022";
        rest = rest.substring(2).trim();
      } else if (numbered.matches()) {
        line.marker = numbered.group(1);
        rest = numbered.group(2);
      }
      StringBuilder words = new StringBuilder();
      String[] parts = rest.split("\\*\\*", -1);
      for (int i = 0; i < parts.length; i++) {
        // Every second part stands between two pairs of stars, but not one that was never closed.
        if (i % 2 == 1 && i < parts.length - 1 && !parts[i].isEmpty()) {
          line.bold.add(new int[]{words.length(), words.length() + parts[i].length()});
        }
        words.append(parts[i]);
      }
      line.words = words.toString();
      out.add(line);
    }
    return out;
  }
}
