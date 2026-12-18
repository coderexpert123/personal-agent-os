package com.personalagentos.voiceinbox;

/**
 * Whether back may pop the WebView history. The one WebView serves every
 * profile, so back must stop when the previous entry belongs to another
 * profile (or there is none). A blocked subpage returns to the list in place.
 */
public final class ProfileHistoryPolicy {
  private ProfileHistoryPolicy() {}

  /** "Is this host the current profile's direct or relay host". */
  public interface HostCheck {
    boolean isCurrentProfileHost(String host);
  }

  public static boolean backStaysInProfile(boolean canGoBack, int currentIndex,
      String prevHost, HostCheck check) {
    if (!canGoBack || currentIndex <= 0 || prevHost == null || check == null) return false;
    return check.isCurrentProfileHost(prevHost);
  }

  /**
   * Back may pop only above the current profile's history floor (the index of
   * the profile's first committed entry), never while a switch load is still
   * pending, and only onto a current-profile host. The floor does not depend
   * on hosts, so two profiles sharing one host stay apart.
   */
  public static boolean backAllowed(boolean canGoBack, int currentIndex, int floor,
      boolean floorPending, String prevHost, HostCheck check) {
    return canGoBack && !floorPending && currentIndex - 1 >= floor
        && backStaysInProfile(canGoBack, currentIndex, prevHost, check);
  }

  // The bounded WebView history can stop advancing at the floor. Never relax
  // that guard: only pop a proven same-document entry, else replace in place.
  // Log page actions here because replaceState itself can invalidate the
  // native callback. Only native code can confirm that an exit actually wins.
  static final String BACK_JS =
      "(function(allowed,crumb){"
      + "function done(action){try{clientLog(crumb+action,'info')}catch(e){}return action}"
      + "try{"
      + "if(typeof state==='undefined'||typeof renderView!=='function')return 'exit';"
      + "var v=state.view;"
      + "if(v==='list'||v==='login')return 'exit';"
      + "if(!v)return done('ignored');"
      + "if(allowed&&typeof navigation!=='undefined'&&navigation.currentEntry){"
      + "var prev=navigation.entries()[navigation.currentEntry.index-1];"
      + "if(prev&&prev.sameDocument){history.back();return done('pop')}"
      + "}"
      + "history.replaceState({v:'list',id:null},'');renderView('list');return done('home');"
      + "}catch(e){return done('error')}"
      + "})";

  /** Host only, never a URL or token. Append the action after deciding it. */
  public static String backBreadcrumbPrefix(int idx, int floor, boolean pending,
      String prevHost, String profile) {
    return "native back: idx=" + idx + " floor=" + floor + " pending=" + pending
        + " prevHost=" + (prevHost == null ? "none" : prevHost)
        + " profile=" + profile + " -> ";
  }

  /** Breadcrumb for the floor moving to the new profile's first entry. */
  public static String floorBreadcrumb(String profile, int idx) {
    return "native profile floor: profile=" + profile + " idx=" + idx;
  }

  /**
   * Whether a committed entry is the page the armed floor load is for: same
   * scheme, host and port (scheme/host case-insensitive; an explicit default
   * port equals none). Path, query and fragment are ignored. Null/empty or an
   * origin-less value on either side never matches.
   */
  public static boolean floorEntryMatches(String armedOrigin, String entryOrigin) {
    String a = originKey(armedOrigin);
    String b = originKey(entryOrigin);
    return a != null && a.equals(b);
  }

  /** Whether a page URL is on a profile's direct or relay origin. */
  public static boolean pageBelongsTo(String pageUrl, String directOrigin, String relayOrigin) {
    return floorEntryMatches(directOrigin, pageUrl) || floorEntryMatches(relayOrigin, pageUrl);
  }

  /** scheme://host[:port] lowercased, default port dropped; null when none. */
  private static String originKey(String url) {
    if (url == null) return null;
    int s = url.indexOf("://");
    if (s <= 0) return null;
    String scheme = url.substring(0, s).toLowerCase(java.util.Locale.ROOT);
    String host = hostOf(url);
    if (host == null) return null;
    String rest = url.substring(s + 3);
    int end = rest.length();
    for (int i = 0; i < rest.length(); i++) {
      char c = rest.charAt(i);
      if (c == '/' || c == '?' || c == '#') { end = i; break; }
    }
    String auth = rest.substring(0, end);
    int at = auth.lastIndexOf('@');
    if (at >= 0) auth = auth.substring(at + 1);
    String port = "";
    int close = auth.lastIndexOf(']');
    int colon = auth.indexOf(':', close < 0 ? 0 : close);
    if (colon >= 0) port = auth.substring(colon + 1);
    if (("https".equals(scheme) && "443".equals(port))
        || ("http".equals(scheme) && "80".equals(port))) port = "";
    return scheme + "://" + host + (port.isEmpty() ? "" : ":" + port);
  }

  /**
   * Lowercased host of a URL, or null when there is none (null, no "://",
   * empty host). Lenient on purpose: never throws, so characters strict
   * URI parsing rejects ('|', '{', '_' hosts) still yield a host.
   */
  public static String hostOf(String url) {
    if (url == null) return null;
    int s = url.indexOf("://");
    if (s < 0) return null;
    String rest = url.substring(s + 3);
    int end = rest.length();
    for (int i = 0; i < rest.length(); i++) {
      char c = rest.charAt(i);
      if (c == '/' || c == '?' || c == '#') { end = i; break; }
    }
    String auth = rest.substring(0, end);
    int at = auth.lastIndexOf('@');
    if (at >= 0) auth = auth.substring(at + 1);
    if (auth.startsWith("[")) {
      int close = auth.indexOf(']');
      auth = close < 0 ? auth : auth.substring(0, close + 1);
    } else {
      int colon = auth.indexOf(':');
      if (colon >= 0) auth = auth.substring(0, colon);
    }
    for (int i = 0; i < auth.length(); i++) {
      if (Character.isWhitespace(auth.charAt(i))) return null;  // a host never has spaces
    }
    auth = auth.toLowerCase(java.util.Locale.ROOT);
    return auth.isEmpty() ? null : auth;
  }
}
