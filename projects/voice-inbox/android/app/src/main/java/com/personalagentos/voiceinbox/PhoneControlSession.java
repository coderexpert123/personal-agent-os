package com.personalagentos.voiceinbox;

import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;

/**
 * Pure state of one "the assistant is using your phone" session: which session
 * is on, when its lease runs out, and whether the person pressed Stop. No
 * Android types, so the plain-JDK harness tests it (PhoneControlSessionTest).
 *
 * The lease is the safety net: a worker that dies mid-session stops renewing,
 * and the banner goes away by itself. Stop is final for that session id - only
 * a new session, which needs a new yes, can start again.
 *
 * Waiting (18 Dec 2026): when no command has come for a while the banner says
 * so, so a quiet phone no longer looks stuck. The first command brings the
 * purpose back; the lease still ends the session after two minutes of silence.
 *
 * One line for everyone (25 Dec 2026): the phone alone decides who has it, whatever
 * computer or profile asks. "start" never takes it from another assistant ("busy");
 * "queue" waits for it, first come first served.
 */
final class PhoneControlSession {

  static final String ACTIVE = "active";
  static final String STOPPED = "stopped";
  static final String NONE = "none";
  /** Someone else has the phone or is next in line. */
  static final String BUSY = "busy";
  /** Followed by the place in line, 1 = next. */
  static final String WAITING = "waiting-";
  /** The person paused: nothing is touched. */
  static final String PAUSED = "paused";
  /** Gone on, but this request has not looked at the screen since. */
  static final String LOOK_FIRST = "look-first";
  /** The pause ended without a go on; final like "stopped". */
  static final String PAUSE_OVER = "pause-over";
  static final long PAUSE_MS = 30 * 60_000L;
  static final String PAUSED_WHY =
      "the person paused this and used the phone themselves; look at the screen afresh and go on with the request";
  /** Stands for the holder that ended during a pause. */
  private static final String NOBODY = "(nobody)";

  static final long LEASE_MS = 120_000;
  /** This long without a command, and the banner says it is waiting. */
  static final long WAITING_MS = 20_000;
  static final String WAITING_TEXT = "Waiting for the assistant. This ends by itself after 2 minutes without a command.";

  /** A free phone goes to the first in line that asked this recently. */
  static final long ASKING_MS = 15_000;
  /** This long without asking, and the place in line is gone. */
  static final long GONE_MS = 120_000;
  private static final int MOST_STOPPED = 64;

  private String sid = "";
  /** Ids the person stopped, the oldest first. */
  private final Set<String> stopped = new LinkedHashSet<String>();
  /** Who waits, in order, and when each last asked. */
  private final Map<String, Long> line = new LinkedHashMap<String, Long>();
  private long leaseUntil = 0;
  private long commandAt = 0;
  /** The session is live mode's own: it has no banner. */
  private boolean byLive = false;
  /** The person's live mode is at work or asks them something: no assistant takes it over now. */
  private boolean liveBusy = false;
  /** Live mode's current id while it works under the assistant's session (the hand-off), else empty. */
  private String guest = "";
  private boolean paused = false;
  private long pausedAt = 0;
  /** All pauses of the present sid before this one. */
  private long pausedMs = 0;
  /** Ids whose pause ran out, final. */
  private final Set<String> over = new LinkedHashSet<String>();
  /** Ids that have to look at the screen before they go on. */
  private final Set<String> look = new LinkedHashSet<String>();

  /**
   * Starts (or restarts after a lapsed lease) a session. A stopped id stays stopped, and
   * another assistant that has the phone or is next in line keeps it ("busy").
   */
  String start(String id, long now) {
    expire(now);
    if (id == null || id.isEmpty()) return NONE;
    if (stopped.contains(id)) return STOPPED;
    if (over.contains(id)) return PAUSE_OVER;
    if (paused) return id.equals(sid) && !byLive ? PAUSED : BUSY;
    if (!heldBy(id, now)) {
      String next = next(now);
      if (taken(now) || !next.isEmpty() && !next.equals(id)) return BUSY;
    }
    return take(id, now);
  }

