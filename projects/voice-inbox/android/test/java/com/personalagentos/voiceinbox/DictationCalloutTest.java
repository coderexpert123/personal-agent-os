package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * DictationCallout: "Work, ..." at the start of a dictation asks that profile to clean those words; anything else
 * stays with the home profile and nothing is sent anywhere. Plain JVM, no JUnit. Names are invented.
 */
public class DictationCalloutTest {

  private static int failures = 0;
  private static int checks = 0;

  /** The other profile's cleanup: records what it was asked and answers as told (null answer = it throws). */
  private static final class Fake implements DictationCallout.Cleaner {
    final List<String> asked = new ArrayList<String>();
    private final String answer;

    Fake(String answer) { this.answer = answer; }

    @Override public String clean(String label, String text) throws Exception {
      asked.add(label + "|" + text);
      if (answer == null) throw new Exception("unreachable");
      return answer;
    }
  }

  private static final List<String> LABELS = Arrays.asList("Work");

  public static void main(String[] args) {
    calledOut("Work, tell Asha the build is ready.", "Work|Tell Asha the build is ready.");
    calledOut("for work: ask Asha about the build.", "Work|Ask Asha about the build.");

    for (String plain : new String[] {"Work was busy today", "Work-related, but fine", "Work.com is down",
        "I am at work, call me later", "Workshop, at five", "Work,",
        "Work. Gym. Dinner.", "Work! Finally done.", "Work - it never ends"}) {
      Fake other = new Fake("SHOULD NOT BE USED");
      DictationCallout.Result r = DictationCallout.route("cleaned: " + plain, plain, LABELS, other);
      check("no call-out: " + plain, other.asked.isEmpty() && r.text.equals("cleaned: " + plain) && r.missed == null
          && r.cleanedBy == null);
    }

    // A message to a person whose assistant is also on this phone opens the same way.
    Fake asha = new Fake("SHOULD NOT BE USED");
    DictationCallout.Result greeting = DictationCallout.route("Asha, I will be late.", "asha, i will be late",
        Arrays.asList("Asha", "Work"), asha);
    check("a person's name is no call-out", asha.asked.isEmpty() && greeting.text.equals("Asha, I will be late.") && greeting.missed == null);

    fallback(new Fake(null), "an unreachable profile");
    fallback(new Fake("  "), "a blank answer");

    Fake none = new Fake("unused");
    DictationCallout.Result alone = DictationCallout.route("Work, hello", "Work, hello", new ArrayList<String>(), none);
    check("one profile never calls out", none.asked.isEmpty() && alone.text.equals("Work, hello"));

    Fake noRaw = new Fake("Answer");
    DictationCallout.route("Work, hello", null, LABELS, noRaw);
    check("an older server without the raw words: the cleaned ones are read", "[Work|Hello]".equals(noRaw.asked.toString()));

    String record = "{\"id\":\"dic-0123456789ab\",\"state\":\"done\",\"text\":\"Work, hello.\",\"error\":null,\"raw_text\":\"work, \\\"hello\\\"\"}";
    check("the raw words are read from the record", "work, \"hello\"".equals(DictationCallout.field(record, "raw_text")));
    check("a record without them", DictationCallout.field("{\"text\":\"Work, hello.\"}", "raw_text") == null);
    check("an unreadable answer loses nothing", DictationCallout.field(record.substring(0, record.length() - 1), "raw_text") == null);

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void calledOut(String raw, String asked) {
    Fake other = new Fake(" Work's spelling. ");
    DictationCallout.Result r = DictationCallout.route("home text", raw, LABELS, other);
    check("call-out: " + raw + " asked " + other.asked, other.asked.equals(Arrays.asList(asked)));
    check("call-out: " + raw + " gives its answer (" + r.text + ")", r.text.equals("Work's spelling.") && r.missed == null);
    check("call-out: " + raw + " says who cleaned it", "Work".equals(r.cleanedBy));
  }

  private static void fallback(Fake other, String label) {
    DictationCallout.Result r = DictationCallout.route("Work, tell Asha.", "work, tell asha", LABELS, other);
    check(label + " gives the home text without the call-out words (" + r.text + ")", r.text.equals("Tell Asha."));
    check(label + " names who was missed", "Work".equals(r.missed) && r.cleanedBy == null);
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
