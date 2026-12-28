package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.Collection;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * What an assistant may ask of this phone over the app's own link (PhoneRemote).
 * No Android types: JVM-tested.
 */
final class PhoneLinkPolicy {

  private PhoneLinkPolicy() {}

  /**
   * The profiles allowed to control the phone. stored is null until first
   * written; it is then seeded with the profile in use, once. null = no profile
   * in use yet, so nothing is allowed and nothing is written.
   */
  static Set<String> seed(Set<String> stored, String currentKey) {
    if (stored != null) return new HashSet<String>(stored);
    if (currentKey == null || currentKey.isEmpty()) return null;
    Set<String> first = new HashSet<String>();
    first.add(currentKey);
    return first;
  }

  /** The allowed profiles after a sign-in gave a profile its directory key (as the profile in use is carried). */
  static Set<String> carry(Set<String> allowed, List<Profile> before, List<Profile> after) {
    Set<String> carried = new HashSet<String>();
    for (String key : allowed) carried.add(ProfileStore.carryKey(key, before, after));
    return carried;
  }

  /**
   * Whom to ask for a job's running summary, in this order: the assistant that sent
   * the job, alone; when nobody knows who started it (adb), each allowed one.
   */
  static List<String> summaryTo(String sentBy, Collection<String> signedIn, Set<String> allowed) {
    List<String> to = new ArrayList<String>();
    if (sentBy != null) {
      to.add(sentBy);
      return to;
    }
    for (String key : signedIn) if (allowed.contains(key)) to.add(key);
    return to;
  }

  /** After the phone control dialog: something was newly ticked and the service is still off. */
  static boolean asksForService(boolean[] before, boolean[] after, boolean serviceOn) {
    if (serviceOn) return false;
    for (int i = 0; i < after.length; i++) if (after[i] && !before[i]) return true;
    return false;
  }

  /** After the phone control dialog: the last tick was removed and dictation does not need the service. */
  static boolean switchesServiceOff(boolean[] before, boolean[] after, boolean dictationOn) {
    if (dictationOn) return false;
    boolean had = false;
    for (boolean on : before) had |= on;
    for (boolean on : after) if (on) return false;
    return had;
  }

  /** A profile that is not allowed gets nothing, and may only end its own session. */
  static boolean refuses(String kind, boolean allowed) {
    return !allowed && !"end".equals(kind);
  }

  /** A step that reads or touches the screen. Going home only leaves the app in front. */
  static boolean screenMove(String kind, String keyName) {
    if ("key".equals(kind)) return !"home".equals(keyName);
    return "read".equals(kind) || "picture".equals(kind) || "tap".equals(kind)
        || "type".equals(kind) || "swipe".equals(kind);
  }
}
