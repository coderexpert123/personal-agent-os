package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * What live voice control shows and passes on, without Android types (LiveModeTest).
 * The operator wants to follow along (18 Dec 2026: "you need to emit information
 * that is seen"), so the screen says for a moment what was heard, what the assistant
 * is thinking and the step Jev is on.
 */
final class LiveText {

  private LiveText() {}

  static final int LINE = 90;
  /** An answer or a thought: three short lines on the screen. */
  static final int MOST = 150;
  /** A question is read in full: what came back from the assistant, and "Shall I take you there?" after it. */
  static final int ASKS = 260;

  static String clip(String text, int max) {
    String flat = text == null ? "" : text.replaceAll("\\s+", " ").trim();
    return flat.length() <= max ? flat : flat.substring(0, max - 1).trim() + "\u2026";
  }

  static String heard(String words) {
    String w = clip(words, LINE);
    return w.isEmpty() ? "" : "\u201c" + w + "\u201d";
  }

  /** The step Jev is on, as a person would read it; "" when there is only one, which the thinking already says. */
  static String step(List<String> steps, int done) {
    if (steps.size() < 2) return "";
    String step = steps.get(Math.min(done, steps.size() - 1));
    return clip(narrate(step.replaceAll("\\s*\\[e\\d+\\]", "").replaceFirst("(?i)^(touch|drag|hold) \\(?\\d+\\s*,\\s*\\d+\\)?(?: to \\(?\\d+\\s*,\\s*\\d+\\)?)?:?", "$1")), LINE);
  }

  /** Words before the action that say nothing about it ("Then tap", "First, open"). */
  private static final java.util.regex.Pattern LEAD = java.util.regex.Pattern.compile("(?i)^(?:(?:then|now|next|first|finally|please|and)\\b[,:]?\\s+)+");
  /** The action word, with "long" or "double" before it ("Long press"). */
  private static final java.util.regex.Pattern ACTION = java.util.regex.Pattern.compile("^(?:((?i:long|double))[\\s-]+)?([A-Za-z]+)(?=$|[\\s:,])");
  /** Two-syllable words said with the weight at the end double their last letter too. */
  private static final java.util.Set<String> DOUBLES = new java.util.HashSet<String>(java.util.Arrays.asList(
      "submit", "begin", "admit", "permit", "omit", "unpin", "refer", "prefer", "upload", "unzip"));

  /**
   * A step as something being done, not an order: "Tap the button History" is shown as
   * "Tapping the button History". Jev still gets the order; only the screen narrates
   * (operator, 20 Dec 2026: "narrate it to the user"). A step that does not start with an action word is left as it is.
   */
  static String narrate(String step) {
    String s = step == null ? "" : step.trim();
    String rest = LEAD.matcher(s).replaceFirst("");
    java.util.regex.Matcher m = ACTION.matcher(rest);
    if (!m.find()) return s;
    String verb = m.group(2), low = verb.toLowerCase(java.util.Locale.ROOT);
    if (!looksLikeAction(low)) return s;
    String ing = ing(low);
    String head = m.group(1) == null ? ing : m.group(1).toLowerCase(java.util.Locale.ROOT) + "-" + ing;
    head = Character.toUpperCase(head.charAt(0)) + head.substring(1);
    // A second action in the same step ("... and clear it", "..., then press Go") is narrated too.
    java.util.regex.Matcher more = THEN.matcher(rest.substring(m.end()));
    StringBuffer tail = new StringBuffer();
    while (more.find()) more.appendReplacement(tail, java.util.regex.Matcher.quoteReplacement(more.group(1) + ing(more.group(2).toLowerCase(java.util.Locale.ROOT))));
    more.appendTail(tail);
    return head + tail;
  }

  /** "and" or "then" before a common action word, inside a step. */
  private static final java.util.regex.Pattern THEN = java.util.regex.Pattern.compile(
      "((?:,\\s*|\\s)(?:and then|then|and)\\s+)(tap|touch|type|press|clear|scroll|swipe|drag|open|close|select|choose|enter|wait|go|pick|paste|copy|send|search|play|pause|hold)\\b");

  /** Words a step may start with that are not things done; anything else at the start is read as the action. */
  private static final java.util.Set<String> NOT_ACTIONS = new java.util.HashSet<String>(java.util.Arrays.asList(
      "the", "a", "an", "this", "that", "it", "if", "when", "while", "jev", "step", "volume", "yes", "no", "yeah", "okay", "ok",
      "what", "where", "which", "who", "why", "how", "is", "are", "was", "there", "here", "already", "done", "nothing", "i", "you", "we"));

  private static boolean looksLikeAction(String low) {
    return low.length() > 1 && !NOT_ACTIONS.contains(low) && !low.endsWith("ing") && !low.endsWith("ed") && !low.endsWith("ly");
  }

  /** The -ing form of an English action word. */
  static String ing(String low) {
    if (low.equals("be")) return "being";
    if (low.endsWith("ie")) return low.substring(0, low.length() - 2) + "ying";
    if (low.endsWith("e") && !low.endsWith("ee") && !low.endsWith("ye") && !low.endsWith("oe") && low.length() > 2) return low.substring(0, low.length() - 1) + "ing";
    if (DOUBLES.contains(low)) return low + low.charAt(low.length() - 1) + "ing";
    // One short vowel between consonants at the end of a one-beat word: tap, drag, stop, set.
    if (low.matches("[^aeiou]*[aeiou][^aeiouwxy]") && low.replaceAll("[^aeiouy]+", " ").trim().split(" ").length == 1) return low + low.charAt(low.length() - 1) + "ing";
    return low + "ing";
  }

  /** The steps with each place the model gave in its picture's pixels turned into one on the screen. */
  static List<String> onScreen(List<String> steps, float perX, float perY) {
    List<String> out = new ArrayList<String>();
    for (String step : steps) {
      java.util.regex.Matcher place = PhoneSteps.PLACE.matcher(step), drag = PhoneSteps.DRAG.matcher(step), held = PhoneSteps.HOLD.matcher(step);
      out.add(held.matches() ? "Hold " + spot(held, 1, perX, perY) + ": " + held.group(3).trim()
          : place.matches() ? "Touch " + spot(place, 1, perX, perY) + ": " + place.group(3).trim()
          : drag.matches() ? "Drag " + spot(drag, 1, perX, perY) + " to " + spot(drag, 3, perX, perY) + ": " + drag.group(5).trim() : step);
    }
    return out;
  }

  private static String spot(java.util.regex.Matcher at, int group, float perX, float perY) {
    return Math.round(Integer.parseInt(at.group(group)) * perX) + "," + Math.round(Integer.parseInt(at.group(group + 1)) * perY);
  }

  /** Still that page: the same app, with most of its text (the first line is the app). A clock or a counter may have moved. */
  static boolean samePage(String was, String now) {
    String[] old = was.split("\n");
    List<String> is = java.util.Arrays.asList(now.split("\n"));
    if (was.isEmpty() || !old[0].equals(is.get(0))) return false;
    int same = 0;
    for (String line : old) if (is.contains(line)) same++;
    return same * 10 >= old.length * 7;
  }

  /** The answer is a question: it beeps once and stays on the screen. One without a yes or no ("What should I write?") is marked. */
  static boolean asks(Map<String, Object> reply) {
    return "ask".equals(text(reply, "route")) || (reply != null && Boolean.TRUE.equals(reply.get("question")));
  }

  static String text(Map<String, Object> from, String name) {
    Object value = from == null ? null : from.get(name);
    return value instanceof String ? (String) value : "";
  }

  @SuppressWarnings("unchecked")
  static Map<String, Object> map(Map<String, Object> from, String name) {
    Object value = from == null ? null : from.get(name);
    return value instanceof Map ? (Map<String, Object>) value : null;
  }

  /** The last thing done was a touch or a drag at a place of the picture. */
  static boolean atPlace(Map<String, Object> result) {
    List<String> did = list(result, "did");
    String last = did.isEmpty() ? "" : did.get(did.size() - 1);
    return last.startsWith("touch ") || last.startsWith("drag ");
  }

  static List<String> list(Map<String, Object> from, String name) {
    List<String> out = new ArrayList<String>();
    Object value = from == null ? null : from.get(name);
    if (value instanceof List) for (Object o : (List<?>) value) out.add(String.valueOf(o));
    return out;
  }

  /**
   * The one item on this screen that Jev named as its final press; null when none or
   * more than one reads so, because a final press is never made on a guess.
   */
  static PhoneSteps.Item named(PhoneSteps.Screen screen, String described) {
    PhoneSteps.Item found = null;
    for (PhoneSteps.Item item : screen.items) {
      if (!PhoneSteps.describe(item).equals(described)) continue;
      if (found != null) return null;
      found = item;
    }
    return found;
  }

  /** The screen as the guiding model reads it: an item without words comes with its place. */
  static String placed(PhoneSteps.Screen screen, int width, int height) {
    String text = screen.outline;
    for (PhoneSteps.Item item : screen.items) {
      if (!item.name.isEmpty()) continue;
      String id = "[" + item.id + "]";
      text = text.replace(id, id + " (no label, " + place(item.box, width, height) + ")");
    }
    return text;
  }

  static String place(int[] box, int width, int height) {
    int x = (box[0] + box[2]) / 2, y = (box[1] + box[3]) / 2;
    String row = y < height * 0.13 ? "top" : y > height * 0.87 ? "bottom"
        : y < height * 0.4 ? "upper" : y > height * 0.6 ? "lower" : "middle";
    if (box[2] - box[0] > width * 0.8) return row + ", full width";
    return row + (x < width * 0.34 ? " left" : x > width * 0.66 ? " right" : " centre");
  }

  /** The job without the steps that are done. */
  static Map<String, Object> rest(Map<String, Object> job, int done) {
    Map<String, Object> out = new LinkedHashMap<String, Object>(job);
    List<String> steps = list(job, "steps");
    out.put("steps", new ArrayList<String>(steps.subList(Math.min(done, steps.size()), steps.size())));
    return out;
  }

  static boolean password(PhoneSteps.Screen screen) {
    for (PhoneSteps.Item item : screen.items) if (item.password) return true;
    return false;
  }
}
