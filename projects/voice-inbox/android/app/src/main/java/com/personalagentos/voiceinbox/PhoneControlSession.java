package com.personalagentos.voiceinbox;

/**
 * Pure state of one "the assistant is using your phone" session: which session
 * is on, when its lease runs out, and whether the person pressed Stop. No
 * Android types, so the plain-JDK harness tests it (PhoneControlSessionTest).
 *
 * The lease is the safety net: a worker that dies mid-session stops renewing,
 * and the banner goes away by itself. Stop is final for that session id - only
 * a new session, which needs a new yes, can start again.
 */
final class PhoneControlSession {

  static final String ACTIVE = "active";
  static final String STOPPED = "stopped";
  static final String NONE = "none";

  static final long LEASE_MS = 120_000;

  private String sid = "";
  private String stoppedSid = "";
  private long leaseUntil = 0;

  /** Starts (or restarts after a lapsed lease) a session. A stopped id stays stopped. */
  String start(String id, long now) {
    if (id == null || id.isEmpty()) return NONE;
    if (id.equals(stoppedSid)) return STOPPED;
    sid = id;
    leaseUntil = now + LEASE_MS;
    return ACTIVE;
  }

  /** Renews the lease of the running session; never starts one. */
  String beat(String id, long now) {
    String s = status(id, now);
    if (ACTIVE.equals(s)) leaseUntil = now + LEASE_MS;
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

  private void clear() {
    sid = "";
    leaseUntil = 0;
  }
}
