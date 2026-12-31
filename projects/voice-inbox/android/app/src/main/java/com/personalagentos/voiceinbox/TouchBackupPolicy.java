package com.personalagentos.voiceinbox;

import java.net.ConnectException;
import java.net.NoRouteToHostException;
import java.net.SocketTimeoutException;
import java.net.UnknownHostException;
import java.util.Locale;

/**
 * Pure rules for the backup touch: which screens it may touch, which gestures it
 * makes, and how the enabled-accessibility-services setting is extended without
 * ever dropping another service. No Android types, so the JVM suite runs it.
 */
public final class TouchBackupPolicy {

  private static final String SELF = "com.personalagentos.voiceinbox";
  private static final String SYSTEM_UI = "com.android.systemui";

  private static final String[] PAY_WORDS = {
      "bank", "upi", "wallet", "paytm", "phonepe", "payzapp", "hdfc", // pii-scan:ignore-line (public app-name fragments)
      "dreamplug", "mobikwik", "freecharge", "icici", "kotak", "yono", // pii-scan:ignore-line (public app-name fragments)
  };

  private TouchBackupPolicy() {}

  /**
   * What a finger request that failed means: "no-link" only when it certainly never left (no connection, no address).
   * Anything else may have reached the computer, so it is "unsure" and the press is not made again.
   */
  public static String fingerFailed(Exception e) {
    if (e instanceof ConnectException || e instanceof UnknownHostException || e instanceof NoRouteToHostException) return "no-link";
    String said = e.getMessage() == null ? "" : e.getMessage().toLowerCase(Locale.ROOT);
    // Connecting and reading time out with the same class; only the words tell them apart.
    if (e instanceof SocketTimeoutException && (said.contains("failed to connect") || said.contains("connect timed out"))) return "no-link";
    if (e instanceof IllegalStateException && said.contains("has no origin")) return "no-link";
    // The computer refused the request itself, so it sent the phone nothing.
    if (said.matches("http 4\\d\\d")) return "no-link";
    return "unsure";
  }

  /** Whether the front screen is one the backup touch may act on. */
  public static boolean allowed(String frontPackage) {
    if (frontPackage == null || frontPackage.isEmpty()) return false;
    if (BubbleDenylist.isDenied(frontPackage)
        && !SYSTEM_UI.equals(frontPackage)
        && !SELF.equals(frontPackage)) return false;
    String lower = frontPackage.toLowerCase(Locale.ROOT);
    for (String word : PAY_WORDS) {
      if (lower.contains(word)) return false;
    }
    return true;
  }

  /** Only the five gestures the backup touch knows how to make. */
  public static boolean supports(String kind) {
    return "tap".equals(kind) || "hold".equals(kind)
        || "swipe".equals(kind) || "drag".equals(kind) || "double".equals(kind);
  }

  /**
   * The enabled-services list with {@code mine} added, or the same list when it
   * already holds it, or null when writing would be unsafe (the list is empty
   * or does not name the dictation service, so a write could drop a service).
   */
  public static String enabledList(String current, String mine, String dictation) {
    if (current == null || current.isEmpty()) return null;
    if (mine == null || mine.isEmpty()) return null;
    if (!hasComponent(current, dictation)) return null;
    if (hasComponent(current, mine)) return current;
    return current + ":" + mine;
  }

  /** Whether the colon-separated list holds the component in either spelling. */
  private static boolean hasComponent(String list, String component) {
    if (list == null || component == null || component.isEmpty()) return false;
    String full = fullSpelling(component);
    String shortForm = shortSpelling(component);
    for (String token : list.split(":")) {
      String t = token.trim();
      if (t.isEmpty()) continue;
      if (t.equals(component) || t.equals(full) || t.equals(shortForm)) return true;
    }
    return false;
  }

  private static String fullSpelling(String component) {
    int slash = component.indexOf('/');
    if (slash < 0) return component;
    String pkg = component.substring(0, slash);
    String cls = component.substring(slash + 1);
    if (cls.startsWith(".")) return pkg + "/" + pkg + cls;
    return component;
  }

  private static String shortSpelling(String component) {
    int slash = component.indexOf('/');
    if (slash < 0) return component;
    String pkg = component.substring(0, slash);
    String cls = component.substring(slash + 1);
    if (cls.startsWith(".")) return component;
    if (cls.startsWith(pkg + ".")) {
      return pkg + "/." + cls.substring(pkg.length() + 1);
    }
    return pkg + "/." + cls;
  }
}
