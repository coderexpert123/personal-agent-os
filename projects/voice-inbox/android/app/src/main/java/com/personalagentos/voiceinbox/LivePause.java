package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * What becomes of the things a pause of live mode falls upon: the request in hand, a question on the screen, and
 * answers that were on their way. Nothing decided before the pause touches the phone after it: the server looks at
 * the screen afresh and plans anew. No Android types: LivePauseTest runs it.
 */
final class LivePause {

  /** The answer counts as it is. */
  static final int AS_IS = 0;
  /** The answer is forgotten. */
  static final int DROP = 1;
  /** It would touch the phone: the request goes back to the server instead. */
  static final int WORK = 2;

  private LivePause() {}

  /** An answer from before Go on. asked: a question about a press stood when they paused, and that is asked anew. */
  static int late(Map<String, Object> reply, boolean asked) {
    String route = LiveText.text(reply, "route");
    if ("failed".equals(route) || "busy".equals(route) || "ignore".equals(route) || "pin".equals(route)
        || "player".equals(route) || "open_work".equals(route)) return DROP;
    if (Boolean.TRUE.equals(reply.get("hand"))) return AS_IS;
    boolean moves = "job".equals(route) || "open_app".equals(route) || "press".equals(route) || "hands".equals(route)
        || "ask".equals(route) && presses(LiveText.map(reply, "pending"));
    return !moves ? AS_IS : asked ? DROP : WORK;
  }

  /** The question is about a press. */
  static boolean presses(Map<String, Object> pending) {
    String kind = LiveText.text(pending, "kind");
    return "press".equals(kind) || "hands".equals(kind);
  }

  /** The request without anything to do by itself, for the server to plan afresh; null when there is none. */
  static Map<String, Object> kept(Map<String, Object> reply, String doing) {
    String heard = LiveText.text(reply, "heard");
    Map<String, Object> mission = LiveText.map(reply, "mission"), job = LiveText.map(reply, "job");
    if (mission == null) mission = LiveText.map(LiveText.map(reply, "pending"), "mission");
    // The words of a press are the yes to it, not the request.
    if (heard.isEmpty() || "press".equals(LiveText.text(reply, "route")) && !doing.isEmpty()) heard = doing;
    if (heard.isEmpty() && mission == null && job == null) return null;
    Map<String, Object> out = work(heard, mission);
    if (job != null) out.put("job", job);
    if (Boolean.TRUE.equals(reply.get("paused"))) {
      for (String name : new String[]{"done", "did"}) if (reply.containsKey(name)) out.put(name, reply.get(name));
    }
    return out;
  }

  /** The request behind a question about a press. */
  static Map<String, Object> afterQuestion(Map<String, Object> pending, String doing) {
    Map<String, Object> mission = LiveText.map(pending, "mission");
    return doing.isEmpty() && mission == null ? null : work(doing, mission);
  }

  private static Map<String, Object> work(String heard, Map<String, Object> mission) {
    Map<String, Object> out = new LinkedHashMap<String, Object>();
    out.put("route", "job");
    out.put("paused", true);
    out.put("seen", true);
    out.put("heard", heard);
    if (mission != null) out.put("mission", mission);
    return out;
  }

  /** Whether a question that stood at the pause is put again after it. null: it wants words. */
  static boolean again(Map<String, Object> pending) {
    String kind = LiveText.text(pending, "kind");
    return pending == null || "open".equals(kind) || "hand".equals(kind);
  }

  /** One thing done for the request in hand. work may be null: then nothing goes on. */
  static void did(Map<String, Object> work, String what) {
    if (work == null) return;
    List<String> all = new ArrayList<String>(LiveText.list(work, "did"));
    all.add(what);
    work.put("did", all);
  }

  /** What a job of it did comes after what was done before. */
  static void add(Map<String, Object> work, Map<String, Object> progress) {
    if (work == null || progress == null) return;
    if (progress.containsKey("done")) work.put("done", progress.get("done"));
    for (String one : LiveText.list(progress, "did")) did(work, one);
  }

  /** The steps after a PIN: counted anew. */
  static void left(Map<String, Object> work, Map<String, Object> job) {
    if (work == null) return;
    work.put("job", job);
    work.remove("done");
  }

  /** In words for the server. sure: false when a pause fell on it. */
  static String pressed(Map<String, Object> press, boolean sure) {
    String label = LiveText.text(press, "label");
    return made("pressed ", "enter".equals(LiveText.text(press, "key")) ? "Enter" : label.isEmpty() ? "the button" : "\"" + label + "\"", sure);
  }

  /** Never the secret itself. */
  static String typed(String kind, boolean sure) {
    return made("typed the ", "password".equals(kind) || "code".equals(kind) ? kind : "PIN", sure);
  }

  private static String made(String how, String what, boolean sure) {
    return sure ? how + what : "may have " + how + what + " just before the pause";
  }

  /** The first piece this one is joined with: none from before a pause that fell on a question about a press. */
  static int since(int[] piece, int restSeq, boolean asked) {
    return asked && piece[0] > restSeq ? Math.max(piece[1], restSeq + 1) : piece[1];
  }

  /** The result of a kept request, for the server: the person used the phone, and what was done before that. */
  static void tell(Map<String, Object> result, Map<String, Object> reply) {
    result.put("status", "handed_back");
    result.put("why", PhoneControlSession.PAUSED_WHY);
    result.put("done", LiveText.list(reply, "done"));
    result.put("did", LiveText.list(reply, "did"));
  }
}
