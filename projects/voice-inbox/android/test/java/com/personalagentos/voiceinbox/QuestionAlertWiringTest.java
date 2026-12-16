package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

/**
 * Source pins for the question-alert wiring (2.1.12, 2026-12-15): the Android
 * classes are not compiled by this suite, so the calls that carry the planner's
 * rules are pinned textually. cwd is android/ (test.ps1).
 */
public final class QuestionAlertWiringTest {

  private static final Path PKG =
      Paths.get("app/src/main/java/com/personalagentos/voiceinbox");
  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) throws Exception {
    String service = read("NotificationService.java");
    String activity = read("MainActivity.java");
    check("the visible flag reaches the planner",
        service.contains("NotificationPlanner.plan(seen, conversations, !firstScan, visible)"));
    check("the conversation on screen is filtered by the planner",
        service.contains("NotificationPlanner.withoutOpen(notices, MainActivity.conversationOnScreen(key,"));
    check("only the filtered list is posted",
        service.contains("for (NotificationPlanner.Notice n : notices) postChild(n);")
            && !service.contains("n : plan.notices) postChild"));
    check("auto-dismiss asks autoDismiss, never isViewedCurrent",
        service.contains("NotificationPlanner.autoDismiss(c)")
            && !service.contains("NotificationPlanner.isViewedCurrent("));
    check("the asking message reaches the planner",
        service.contains("str(o, \"answer_landed_at\"), str(o, \"latest_task_id\")"));
    check("the page lookup is bounded", activity.contains("done.await(waitMs, TimeUnit.MILLISECONDS)"));
    check("the page lookup is tied to the profile", activity.contains("!profileKey.equals(a.currentKey)"));
    int start = activity.indexOf("protected void onStart()");
    int stop = activity.indexOf("protected void onStop()");
    check("onStart registers the visible activity",
        start > 0 && activity.startsWith("visibleInstance = this;", activity.indexOf("visibleInstance = this;", start))
            && activity.indexOf("visibleInstance = this;", start) < stop);
    check("onStop clears it",
        stop > 0 && activity.indexOf("visibleInstance = null;", stop) > stop);
    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  /** The source with every whitespace run collapsed to one space. */
  private static String read(String name) throws Exception {
    return new String(Files.readAllBytes(PKG.resolve(name)), StandardCharsets.UTF_8)
        .replaceAll("\\s+", " ").replace("( ", "(");
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
