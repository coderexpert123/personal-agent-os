package com.personalagentos.voiceinbox;

import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * A dictation that starts by naming the Work profile ("Work, ...", "For work: ...") has its words cleaned there, with
 * that machine's name list. The phone is the seam: it holds both sign-ins, the servers never talk to each other, and
 * only the words travel, never the sound. No Android types, JVM-tested.
 */
final class DictationCallout {

  private DictationCallout() {}

  /** The one profile that can be called out (operator, 23 Nov 2026). Any name would turn a greeting ("Asha, I will be
   *  late") into words sent to that person's assistant, with the greeting cut off. */
  private static final String CALLED = "Work";

  static boolean isWork(String label) {
    return label != null && CALLED.equalsIgnoreCase(label.trim());
  }

  /** That profile's cleanup of these words. */
  interface Cleaner { String clean(String label, String text) throws Exception; }

  static final class Result {
    final String text;
    /** The profile that gave no answer, else null. */
    final String missed;
    /** The profile whose cleanup is in the text, else null. */
    final String cleanedBy;

    Result(String text, String missed, String cleanedBy) {
      this.text = text;
      this.missed = missed;
      this.cleanedBy = cleanedBy;
    }
  }

  /** The words after a call-out ("Work, ...", "For work: ..."), else null. The comma or colon is required: "Work was busy" is no call-out. */
  static String after(String text, String label) {
    if (text == null || label == null || label.trim().isEmpty()) return null;
    Matcher m = Pattern.compile("^\\s*(?:for\\s+)?" + Pattern.quote(label.trim())
        + "\\s*[,:]\\s+(\\S.*)$",
        Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE | Pattern.DOTALL).matcher(text);
    if (!m.matches()) return null;
    String rest = m.group(1).trim();
    return Character.toUpperCase(rest.charAt(0)) + rest.substring(1);
  }

  /** One text field of a server's answer; null when it is absent or the answer cannot be read (the dictation must still arrive). */
  static String field(String json, String name) {
    try {
      Object value = ((Map<?, ?>) MiniJson.parse(json)).get(name);
      return value instanceof String ? (String) value : null;
    } catch (RuntimeException e) {
      return null;
    }
  }

  /**
   * What to insert. The words as heard decide: the home cleanup may have changed the opening. When the named profile
   * gives no answer, the home text goes in without the call-out words and `missed` names that profile.
   */
  static Result route(String cleaned, String raw, List<String> labels, Cleaner cleaner) {
    String heard = raw == null ? cleaned : raw;
    for (String label : labels) {
      String words = isWork(label) ? after(heard, label) : null;
      if (words == null) continue;
      try {
        String answer = cleaner.clean(label, words);
        if (answer != null && !answer.trim().isEmpty()) return new Result(answer.trim(), null, label);
      } catch (Exception e) {
        // Unreachable or refused: the home text below.
      }
      String home = after(cleaned, label);
      return new Result(home == null ? cleaned : home, label, null);
    }
    return new Result(cleaned, null, null);
  }
}
