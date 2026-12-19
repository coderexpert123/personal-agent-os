package com.personalagentos.voiceinbox;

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
 */
final class PhoneControlSession {

  static final String ACTIVE = "active";
  static final String STOPPED = "stopped";
  static final String NONE = "none";

  static final long LEASE_MS = 120_000;
  /** This long without a command, and the banner says it is waiting. */
  static final long WAITING_MS = 20_000;
  static final String WAITING_TEXT = "Waiting for the assistant. This ends by itself after 2 minutes without a command.";

  private String sid = "";
  private String stoppedSid = "";
  private long leaseUntil = 0;
  private long commandAt = 0;

  /** Starts (or restarts after a lapsed lease) a session. A stopped id stays stopped. */
  String start(String id, long now) {
    if (id == null || id.isEmpty()) return NONE;
    if (id.equals(stoppedSid)) return STOPPED;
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
    if (id.equals(stoppedSid)) return STOPPED;
    return id.equals(sid) && now < leaseUntil ? ACTIVE : NONE;
  }

  /** The worker finished. Ends only its own session. */
  void end(String id) {
    if (id != null && id.equals(sid)) clear();
  }

  /** The person pressed Stop. */
  void stopByPerson() {
    if (!sid.isEmpty()) stoppedSid = sid;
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
    leaseUntil = 0;
  }
}
