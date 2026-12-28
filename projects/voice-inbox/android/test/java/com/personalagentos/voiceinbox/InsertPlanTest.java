package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.List;

/**
 * InsertPlan: the order the a11y insertText tries. Typing first, paste when typing is refused or not offered,
 * the clipboard notice only when neither put the text in. Plain JVM, no JUnit.
 */
public class InsertPlanTest {

  private static int failures = 0;
  private static int checks = 0;

  /** A field that records what was tried and answers as told. */
  private static final class Fake implements InsertPlan.Actions {
    final List<String> calls = new ArrayList<String>();
    private final boolean typingWorks;
    private final boolean pasteWorks;

    Fake(boolean typingWorks, boolean pasteWorks) {
      this.typingWorks = typingWorks;
      this.pasteWorks = pasteWorks;
    }

    @Override public boolean setText() { calls.add("setText"); return typingWorks; }
    @Override public boolean paste() { calls.add("paste"); return pasteWorks; }
  }

  public static void main(String[] args) {
    run("typing works: paste is never tried", true, true, new Fake(true, true), InsertPlan.Method.SET_TEXT, "[setText]");
    run("typing refused: paste is tried once and wins", true, true, new Fake(false, true), InsertPlan.Method.PASTE,
        "[setText, paste]");
    run("both refused: the clipboard", true, true, new Fake(false, false), InsertPlan.Method.CLIPBOARD_NOTICE,
        "[setText, paste]");
    run("only paste offered", false, true, new Fake(true, true), InsertPlan.Method.PASTE, "[paste]");
    run("nothing offered: nothing is tried", false, false, new Fake(true, true), InsertPlan.Method.CLIPBOARD_NOTICE, "[]");

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void run(String label, boolean canSetText, boolean canPaste, Fake field,
      InsertPlan.Method expected, String calls) {
    InsertPlan.Method got = InsertPlan.run(canSetText, canPaste, field);
    check(label + " (" + got + ")", got == expected);
    check(label + " calls " + field.calls, calls.equals(field.calls.toString()));
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
