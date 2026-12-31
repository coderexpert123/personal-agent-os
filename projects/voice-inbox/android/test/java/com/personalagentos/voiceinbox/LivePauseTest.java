package com.personalagentos.voiceinbox;

import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/** What becomes of an answer, a request and a question that a pause of live mode fell upon (LivePause). */
public final class LivePauseTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    late();
    kept();
    questions();
    told();
    inHand();
    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static Map<String, Object> map(Object... pairs) {
    Map<String, Object> out = new LinkedHashMap<String, Object>();
    for (int i = 0; i < pairs.length; i += 2) out.put((String) pairs[i], pairs[i + 1]);
    return out;
  }

  private static Map<String, Object> ask(String kind) {
    return map("route", "ask", "pending", map("kind", kind));
  }

  private static void late() {
    for (String route : new String[]{"job", "open_app", "press", "hands"}) {
      check(route + " is handed back", LivePause.late(map("route", route), false) == LivePause.WORK);
      check(route + " is dropped when a press was asked about", LivePause.late(map("route", route), true) == LivePause.DROP);
      check(route + " with hand goes on", LivePause.late(map("route", route, "hand", true), false) == LivePause.AS_IS
          && LivePause.late(map("route", route, "hand", true), true) == LivePause.AS_IS);
    }
    for (String kind : new String[]{"press", "hands"}) {
      check("a question about " + kind + " is worked out anew", LivePause.late(ask(kind), false) == LivePause.WORK);
      check("a second question about " + kind + " is dropped", LivePause.late(ask(kind), true) == LivePause.DROP);
    }
    for (boolean asked : new boolean[]{false, true}) {
      for (String route : new String[]{"end", "stop_job", "cancelled", "adjust", "next", "assistant", "give", "done", "ask"}) {
        check(route + " goes on, asked=" + asked, LivePause.late(map("route", route), asked) == LivePause.AS_IS);
      }
      for (String kind : new String[]{"open", "hand"}) {
        check("a question about " + kind + " is put, asked=" + asked, LivePause.late(ask(kind), asked) == LivePause.AS_IS);
      }
      for (String route : new String[]{"failed", "busy", "ignore", "pin", "player", "open_work"}) {
        check(route + " is dropped, asked=" + asked, LivePause.late(map("route", route), asked) == LivePause.DROP
            && LivePause.late(map("route", route, "hand", true), asked) == LivePause.DROP);
      }
    }
  }

  private static final Map<String, Object> MISSION = map("goal", "write to Kabir", "turns", 2);
  private static final Map<String, Object> JOB = map("goal", "send it", "steps", Arrays.asList("Tap Send"));

  private static void kept() {
    Map<String, Object> reply = map("route", "job", "heard", "Send it", "mission", MISSION, "job", JOB, "launch", "x",
        "press", map("x", 1, "y", 2));
    check("only what the server needs to plan afresh is kept", LivePause.kept(reply, "d").equals(
        map("route", "job", "paused", true, "seen", true, "heard", "Send it", "mission", MISSION, "job", JOB)));
    reply.remove("heard");
    check("without its words, what is being done", "d".equals(LivePause.kept(reply, "d").get("heard")));
    check("nothing to go on with is nothing", LivePause.kept(map(), "") == null);
    Map<String, Object> yes = map("route", "press", "heard", "Yes.", "press", map("label", "Send"));
    check("a yes to a press stands for the request it was asked for", "Send the message to Kabir".equals(
        LivePause.kept(yes, "Send the message to Kabir").get("heard")));
    check("and for itself when there is none", "Yes.".equals(LivePause.kept(yes, "").get("heard")));
    reply.put("done", Arrays.asList("a"));
    reply.put("did", Arrays.asList("b"));
    check("done and did of another reply are not taken", !LivePause.kept(reply, "d").containsKey("done"));
    reply.put("paused", true);
    Map<String, Object> twice = LivePause.kept(reply, "d");
    check("paused a second time, what was done before stays", Arrays.asList("a").equals(twice.get("done"))
        && Arrays.asList("b").equals(twice.get("did")));
    check("a question keeps its mission too", MISSION.equals(LivePause.kept(
        map("route", "ask", "heard", "Send it", "pending", map("kind", "press", "mission", MISSION)), "d").get("mission")));
  }

  private static void questions() {
    check("a press they were asked about is worked out anew", LivePause.afterQuestion(map("kind", "press", "mission", MISSION), "write to Kabir")
        .equals(map("route", "job", "paused", true, "seen", true, "heard", "write to Kabir", "mission", MISSION)));
    check("nothing to work out", LivePause.afterQuestion(null, "") == null);
    check("a question in words is put again", LivePause.again(null));
    for (String kind : new String[]{"open", "hand"}) check(kind + " is put again", LivePause.again(map("kind", kind)));
    for (String kind : new String[]{"press", "hands", "wait", "unlock"}) check(kind + " is not", !LivePause.again(map("kind", kind)));
  }

  private static void told() {
    Map<String, Object> result = map("status", "opened");
    LivePause.tell(result, map("paused", true, "done", Arrays.asList("a"), "did", Arrays.asList("b")));
    check("the server hears that they used the phone, and what was done before", result.equals(
        map("status", "handed_back", "why", PhoneControlSession.PAUSED_WHY, "done", Arrays.asList("a"), "did", Arrays.asList("b"))));
    result = map("status", "opened");
    LivePause.tell(result, map("paused", true));
    check("nothing done is said as nothing", Collections.emptyList().equals(result.get("done"))
        && Collections.emptyList().equals(result.get("did")));
  }

  private static void inHand() {
    Map<String, Object> press = map("label", "Pay 500", "x", 1, "y", 2);
    check("a press is named", LivePause.pressed(press, true).equals("pressed \"Pay 500\""));
    check("one a pause fell on may have been made", LivePause.pressed(press, false).equals("may have pressed \"Pay 500\" just before the pause"));
    check("Enter and a button without a name", LivePause.pressed(map("key", "enter"), true).equals("pressed Enter")
        && LivePause.pressed(map("x", 1), true).equals("pressed the button"));
    check("a PIN is only said to be typed", LivePause.typed("upi", true).equals("typed the PIN") && LivePause.typed("pin", true).equals("typed the PIN")
        && LivePause.typed("password", true).equals("typed the password")
        && LivePause.typed("code", false).equals("may have typed the code just before the pause"));

    Map<String, Object> work = LivePause.kept(map("heard", "Pay Ravi", "job", JOB), "");
    LivePause.did(work, "pressed \"Pay 500\"");
    LivePause.add(work, map("done", Arrays.asList("a"), "did", Arrays.asList("tapped Next")));
    LivePause.did(work, "typed the PIN");
    check("all of it, in its order", work.get("did").equals(Arrays.asList("pressed \"Pay 500\"", "tapped Next", "typed the PIN"))
        && work.get("done").equals(Arrays.asList("a")));
    Map<String, Object> result = map("status", "opened");
    LivePause.tell(result, LivePause.kept(work, ""));
    check("and the server hears it after the pause", result.get("did").equals(work.get("did")));
    LivePause.left(work, map("goal", "rest"));
    check("the steps left are counted anew, what was done stays", !work.containsKey("done") && map("goal", "rest").equals(work.get("job"))
        && LiveText.list(work, "did").size() == 3);
    LivePause.add(work, map("status", "running"));
    check("a job that did nothing changes nothing", LiveText.list(work, "did").size() == 3);

    check("new words do not reach back over a pause that fell on a question", LivePause.since(new int[]{2, 1}, 1, true) == 2
        && LivePause.since(new int[]{4, 1}, 1, true) == 2 && LivePause.since(new int[]{4, 3}, 1, true) == 3);
    check("else they do", LivePause.since(new int[]{2, 1}, 1, false) == 1 && LivePause.since(new int[]{2, 1}, -1, true) == 1);
    check("never past the piece itself", LivePause.since(new int[]{1, 1}, 1, true) == 1);
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }
}
