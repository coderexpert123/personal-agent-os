package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Map;

/**
 * The server voice: how a reply is cut into sentences (LiveText.sentences) and what is said by which voice
 * (LiveVoiceStream). What must not happen: a cut inside a number or a short form; words lost; a sentence out of
 * order or said by both voices; a late answer played; the phone's voice waiting longer than 2.5 s; stop not stopping.
 */
public final class LiveVoiceTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    splitter();
    requests();
    order();
    timeout();
    errors();
    midway();
    start();
    stop();
    dry();
    others();
    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static final String A = "The first sentence is comfortably longer than forty.";
  private static final String B = "The second sentence is also longer than forty letters.";
  private static final String C = "And the third one is just as long as the others are.";

  private static void splitter() {
    check("three sentences", LiveText.sentences(A + " " + B + " " + C).equals(Arrays.asList(A, B, C)));
    // More than forty letters stand on both sides of each full stop, so only the rule keeps the sentence whole.
    String before = "I looked through all of the papers and they say that ", after = " for the whole of the coming month, as you had asked";
    for (String inside : new String[]{
        "the total is 3.5 lakh", "you paid Rs. 500", "you see Dr. Rao", "it is at 9 a.m. today", "K. Rao signs", "you have Flat No. 12"}) {
      String whole = before + inside + after;
      check("not cut: " + whole, LiveText.sentences(whole).equals(Arrays.asList(whole)));
    }
    String danda = "\u092f\u0939 \u092a\u0939\u0932\u093e \u0935\u093e\u0915\u094d\u092f \u0939\u0948 \u091c\u094b \u091a\u093e\u0932\u0940\u0938 \u0905\u0915\u094d\u0937\u0930\u094b\u0902 \u0938\u0947 \u0915\u093e\u092b\u093c\u0940 \u0932\u0902\u092c\u093e \u0939\u0948\u0964";
    check("cut at a danda", LiveText.sentences(danda + " " + danda).equals(Arrays.asList(danda, danda)));
    check("? and ! cut", LiveText.sentences("Shall I send the message to your brother now? " + B).size() == 2
        && LiveText.sentences("The payment went through without any trouble! " + B).size() == 2);
    check("short ones join the next", LiveText.sentences("Done. Sent. " + A).equals(Arrays.asList("Done. Sent. " + A)));
    check("a short last one joins the one before", LiveText.sentences(A + " Okay?").equals(Arrays.asList(A + " Okay?")));
    check("a short reply stays", LiveText.sentences("Yes.").equals(Arrays.asList("Yes.")));
    check("empty gives none", LiveText.sentences("").isEmpty() && LiveText.sentences("  ").isEmpty());
    StringBuilder b = new StringBuilder();
    for (int i = 0; i < 260; i++) b.append(i % 9 == 8 ? "word, " : "word ");
    for (String text : new String[]{b.toString().trim(), b.toString().trim() + ". Ok.", repeat('x', 1203), repeat('y', 501)}) {
      List<String> parts = LiveText.sentences(text);
      boolean sized = true;
      for (String part : parts) sized &= part.length() >= 40 && part.length() <= 500;
      check("long text in parts of 40 to 500: " + text.length(), sized && parts.size() > 1);
      check("nothing lost: " + text.length(), join(parts, "").replace(" ", "").equals(text.replace(" ", "")));
    }
    check("cut at a comma", LiveText.sentences(b.toString().trim()).get(0).endsWith(","));
  }

  // --- A server that answers what it is told to -------------------------------------------------------

  private static final class Server implements LiveVoiceStream.Post, LiveVoiceStream.Clock {
    long now = 1000;
    final List<Map<?, ?>> asked = new ArrayList<Map<?, ?>>();
    String next;
    Exception fails;
    /** Run while the request is out, as stop() or the time limit would. */
    Runnable during;

    @Override
    public String post(String json) throws Exception {
      asked.add((Map<?, ?>) MiniJson.parse(json));
      if (during != null) during.run();
      if (fails != null) throw fails;
      return next;
    }

    @Override
    public long now() {
      return now;
    }

    void audio(int bytes, boolean end) {
      fails = null;
      next = "{\"ok\":true,\"rate\":24000,\"audio\":\"" + Base64.getEncoder().encodeToString(new byte[bytes]) + "\",\"end\":" + end + "}";
    }
  }

  private static LiveVoiceStream queue(Server server, String... sentences) {
    LiveVoiceStream queue = new LiveVoiceStream();
    queue.add(Arrays.asList(sentences), server.now);
    return queue;
  }

  private static void fetch(LiveVoiceStream queue, Server server) {
    queue.fetch(queue.toFetch(), "live-1234", server, server);
  }

  /** What is left to say, in order, as "server:text" or "own:text"; empties the queue. */
  private static List<String> said(LiveVoiceStream queue) {
    List<String> out = new ArrayList<String>();
    for (LiveVoiceStream.Part part = queue.head(); part != null; part = queue.head()) {
      out.add((queue.own(part) ? "own:" : "server:") + part.text);
      queue.done(part);
    }
    return out;
  }

  private static void requests() {
    Server server = new Server();
    LiveVoiceStream queue = queue(server, A, B);
    LiveVoiceStream.Part first = queue.toFetch();
    server.audio(14_400, false);
    fetch(queue, server);
    check("the next sentence waits for all of this one", queue.toFetch() == first && queue.size(first) == 14_400);
    server.audio(200, true);
    fetch(queue, server);
    check("then it is asked for", queue.toFetch() != first && queue.toFetch().text.equals(B));
    server.audio(100, true);
    fetch(queue, server);
    check("all asked: nothing more", queue.toFetch() == null);
    Map<?, ?> one = server.asked.get(0), two = server.asked.get(1), three = server.asked.get(2);
    check("the request has the contract's fields", one.keySet().equals(new java.util.HashSet<String>(Arrays.asList("session", "text", "id", "at")))
        && "live-1234".equals(one.get("session")) && A.equals(one.get("text")));
    check("at counts the bytes received", ((Number) one.get("at")).intValue() == 0 && ((Number) two.get("at")).intValue() == 14_400
        && ((Number) three.get("at")).intValue() == 0);
    check("one id for each text", one.get("id").equals(two.get("id")) && !one.get("id").equals(three.get("id"))
        && ((String) one.get("id")).matches("[a-z0-9-]{8,64}"));
    check("the pieces are joined", queue.size(first) == 14_600 && queue.complete(first)
        && queue.read(first, 14_400, 4800).length == 200 && queue.read(first, 0, 4800).length == 4800);
  }

  private static void order() {
    Server server = new Server();
    LiveVoiceStream queue = queue(server, A, B);
    queue.add(Arrays.asList(C), server.now);
    check("order kept", said(queue).equals(Arrays.asList("server:" + A, "server:" + B, "server:" + C)));
  }

  private static void timeout() {
    Server server = new Server();
    LiveVoiceStream queue = queue(server, A, B);
    queue.tick(server.now + 100_000);
    check("no time limit before it is asked for", !queue.own(queue.head()));
    final LiveVoiceStream waiting = queue;
    final Server slow = server;
    final List<Boolean> early = new ArrayList<Boolean>();
    server.during = new Runnable() {
      @Override
      public void run() {
        waiting.tick(slow.now + 2_499);
        early.add(waiting.own(waiting.head()));
        slow.now += 2_500;
        waiting.tick(slow.now);
      }
    };
    server.audio(14_400, true);
    fetch(queue, server);
    check("not before 2.5 s", !early.get(0));
    check("the reason is told once", queue.takeWhy() != null && queue.takeWhy() == null);
    check("a late answer is dropped", queue.size(queue.head()) == 0);
    check("nothing more is asked", queue.toFetch() == null);
    // The 60 s rule.
    queue.add(Arrays.asList(C), server.now + 59_999);
    check("that and all that wait go to the phone's voice", said(queue).equals(Arrays.asList("own:" + A, "own:" + B, "own:" + C)));
    queue.add(Arrays.asList(A), server.now + 59_999);
    check("for 60 s the phone's voice at once", said(queue).equals(Arrays.asList("own:" + A)));
    queue.add(Arrays.asList(A), server.now + 60_000);
    check("then the server again", said(queue).equals(Arrays.asList("server:" + A)));

    // The second sentence is late while the first still plays: the first stays the server's.
    server = new Server();
    queue = queue(server, A, B);
    server.audio(14_400, true);
    fetch(queue, server);
    final LiveVoiceStream later = queue;
    final Server late = server;
    server.during = new Runnable() {
      @Override
      public void run() {
        later.tick(late.now + 2_500);
      }
    };
    fetch(queue, server);
    check("only from the late sentence on", said(queue).equals(Arrays.asList("server:" + A, "own:" + B)));
  }

  private static void errors() {
    String[][] bad = {
        {"ok false", "{\"ok\":false}"},
        {"not signed in", null},
        {"not JSON", "<html>"},
        {"an odd number of bytes", "{\"ok\":true,\"rate\":24000,\"audio\":\"AAAA\",\"end\":false}"},
        {"another rate", "{\"ok\":true,\"rate\":16000,\"audio\":\"AAA=\",\"end\":true}"},
        {"no sound at all", "{\"ok\":true,\"rate\":24000,\"audio\":\"\",\"end\":true}"}};
    for (String[] one : bad) {
      Server server = new Server();
      LiveVoiceStream queue = queue(server, A, B);
      server.next = one[1];
      fetch(queue, server);
      check(one[0] + ": the phone's voice", queue.takeWhy() != null && said(queue).equals(Arrays.asList("own:" + A, "own:" + B)));
    }
    Server server = new Server();
    LiveVoiceStream queue = queue(server, A);
    server.fails = new java.io.IOException("HTTP 500");
    fetch(queue, server);
    String why = queue.takeWhy();
    check("a failed request: the phone's voice, the code told", why.contains("HTTP 500") && !why.contains(A)
        && said(queue).equals(Arrays.asList("own:" + A)));
  }

  private static void midway() {
    int whole = A.length() * 48_000 / 14;
    for (boolean most : new boolean[]{true, false}) {
      Server server = new Server();
      LiveVoiceStream queue = queue(server, A, B);
      server.audio((most ? whole * 3 / 4 : whole / 4) & ~1, false);
      fetch(queue, server);
      server.next = "{\"ok\":false}";
      fetch(queue, server);
      check("what came is still played", !queue.own(queue.head()) && queue.complete(queue.head()) && queue.size(queue.head()) > 0);
      check("the whole sentence again, however much of it came (" + most + ")",
          said(queue).equals(Arrays.asList("server:" + A, "own:" + A, "own:" + B)));
    }
  }

  private static void start() {
    Server server = new Server();
    LiveVoiceStream queue = queue(server, A);
    LiveVoiceStream.Part part = queue.head();
    server.audio(14_400, false);
    fetch(queue, server);
    check("a run does not start on 0.3 s", !queue.enough(part, 0, false, false));
    check("after running dry 0.3 s is enough", queue.enough(part, 0, false, true) && !queue.enough(part, 2, false, true));
    check("while it plays, what comes goes on at once", queue.enough(part, 14_000, true, true));
    server.audio(14_400, false);
    fetch(queue, server);
    check("a run starts on 0.6 s", queue.enough(part, 0, false, false) && !queue.enough(part, 2, false, false));
    server = new Server();
    queue = queue(server, A);
    server.audio(4_000, true);
    fetch(queue, server);
    check("a short sentence that has ended starts", queue.enough(queue.head(), 0, false, false));
  }

  private static void stop() {
    final Server server = new Server();
    final LiveVoiceStream queue = queue(server, A, B);
    server.during = new Runnable() {
      @Override
      public void run() {
        queue.stop();
      }
    };
    server.audio(14_400, false);
    fetch(queue, server);
    check("stop empties it", queue.head() == null && queue.toFetch() == null);
    // Its late answer, or failure, changes nothing for what comes after.
    queue.add(Arrays.asList(C), server.now);
    check("a fresh start after stop", queue.size(queue.head()) == 0 && said(queue).equals(Arrays.asList("server:" + C)));
    server.during = null;
    queue.add(Arrays.asList(A), server.now);
    final LiveVoiceStream.Part part = queue.toFetch();
    server.during = new Runnable() {
      @Override
      public void run() {
        queue.stop();
      }
    };
    server.fails = new java.io.IOException("HTTP 500");
    queue.fetch(part, "live-1234", server, server);
    queue.add(Arrays.asList(B), server.now);
    check("a failure after stop starts no 60 s rule", queue.takeWhy() == null && said(queue).equals(Arrays.asList("server:" + B)));
    // A thread of the stopped run that asks for the same sentence again adds nothing twice.
    final Server again = new Server();
    final LiveVoiceStream twice = queue(again, A);
    again.audio(14_400, false);
    final LiveVoiceStream.Part same = twice.head();
    again.during = new Runnable() {
      @Override
      public void run() {
        again.during = null;
        twice.fetch(same, "live-1234", again, again);
        // The older request's answer comes back last, and with less.
        again.audio(200, false);
      }
    };
    twice.fetch(same, "live-1234", again, again);
    check("an older request's answer changes nothing", twice.size(same) == 14_400);
  }

  /** A sound that stops coming, and a phone that cannot play: the phone's voice, nothing lost. */
  private static void dry() {
    Server server = new Server();
    LiveVoiceStream queue = queue(server, A, B);
    server.audio(14_400, false);
    fetch(queue, server);
    LiveVoiceStream.Part part = queue.head();
    queue.waiting(part, true, 10_000);
    queue.waiting(part, false, 13_000);
    queue.waiting(part, false, 30_000);
    check("time in which something is heard does not count", !queue.complete(part) && queue.takeWhy() == null);
    queue.waiting(part, true, 40_000);
    queue.waiting(part, true, 40_999);
    check("not before 4 s of silence altogether", !queue.complete(part));
    queue.waiting(part, true, 41_000);
    check("then what came is played and the phone says it again, with the rest", queue.complete(part)
        && said(queue).equals(Arrays.asList("server:" + A, "own:" + A, "own:" + B)));
    server = new Server();
    queue = queue(server, A, B);
    server.audio(14_400, true);
    fetch(queue, server);
    queue.waiting(queue.head(), true, 0);
    queue.waiting(queue.head(), true, 60_000);
    check("a sentence that is all there never counts", queue.takeWhy() == null);
    queue.ownVoice("broken", server.now);
    queue.add(Arrays.asList(C), server.now + 1);
    check("a phone that cannot play says all itself", said(queue).equals(Arrays.asList("own:" + A, "own:" + B, "own:" + C)));
  }

  /** The other assistant's news: the phone's own voice in its turn, and not one request carries its words. */
  private static void others() {
    Server server = new Server();
    LiveVoiceStream queue = queue(server, A);
    queue.add(Arrays.asList(B), server.now, true);
    queue.add(Arrays.asList(C), server.now);
    server.audio(200, true);
    while (queue.toFetch() != null) fetch(queue, server);
    List<Object> sent = new ArrayList<Object>();
    for (Map<?, ?> one : server.asked) sent.add(one.get("text"));
    check("the other assistant's words are never sent", sent.equals(Arrays.asList(A, C)));
    check("and are said in their turn, by the phone", said(queue).equals(Arrays.asList("server:" + A, "own:" + B, "server:" + C)));
    queue.add(Arrays.asList(B), server.now, true);
    queue.add(Arrays.asList(A), server.now);
    check("which is no failure of the server's voice", said(queue).equals(Arrays.asList("own:" + B, "server:" + A)));
    queue.ownVoice("broken", server.now);
    queue.takeWhy();
    queue.add(Arrays.asList(B), server.now, true);
    check("also while the server's voice is out", said(queue).equals(Arrays.asList("own:" + B)));
  }

  private static String repeat(char c, int times) {
    char[] out = new char[times];
    Arrays.fill(out, c);
    return new String(out);
  }

  private static String join(List<String> parts, String with) {
    StringBuilder b = new StringBuilder();
    for (String part : parts) b.append(b.length() == 0 ? "" : with).append(part);
    return b.toString();
  }

  private static void check(String what, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL " + what);
    }
  }
}
