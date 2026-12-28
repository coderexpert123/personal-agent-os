package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;

/**
 * The secret that proves a bridge call comes from the app's own main frame.
 * Android injects the bridge into every frame, so an answer card could call
 * it; a card cannot read the main frame's variables. A new key per origin (so a
 * reload or a changed address never cuts off a save under way), handed over by
 * evaluateJavascript (main frame only). No Android types: JVM-tested.
 */
final class BridgeKey {

  private static final SecureRandom RANDOM = new SecureRandom();

  private BridgeKey() {}

  static String mint() {
    byte[] bytes = new byte[16];
    RANDOM.nextBytes(bytes);
    StringBuilder hex = new StringBuilder();
    for (byte b : bytes) hex.append(String.format("%02x", b & 0xff));
    return hex.toString();
  }

  static boolean matches(String key, String given) {
    return key != null && !key.isEmpty() && given != null
        && MessageDigest.isEqual(key.getBytes(StandardCharsets.UTF_8), given.getBytes(StandardCharsets.UTF_8));
  }

  /** For a page older than the key: its calls to the guarded methods get the key too. Without this its
   *  sign-in and profile switch would do nothing, and there would be no way to another profile. */
  static final String OLD_PAGE =
      "(function(){try{var call=window.nativeBridgeCall;"
      + "if(window.self!==window.top||typeof call!=='function'||String(call).indexOf('bridgeGuarded')>=0||window.__viOldPage)return;"
      + "window.__viOldPage=true;"
      + "var own=['setDictationBubbleEnabled','setLiveModeFullAccess','signIn','openProfileSwitcher','switchToNextProfile'];"
      + "window.nativeBridgeCall=function(name,args){if(own.indexOf(name)<0)return call(name,args);"
      + "try{var b=window.VoiceInboxNative;return b[name].apply(b,(args||[]).concat([window.__viBridgeKey||'']))}"
      + "catch(e){return undefined}}}catch(e){}})()";

  /** The script that gives the page its key, only while it is a top page of origin; "" for an odd origin. */
  static String handOver(String key, String origin) {
    if (origin == null || !origin.matches("https?://[A-Za-z0-9._\\-\\[\\]:]+/?")) return "";
    String bare = origin.endsWith("/") ? origin.substring(0, origin.length() - 1) : origin;
    return "(function(){try{if(window.self===window.top&&location.origin==='" + bare
        + "')window.__viBridgeKey='" + key + "'}catch(e){}})()";
  }
}