  /** Joins the line, or keeps the place in it: "active" once the phone is this id's, else "waiting-N". */
  String queue(String id, long now) {
    expire(now);
    if (id == null || id.isEmpty()) return NONE;
    if (stopped.contains(id)) return STOPPED;
    if (over.contains(id)) return PAUSE_OVER;
    if (paused && !byLive && id.equals(sid)) return PAUSED;
    if (!paused && heldBy(id, now)) return take(id, now);
    next(now); // whoever is long gone leaves first, this id too: then it joins at the end
    line.put(id, now);
    if (!taken(now) && id.equals(next(now))) return take(id, now);
    int place = 1;
    for (String other : line.keySet()) {
      if (other.equals(id)) break;
      place++;
    }
    return WAITING + place;
  }

  /** Asked while the phone is locked: a place already held stays. */
  void keepPlace(String id, long now) {
    if (line.containsKey(id)) line.put(id, now);
  }

  /** Whether the person's live mode is at work now; told before every start and queue. */
  void liveBusy(boolean busy) {
    liveBusy = busy;
  }

  /** Somebody other than id has the phone. */
  boolean heldByOther(String id, long now) {
    return bannerDue(now) && !sid.equals(id);
  }

  private boolean heldBy(String id, long now) {
    return bannerDue(now) && sid.equals(id);
  }

  /** The phone is in use, and not just by an idle live mode. */
  private boolean taken(long now) {
    return bannerDue(now) && (!byLive || liveBusy || paused);
  }

  /** The first in line that still asks, or empty. Drops those long gone. */
  private String next(long now) {
    String first = "";
    for (Iterator<Map.Entry<String, Long>> it = line.entrySet().iterator(); it.hasNext(); ) {
      Map.Entry<String, Long> one = it.next();
      long silent = now - one.getValue();
      if (silent >= GONE_MS) it.remove();
      else if (first.isEmpty() && silent <= ASKING_MS) first = one.getKey();
    }
    return first;
  }

  private String take(String id, long now) {
    line.remove(id);
    if (!id.equals(sid)) pausedMs = 0;
    if (!id.equals(sid) || now >= leaseUntil) guest = ""; // a lapsed or replaced session takes its live mode with it
    byLive = false;
    sid = id;
    leaseUntil = now + LEASE_MS;
    commandAt = now;
    return ACTIVE;
  }

  /** Renews the lease of the running session; never starts one. */
  String beat(String id, long now) {
    String s = status(id, now);
    if (ACTIVE.equals(s)) {
      leaseUntil = now + LEASE_MS;
      commandAt = now;
    }
    return s;
  }

  String status(String id, long now) {
    expire(now);
    if (id == null || id.isEmpty()) return NONE;
    if (stopped.contains(id)) return STOPPED;
    if (over.contains(id)) return PAUSE_OVER;
    if (!(id.equals(sid) || id.equals(guest)) || now >= leaseUntil) return NONE;
    return paused ? PAUSED : ACTIVE;
  }

  /**
   * Live mode takes id. host is the assistant's session that handed the phone over, empty when
   * the person switched live mode on. Under a host the banner and its Stop stay, and it works
   * only as long as that session does. Without one it gets a session of its own, without a
   * banner, and never takes the phone from the assistant ("busy"), but goes before a waiting one.
   */
  String liveStart(String host, String id, long now) {
    if (id == null || id.isEmpty()) return NONE;
    expire(now);
    if (!host.isEmpty()) {
      if (paused && NOBODY.equals(sid) && !over.contains(host) && !stopped.contains(host)) return BUSY;
      String s = status(host, now);
      if (ACTIVE.equals(s)) guest = id;
      return s;
    }
    if (paused) return byLive ? PAUSED : BUSY;
    if (bannerShown(now)) return BUSY;
    take(id, now);
    byLive = true;
    return ACTIVE;
  }

