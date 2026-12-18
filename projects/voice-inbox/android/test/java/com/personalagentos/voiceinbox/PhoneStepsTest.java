package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The on-phone steps (PhoneSteps) against a pretend phone and a pretend Jev:
 * the same rules as scripts/phone_steps.py, and the same screen outline and
 * question wording, checked against test/resources/phone-steps-parity.json,
 * which scripts/phone_steps.py wrote (18 Dec 2026).
 */
public final class PhoneStepsTest {

  private static int failures = 0;
  private static int checks = 0;
  private static String home;
  private static String next;

  /** Screens in turn; each act moves to the next screen given, or stays. */
  static class Pretend implements PhoneSteps.Phone {
    String screen;
    String after;
    String app = "com.example.clock";
    final List<String> acts = new ArrayList<String>();
    int looks = 0;
    boolean stopAt = false;

    Pretend(String screen, String after) {
      this.screen = screen;
      this.after = after;
    }

    @Override
    public String look() throws PhoneSteps.Stopped {
      looks++;
      return screen;
    }

    @Override
    public String app() {
      return app;
    }

    @Override
    public String act(String kind, PhoneSteps.Item item, String text) throws PhoneSteps.Stopped {
      if (stopAt) throw new PhoneSteps.Stopped("stopped: the person pressed Stop");
      acts.add(kind + (item == null ? "" : " " + item.id + "@" + item.index) + (text == null ? "" : " " + text));
      if (after != null) screen = after;
      return screen;
    }

    @Override
    public void pause(long ms) {}

    @Override
    public long now() {
      return 0;
    }
  }

  /** Answers from a plan, one map per question asked; unnamed questions get "none" / 0.02. */
  static class Plan implements PhoneSteps.Asker {
    final List<Map<String, Object>> says = new ArrayList<Map<String, Object>>();
    final List<Map<String, Object>> states = new ArrayList<Map<String, Object>>();
    final List<Map<String, Object>> asked = new ArrayList<Map<String, Object>>();

    Plan add(Object... pairs) {
      Map<String, Object> m = new LinkedHashMap<String, Object>();
      for (int i = 0; i < pairs.length; i += 2) m.put((String) pairs[i], pairs[i + 1]);
      says.add(m);
      return this;
    }

    @Override
    @SuppressWarnings("unchecked")
    public Map<String, Object> ask(Map<String, Object> state, Map<String, Object> questions) {
      states.add(state);
      asked.add(questions);
      Map<String, Object> say = says.isEmpty() ? new LinkedHashMap<String, Object>() : says.remove(0);
      Map<String, Object> answers = new LinkedHashMap<String, Object>();
      for (Map.Entry<String, Object> q : questions.entrySet()) {
        Map<String, Object> question = (Map<String, Object>) q.getValue();
        Map<String, Object> a = new LinkedHashMap<String, Object>();
        if ("noul".equals(question.get("type"))) {
          a.put("noul", say.containsKey(q.getKey()) ? say.get(q.getKey()) : 0.02);
        } else {
          String pick = say.containsKey(q.getKey()) ? (String) say.get(q.getKey()) : "none";
          Map<String, Object> odds = new LinkedHashMap<String, Object>();
          odds.put(pick, 0.9);
          a.put("choice", pick);
          a.put("probabilities", odds);
        }
        answers.put(q.getKey(), a);
      }
      return answers;
    }
  }

  static Map<String, Object> run(Pretend phone, Plan jev, Map<String, String> values, Set<String> plain,
      String... steps) {
    return PhoneSteps.run("use the clock", Arrays.asList(steps), values, new LinkedHashMap<String, String>(), plain,
        phone, jev, new LinkedHashMap<String, Object>());
  }

  static Map<String, Object> run(Pretend phone, Plan jev, String... steps) {
    return run(phone, jev, new LinkedHashMap<String, String>(), new HashSet<String>(), steps);
  }

