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

  /**
   * Starts (or restarts after a lapsed lease) a session. A stopped id stays stopped, and
   * another assistant that has the phone or is next in line keeps it ("busy").
   */
  String start(String id, long now) {
    if (id == null || id.isEmpty()) return NONE;
    if (stopped.contains(id)) return STOPPED;
    if (!heldBy(id, now)) {
      String next = next(now);
      if (taken(now) || !next.isEmpty() && !next.equals(id)) return BUSY;
    }
    return take(id, now);
  }

  /** Joins the line, or keeps the place in it: "active" once the phone is this id's, else "waiting-N". */
  String queue(String id, long now) {
    if (id == null || id.isEmpty()) return NONE;
    if (stopped.contains(id)) return STOPPED;
    if (heldBy(id, now)) return take(id, now);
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
    return bannerDue(now) && (!byLive || liveBusy);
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
    if (id == null || id.isEmpty()) return NONE;
    if (stopped.contains(id)) return STOPPED;
    return (id.equals(sid) || id.equals(guest)) && now < leaseUntil ? ACTIVE : NONE;
  }

  /**
   * Live mode takes id. host is the assistant's session that handed the phone over, empty when
   * the person switched live mode on. Under a host the banner and its Stop stay, and it works
   * only as long as that session does. Without one it gets a session of its own, without a
   * banner, and never takes the phone from the assistant ("busy"), but goes before a waiting one.
   */
  String liveStart(String host, String id, long now) {
    if (id == null || id.isEmpty()) return NONE;
    if (!host.isEmpty()) {
      String s = status(host, now);
      if (ACTIVE.equals(s)) guest = id;
      return s;
    }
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
    return bannerShown(now) ? sid : "";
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
    if (id != null && id.equals(sid)) clear();
  }

  /** The person pressed Stop: for whoever has the phone and for everyone in line. */
  void stopByPerson() {
    if (!sid.isEmpty()) stopped.add(sid);
    stopped.addAll(line.keySet());
    line.clear();
    for (Iterator<String> it = stopped.iterator(); stopped.size() > MOST_STOPPED && it.hasNext(); ) {
      it.next();
      it.remove();
    }
    clear();
  }

  boolean bannerDue(long now) {
    return !sid.isEmpty() && now < leaseUntil;
  }

  long leaseUntil() {
    return leaseUntil;
  }

  /** The banner is up and no command has come for WAITING_MS. */
  boolean waiting(long now) {
    return bannerDue(now) && now - commandAt >= WAITING_MS;
  }

  /** When the banner turns to waiting unless a command comes first. */
  long waitingFrom() {
    return commandAt + WAITING_MS;
  }

  private void clear() {
    sid = "";
    guest = "";
    byLive = false;
    leaseUntil = 0;
  }
}
