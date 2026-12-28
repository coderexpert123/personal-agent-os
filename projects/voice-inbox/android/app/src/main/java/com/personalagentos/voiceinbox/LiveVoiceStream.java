package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * What LiveVoice still has to say, sentence by sentence, and which voice says each: the server's (its sound fetched
 * here in pieces) or the phone's own when that one is late or fails. No Android types (LiveVoiceTest).
 */
final class LiveVoiceStream {

  /** A sentence with no sound this long after it was asked for is said by the phone's own voice. */
  static final long FIRST_MS = 2_500;
  /** After the server's voice failed, the phone's own is used at once for this long. */
  static final long OWN_MS = 60_000;
  static final int RATE = 24_000;
  /** Sound in hand before a run is heard (0.6 s), and before it goes on after running dry (0.3 s): no stutter. */
  static final int START_BYTES = 28_800, AGAIN_BYTES = 14_400;
  /** A sentence that has left the speaker silent this long altogether (a stall, or a link too slow) is the phone's. */
  static final long DRY_MS = 4_000;

  /** One request to voice-live/voice: the answer's text, or null when nobody is signed in. */
  interface Post {
    String post(String json) throws Exception;
  }

  interface Clock {
    long now();
  }

  static final class Part {
    final String text;
    private final String id = UUID.randomUUID().toString();
    private boolean own;
    /** No more sound is coming. */
    private boolean complete;
    /** Said or stopped: an answer for it is too late. */
    private boolean gone;
    private byte[] audio = new byte[0];
    private int size;
    private long askedAt = -1;
    /** How long the speaker has waited for its sound, and since when it does now. */
    private long dry, drySince = -1;

    private Part(String text, boolean own) {
      this.text = text;
      this.own = own;
    }
  }

  private final List<Part> parts = new ArrayList<Part>();
  private long ownUntil = Long.MIN_VALUE;
  private String why;

  /** After what waits already. */
  synchronized void add(List<String> sentences, long now) {
    add(sentences, now, false);
  }

  /** ownOnly: words that must not leave the phone (the other assistant's news); only the phone's voice says them. */
  synchronized void add(List<String> sentences, long now, boolean ownOnly) {
    boolean failing = now < ownUntil;
    if (failing) why = "the server voice failed less than a minute ago";
    else if (ownOnly) why = "the other assistant's news";
    for (String text : sentences) parts.add(new Part(text, failing || ownOnly));
  }

  /** The one to be said now, or null. */
  synchronized Part head() {
    return parts.isEmpty() ? null : parts.get(0);
  }

  synchronized void done(Part part) {
    part.gone = true;
    parts.remove(part);
  }

  synchronized void stop() {
    for (Part part : parts) part.gone = true;
    parts.clear();
    why = null;
  }

  synchronized boolean own(Part part) {
    return part.own;
  }

  synchronized boolean complete(Part part) {
    return part.complete;
  }

  synchronized int size(Part part) {
    return part.size;
  }

  /** Up to most bytes of its sound from byte from on. */
  synchronized byte[] read(Part part, int from, int most) {
    return Arrays.copyOfRange(part.audio, from, from + Math.max(0, Math.min(most, part.size - from)));
  }

  /**
   * Whether its sound may go to the speaker, which has had it up to byte from. While something still plays, at once;
   * with nothing playing, only with enough in hand, or all there is. begun: this run's sound has been heard before.
   */
  synchronized boolean enough(Part part, int from, boolean playing, boolean begun) {
    return playing || part.complete || part.size - from >= (begun ? AGAIN_BYTES : START_BYTES);
  }

  /** The sentence whose sound is asked for next: the one before has all of its own. */
  synchronized Part toFetch() {
    for (Part part : parts) if (!part.own && !part.complete) return part;
    return null;
  }

  /** Why the phone's own voice is used, once; else null. */
  synchronized String takeWhy() {
    String out = why;
    why = null;
    return out;
  }

  /** Time passes: a sentence asked for and still without sound falls to the phone's own voice. */
  synchronized void tick(long now) {
    Part part = toFetch();
    if (part != null && part.size == 0 && part.askedAt >= 0 && now - part.askedAt >= FIRST_MS) {
      failed(part, "no sound after " + FIRST_MS + " ms", now);
    }
  }

  /** Told while this sentence is next: silent when nothing is heard because its sound is not there. */
  synchronized void waiting(Part part, boolean silent, long now) {
    if (part.gone || part.own || part.complete) return;
    if (part.drySince >= 0) part.dry += now - part.drySince;
    part.drySince = silent ? now : -1;
    if (part.dry >= DRY_MS) failed(part, "the sound stopped coming", now);
  }

  /** This phone cannot play the server's sound: all that waits, from its start, is said by the phone's own voice. */
  synchronized void ownVoice(String reason, long now) {
    why = reason;
    ownUntil = now + OWN_MS;
    for (Part part : parts) part.own = true;
  }

  /** One request for more of a sentence's sound. It waits for the answer; the lock is not held meanwhile. */
  void fetch(Part part, String session, Post post, Clock clock) {
    Map<String, Object> body = new LinkedHashMap<String, Object>();
    int at;
    synchronized (this) {
      if (part.gone || part.own || part.complete) return;
      at = part.size;
      if (part.askedAt < 0) part.askedAt = clock.now();
    }
    body.put("session", session);
    body.put("text", part.text);
    body.put("id", part.id);
    body.put("at", at);
    String answer = null;
    String problem = null;
    try {
      answer = post.post(MiniJson.write(body));
      if (answer == null) problem = "not signed in";
    } catch (Exception e) {
      // Only the status code of a message: nothing else of it is known to be free of the words.
      String message = e.getMessage();
      problem = message != null && message.startsWith("HTTP ") ? message : e.getClass().getSimpleName();
    }
    byte[] more = null;
    boolean end = false;
    if (problem == null) {
      try {
        Map<?, ?> reply = (Map<?, ?>) MiniJson.parse(answer);
        if (!Boolean.TRUE.equals(reply.get("ok"))) {
          problem = "the server has no voice for it";
        } else {
          more = Base64.getDecoder().decode((String) reply.get("audio"));
          end = (Boolean) reply.get("end");
          if (((Number) reply.get("rate")).intValue() != RATE || more.length % 2 != 0) problem = "a bad answer";
        }
      } catch (RuntimeException e) {
        problem = "a bad answer";
      }
    }
    synchronized (this) {
      // Stopped, given to the phone's voice, or added by another request while this one was out.
      if (part.gone || part.own || part.complete || part.size != at) return;
      if (problem == null && end && at + more.length == 0) problem = "no sound in the answer";
      if (problem != null) {
        failed(part, problem, clock.now());
        return;
      }
      if (part.audio.length < at + more.length) part.audio = Arrays.copyOf(part.audio, Math.max(at + more.length, 2 * part.audio.length));
      System.arraycopy(more, 0, part.audio, at, more.length);
      part.size = at + more.length;
      part.complete = end;
    }
  }

  /**
   * The server's voice failed at this sentence. Without sound it and all after it are the phone's. With some, that is
   * still played and the phone then says the whole sentence again: a half heard twice is better than an amount lost.
   */
  private void failed(Part part, String reason, long now) {
    why = reason;
    ownUntil = now + OWN_MS;
    int from = parts.indexOf(part);
    if (part.size > 0) {
      part.complete = true;
      parts.add(++from, new Part(part.text, true));
    }
    for (int i = from; i < parts.size(); i++) parts.get(i).own = true;
  }
}