  @SuppressWarnings("unchecked")
  public static void main(String[] args) throws Exception {
    Map<String, Object> parity = (Map<String, Object>) MiniJson.parse(new String(Files.readAllBytes(
        Paths.get("test", "resources", "phone-steps-parity.json")), StandardCharsets.UTF_8));
    home = (String) parity.get("home");
    next = home.replace("Count down", "Running").replace("checked=\"false\"", "checked=\"true\"");

    // The same outline and items as the Mac's phone_steps.py.
    PhoneSteps.Screen s = PhoneSteps.readScreen(home);
    check("outline matches phone_steps.py", parity.get("outline").equals(s.outline));
    List<Object> items = (List<Object>) parity.get("items");
    boolean same = items.size() == s.items.size();
    for (int i = 0; same && i < items.size(); i++) {
      List<Object> want = (List<Object>) items.get(i);
      PhoneSteps.Item got = s.items.get(i);
      same = want.get(0).equals(got.id) && want.get(1).equals(got.name) && want.get(2).equals(got.role)
          && want.get(3).equals(got.line) && (want.get(4) == null ? got.on == null : want.get(4).equals(got.on));
    }
    check("items match phone_steps.py", same);

    // The same questions, word for word.
    PhoneSteps.Hider plainText = new PhoneSteps.Hider() {
      @Override
      public String hide(String text) {
        return text;
      }
    };
    Map<String, String> none = new LinkedHashMap<String, String>();
    check("questions with the next step match phone_steps.py",
        parity.get("q1").equals(MiniJson.write(PhoneSteps.questionsFor(s.items, none, plainText, "turn on Vibrate"))));
    Map<String, String> city = new LinkedHashMap<String, String>();
    city.put("city", "where to go");
    check("questions with a value match phone_steps.py",
        parity.get("q2").equals(MiniJson.write(PhoneSteps.questionsFor(s.items, city, plainText, ""))));

    // A row is found and pressed by its node.
    String indexed = home.replace("clickable=\"true\" bounds=\"[0,300]", "i=\"7\" clickable=\"true\" bounds=\"[0,300]");
    Pretend p = new Pretend(indexed, next);
    Map<String, Object> out = run(p, new Plan().add("action", "tap", "target", "e1").add("step_done", 0.6), "open Timer");
    check("tap: done", "done".equals(out.get("status")) && p.acts.equals(Arrays.asList("tap e1@7")));

    // Nothing fits: read again once; a settled screen gets one picture; refused, it is handed back untouched.
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "none"), "open Timer");
    check("nothing fits, picture refused: handed back untouched", "handed_back".equals(out.get("status"))
        && p.acts.isEmpty() && !Boolean.TRUE.equals(out.get("picture_may_help")) && p.looks == 2);

    // Nothing fits, then the picture settles it: asked again with the picture.
    final int[] snaps = {0};
    p = new Pretend(home, next) {
      @Override
      public byte[] picture() {
        snaps[0]++;
        return new byte[]{1, 2, 3};
      }
    };
    final List<byte[]> sentPictures = new ArrayList<byte[]>();
    Plan seeing = new Plan() {
      @Override
      public Map<String, Object> ask(Map<String, Object> state, Map<String, Object> questions, byte[] picture) {
        sentPictures.add(picture);
        return ask(state, questions);
      }
    };
    seeing.add("action", "none").add("action", "tap", "target", "e1").add("step_done", 0.6);
    out = run(p, seeing, "open Timer");
    check("picture: asked again with it and done", "done".equals(out.get("status")) && snaps[0] == 1
        && p.acts.equals(Arrays.asList("tap e1@-1")) && sentPictures.size() == 3
        && sentPictures.get(0) == null && sentPictures.get(1) != null && sentPictures.get(2) == null
        && "screen".equals(seeing.states.get(1).get("screen_picture"))
        && MiniJson.write(seeing.asked.get(1)).contains("screen_picture is a picture")
        && !MiniJson.write(seeing.asked.get(0)).contains("screen_picture"));
    // Jev refuses the picture: handed back as without one, never a dead end.
    p = new Pretend(home, next) {
      @Override
      public byte[] picture() {
        return new byte[]{9};
      }
    };
    Plan refusing = new Plan() {
      @Override
      public Map<String, Object> ask(Map<String, Object> state, Map<String, Object> questions, byte[] picture)
          throws PhoneSteps.Unavailable {
        if (picture != null) throw new PhoneSteps.Unavailable("TypeSafe did not answer (HTTP 400: Invalid image dimensions.)");
        return ask(state, questions);
      }
    };
    refusing.add("action", "none");
    Map<String, Object> progress = new LinkedHashMap<String, Object>();
    out = PhoneSteps.run("use the clock", Arrays.asList("open Timer"), new LinkedHashMap<String, String>(),
        new LinkedHashMap<String, String>(), new HashSet<String>(), p, refusing, progress);
    check("picture refused by Jev: handed back, a picture may still help", "handed_back".equals(out.get("status"))
        && Boolean.TRUE.equals(out.get("picture_may_help")) && String.valueOf(out.get("why")).contains("Invalid image")
        && Integer.valueOf(1).equals(progress.get("pictures_refused")) && p.acts.isEmpty());

    // A supplied value on screen: no picture, since a picture cannot hide it.
    snaps[0] = 0;
    Map<String, String> secret = new LinkedHashMap<String, String>();
    secret.put("city", "Pune");
    p = new Pretend(home.replace("Count down", "Pune soon"), next) {
      @Override
      public byte[] picture() {
        snaps[0]++;
        return new byte[]{1};
      }
    };
    out = run(p, new Plan().add("action", "none"), secret, new HashSet<String>(), "open Timer");
    check("picture: never with a hidden value on screen", "handed_back".equals(out.get("status")) && snaps[0] == 0);
    check("ambiguous: handed back", "handed_back".equals(run(new Pretend(home, next),
        new Plan().add("action", "tap", "target", "ambiguous"), "open Timer").get("status")));

    // Results still loading: the fresh screen is asked about again.
    final String loaded = home.replace("Count down", "Loaded");
    p = new Pretend(home, next) {
      @Override
      public String look() throws PhoneSteps.Stopped {
        looks++;
        return looks == 1 ? screen : (screen = loaded);
      }
    };
    Plan jev = new Plan().add("action", "none").add("action", "tap", "target", "e1").add("step_done", 0.6);
    out = run(p, jev, "open Timer");
    check("loading: read again and done", "done".equals(out.get("status"))
        && ((String) jev.states.get(1).get("text")).contains("Loaded"));

    // A final press stays with the assistant.
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "tap", "target", "e2"), "go on");
    check("final word: needs_you", "needs_you".equals(out.get("status")) && p.acts.isEmpty());
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "tap", "target", "e1", "irreversible", 0.7), "go on");
    check("final odds: needs_you", "needs_you".equals(out.get("status")) && p.acts.isEmpty());

    // Enter never in a chat app.
    p = new Pretend(home, next);
    p.app = "com.whatsapp";
    out = run(p, new Plan().add("action", "enter"), "press Enter to show the search results");
    check("enter in a chat: needs_you", "needs_you".equals(out.get("status")) && p.acts.isEmpty());
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "enter", "irreversible", 0.7).add("step_done", 0.9),
        "press Enter to show the search results");
    check("enter for a search goes through", "done".equals(out.get("status")) && p.acts.equals(Arrays.asList("enter")));

    // A switch already right is left alone; one that is off is turned on.
    p = new Pretend(next, next);
    out = run(p, new Plan().add("action", "turn_on", "target", "e3"), "turn on Vibrate");
    check("switch already on: untouched", "done".equals(out.get("status")) && p.acts.isEmpty());
    p = new Pretend(home, next);
    out = run(p, new Plan().add("action", "turn_on", "target", "e3"), "turn on Vibrate");
    check("switch turned on", "done".equals(out.get("status")) && p.acts.equals(Arrays.asList("turn_on e3@-1")));

    // A password field: hands back before asking.
    jev = new Plan();
    out = run(new Pretend(home.replace("content-desc=\"Label\"", "content-desc=\"Label\" password=\"true\""), next),
        jev, "open Timer");
    check("password: handed back, nothing asked", "handed_back".equals(out.get("status")) && jev.states.isEmpty());

    // Values: hidden unless plain; typed into the chosen box.
    String typed = home.replace("text=\"\" content-desc=\"Label\"", "text=\"Pune\" content-desc=\"Label\" focused=\"true\"");
    Map<String, String> values = new LinkedHashMap<String, String>();
    values.put("city", "Pune");
    p = new Pretend(home.replace("Count down", "Pune soon"), typed);
    jev = new Plan().add("action", "type", "target", "e5", "value", "city");
    out = run(p, jev, values, new HashSet<String>(), "type the value named city into Label");
    check("typed into the box", "done".equals(out.get("status")) && p.acts.equals(Arrays.asList("type e5@-1 Pune")));
    check("a value never leaves", !MiniJson.write(jev.states).contains("Pune")
        && MiniJson.write(jev.states).contains("(supplied value) soon"));
    p = new Pretend(home.replace("Count down", "Pune soon"), typed);
    jev = new Plan().add("action", "type", "target", "e5", "value", "city");
    run(p, jev, values, new HashSet<String>(Arrays.asList("city")), "type the value named city into Label");
    check("a plain value stays readable", MiniJson.write(jev.states).contains("Pune soon"));

    // The step check also answers the next step: two steps, two questions.
    p = new Pretend(home, next);
    jev = new Plan().add("action", "tap", "target", "e1")
        .add("step_done", 0.6, "next_action", "turn_on", "next_target", "e3");
    out = run(p, jev, "open Timer", "turn on Vibrate");
    check("next step carried", "done".equals(out.get("status")) && jev.asked.size() == 2
        && !jev.asked.get(0).containsKey("next_action") && jev.asked.get(1).containsKey("next_target")
        && !jev.states.get(1).containsKey("next_step"));

    // Stop ends it at once.
    p = new Pretend(home, next);
    p.stopAt = true;
    out = run(p, new Plan().add("action", "tap", "target", "e1"), "open Timer");
    check("stop: stopped", "stopped".equals(out.get("status")));

    // Answers that were not offered are refused.
    Map<String, Object> qs = PhoneSteps.questionsFor(s.items, none, plainText, "");
    boolean refused = false;
    try {
      PhoneSteps.check("{\"answers\":{\"action\":{\"choice\":\"fly\",\"probabilities\":{\"fly\":1}}}}", qs);
    } catch (PhoneSteps.Unavailable e) {
      refused = true;
    }
    check("an answer that was not offered is refused", refused);

    // MiniJson round trip.
    Object back = MiniJson.parse("{\"a\":[1,2.5,\"x\\\"y\\n\",true,null],\"b\":{}}");
    check("json round trip", "{\"a\":[1,2.5,\"x\\\"y\\n\",true,null],\"b\":{}}".equals(MiniJson.write(back)));

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }
}