  /** Live mode's own tick. Listening under the assistant's session never renews the assistant's lease. */
  String liveBeat(String id, long now) {
    return id != null && id.equals(guest) ? status(id, now) : beat(id, now);
  }

  /** Live mode went off: its own session ends, the assistant's stays. */
  void liveEnd(String id) {
    if (id != null && id.equals(guest)) guest = "";
    else end(id);
  }

  /** The assistant's session a hand-off to live mode would run under, or empty. */
  String host(long now) {
    return bannerShown(now) && !NOBODY.equals(sid) ? sid : "";
  }

  /** A banner belongs on the screen: the assistant's session is on. */
  boolean bannerShown(long now) {
    return bannerDue(now) && !byLive;
  }

  boolean byLive() {
    return byLive;
  }

  /** The worker finished, or waits no more. Ends only its own session. */
  void end(String id) {
    line.remove(id);
    if (id == null || !id.equals(sid)) return;
    if (paused && !byLive) {
      sid = NOBODY;
      guest = "";
    } else {
      clear();
    }
  }

  /** The person pressed Stop: for whoever has the phone and for everyone in line. */
  void stopByPerson() {
    keep(stopped, sid);
    for (String id : line.keySet()) keep(stopped, id);
    line.clear();
    clear();
  }

  boolean bannerDue(long now) {
    expire(now);
    return !sid.isEmpty() && now < leaseUntil;
  }

  long leaseUntil() {
    return leaseUntil;
  }

  /** The banner is up and no command has come for WAITING_MS. */
  boolean waiting(long now) {
    return bannerDue(now) && !paused && now - commandAt >= WAITING_MS;
  }

  /** When the banner turns to waiting unless a command comes first. */
  long waitingFrom() {
    return commandAt + WAITING_MS;
  }

  boolean paused(long now) {
    expire(now);
    return paused;
  }

  /** The person pauses whatever runs; false when nothing does or it is paused already. */
  boolean pause(long now) {
    if (!bannerDue(now) || paused) return false;
    paused = true;
    pausedAt = now;
    leaseUntil = now + PAUSE_MS;
    if (!byLive) keep(look, sid);
    return true;
  }

  boolean goOn(long now) {
    expire(now);
    if (!paused) return false;
    pausedMs += now - pausedAt;
    paused = false;
    if (NOBODY.equals(sid)) {
      clear();
    } else {
      leaseUntil = now + LEASE_MS;
      commandAt = now;
    }
    return true;
  }

  /** What a request is told: "look-first" in place of "active" until it has looked again. */
  String said(String answer, String id, boolean looks) {
    return ACTIVE.equals(answer) && !looks && look.contains(id) ? LOOK_FIRST : answer;
  }

  String looked(String id, long now) {
    String s = status(id, now);
    if (!ACTIVE.equals(s)) return s;
    look.remove(id);
    return "looked";
  }

  /** Whole seconds this session has been paused. */
  String pausedFor(String id, long now) {
    String s = status(id, now);
    if (!ACTIVE.equals(s) && !PAUSED.equals(s)) return s;
    return String.valueOf((pausedMs + (paused ? now - pausedAt : 0)) / 1000);
  }

  /** The app ended while id's session was paused: it never comes back. */
  void lostInPause(String id) {
    keep(over, id);
  }

  private void expire(long now) {
    if (!paused || now < leaseUntil) return;
    keep(over, sid);
    keep(over, guest);
    clear();
  }

  private static void keep(Set<String> set, String id) {
    if (id.isEmpty() || NOBODY.equals(id)) return;
    set.add(id);
    for (Iterator<String> it = set.iterator(); set.size() > MOST_STOPPED && it.hasNext(); ) {
      it.next();
      it.remove();
    }
  }

  private void clear() {
    sid = "";
    guest = "";
    byLive = false;
    leaseUntil = 0;
    paused = false;
    pausedMs = 0;
  }
}
