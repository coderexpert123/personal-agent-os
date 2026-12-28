package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Who may do what: the page key NativeBridge asks for, the sub-frame rule, and
 * what an assistant may ask of the phone over the app's link. The pure rules
 * are run; the Android wiring is pinned in the sources under voiceinbox.pkg.
 */
public final class BridgeAndPhoneGuardTest {

  private static int failures = 0;
  private static int checks = 0;

  /** Bridge methods that change nothing, so any frame may call them. nativeSession only opens a
   *  ticket whose answer goes to the main frame, and the page asks before it has its key. */
  private static final List<String> OPEN = Arrays.asList("bridgeGuarded", "micPermissionGranted",
      "dictationBubbleSupported", "dictationBubbleEnabled", "liveModeFullAccess", "appVersion",
      "nativeSession", "profileCount", "currentProfileLabel", "wakeMode");

  public static void main(String[] args) throws Exception {
    pureRules();
    String pkg = System.getProperty("voiceinbox.pkg", ".");
    String bridge = source(pkg, "NativeBridge");
    Matcher m = Pattern.compile("@JavascriptInterface\\s+public \\w+ (\\w+)\\(([^)]*)\\) \\{([\\s\\S]*?)\n  \\}").matcher(bridge);
    String app = new String(Files.readAllBytes(Paths.get(pkg, "public", "app.js")), StandardCharsets.UTF_8);
    Matcher listed = Pattern.compile("typeof bridge\\.bridgeGuarded === 'function' && \\[([^\\]]*)\\]").matcher(app);
    String page = listed.find() ? listed.group(1) : "";
    int guarded = 0, seen = 0;
    while (m.find()) {
      seen++;
      if (OPEN.contains(m.group(1))) continue;
      guarded++;
      // The key check comes before anything the method does.
      String head = m.group(3).split("try \\{", 2)[0];
      check(m.group(1) + " takes the page key", m.group(2).endsWith("String key"));
      check(m.group(1) + " gets the key from app.js", page.contains("'" + m.group(1) + "'"));
      check(m.group(1) + " checks it before anything else", head.contains("!own(key)"));
    }
    check("the nine state-changing methods were seen", guarded == 9);
    check("no bridge method escaped the pattern above", seen == Pattern.compile("\n\\s*@JavascriptInterface").split(bridge, -1).length - 1);
    check("the bridge says it is guarded", bridge.contains("public boolean bridgeGuarded()"));
    check("full access comes on only through the dialog",
        !bridge.contains("setFullAccess(activity, on)") && !bridge.contains("setFullAccess(activity, true)"));

    String activity = source(pkg, "MainActivity");
    check("a sub-frame never starts an activity", activity.contains(
        "if (!request.isForMainFrame()) return !isCurrentProfileHost(u.getHost());"));
    check("the key goes only to the current profile's origin", activity.contains(
        "if (p != null && ProfileStore.originMatches(p, loadedOrigin)) {"));
    check("a reload or a changed address keeps the key", activity.contains("if (!origin.equals(bridgeKeyOrigin)) {")
        && activity.split("BridgeKey\\.mint\\(\\)", -1).length == 3);
    check("an older page gets the key too", activity.contains("view.evaluateJavascript(BridgeKey.OLD_PAGE, null);")
        && BridgeKey.OLD_PAGE.contains("'signIn','openProfileSwitcher','switchToNextProfile'"));
    check("a sign-in that changes a profile's key keeps its permission",
        activity.contains("PhoneRemote.carryAllowed(this, before, result);"));

    String remote = source(pkg, "PhoneRemote");
    check("a refused profile is answered before any step",
        remote.indexOf("return \"not-allowed\"") > 0 && remote.indexOf("return \"not-allowed\"") < remote.indexOf("return \"pong\""));
    check("the adb port goes only to allowed profiles",
        remote.contains("if (allowed(context, profileKey)) reportAdbPort("));
    check("private apps are kept out of screen steps",
        remote.contains("if (screenMove && privateInFront(context)) return \"private-app\";"));
    check("a family build starts with phone control and dictation off", activity.contains(
        "if (!AppParts.phoneControl(this)) startSwitchedOff();")
        && activity.indexOf("startSwitchedOff();") < activity.indexOf("adoptProfiles();")
        && activity.contains("if (!p.contains(\"dictation_bubble_enabled\")) {")
        && remote.contains("if (!own.contains(ALLOWED)) own.edit().putStringSet(ALLOWED, new HashSet<String>()).apply();"));
    check("the service is switched off only from the phone control dialog",
        activity.split("disableSelf\\(\\)", -1).length == 2
        && activity.indexOf("disableSelf()") > activity.indexOf("private void phoneControlChosen("));
    check("the sign-in card asks for a current profile",
        activity.split("SetupPrompt\\.wantsSignInCard\\(currentProfile\\(\\) == null", -1).length == 3);
    check("no browser re-arms the card", activity.contains("if (!opened) scheduleSignInCard();"));
    String runner = source(pkg, "PhoneJobRunner");
    check("a summary asks only whom summaryTo names", remote.contains(
        "for (String key : PhoneLinkPolicy.summaryTo(from == null ? null : from.profileKey, known.keySet(),")
        && remote.split("/api/v1/phone/summary", -1).length == 2 && remote.contains("SERVERS.put(profileKey, from);"));
    check("a job started over adb has a summary too", runner.contains("jobId instanceof String ? new Summary("));
    check("a job over the link keeps out of private apps while full access is off", runner.contains(
        "|| from != null && !LiveModeService.fullAccess(context);"));

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void pureRules() {
    boolean[] none = {false, false}, one = {true, false}, both = {true, true};
    check("a new tick with the service off asks for it", PhoneLinkPolicy.asksForService(none, one, false));
    check("a second new tick with the service off asks too", PhoneLinkPolicy.asksForService(one, both, false));
    check("nothing newly ticked asks nothing", !PhoneLinkPolicy.asksForService(one, one, false)
        && !PhoneLinkPolicy.asksForService(both, one, false));
    check("the service already on asks nothing", !PhoneLinkPolicy.asksForService(none, one, true));
    check("removing the last tick switches the service off", PhoneLinkPolicy.switchesServiceOff(both, none, false));
    check("but not while dictation is on", !PhoneLinkPolicy.switchesServiceOff(one, none, true));
    check("nor while a tick is left", !PhoneLinkPolicy.switchesServiceOff(both, one, false));
    check("nor when there was none to remove", !PhoneLinkPolicy.switchesServiceOff(none, none, false));
    String key = BridgeKey.mint();
    check("a key is long and new each time", key.length() == 32 && !key.equals(BridgeKey.mint()));
    check("the right key passes", BridgeKey.matches(key, key));
    check("no, wrong or empty key fails", !BridgeKey.matches(key, null) && !BridgeKey.matches(key, "")
        && !BridgeKey.matches(key, "vin-1-abc") && !BridgeKey.matches("", ""));
    String script = BridgeKey.handOver(key, "https://inbox.example.com:8443");
    check("the hand-over checks the top page and its origin", script.contains("window.self===window.top")
        && script.contains("location.origin==='https://inbox.example.com:8443'"));
    check("an odd origin gets nothing", BridgeKey.handOver(key, "https://a'+x+'").isEmpty());

    Set<String> first = PhoneLinkPolicy.seed(null, "home");
    check("the profile in use is allowed at first", first.equals(new HashSet<String>(Arrays.asList("home"))));
    check("no profile yet writes nothing", PhoneLinkPolicy.seed(null, "") == null);
    check("an emptied list stays empty", PhoneLinkPolicy.seed(new HashSet<String>(), "work").isEmpty());
    check("a later profile is not added", !PhoneLinkPolicy.seed(first, "work").contains("work"));
    List<String> signedIn = Arrays.asList("work", "home", "family");
    Set<String> two = new HashSet<String>(Arrays.asList("home", "work"));
    check("a job over the link: its own assistant alone", PhoneLinkPolicy.summaryTo("home", signedIn, two).equals(Arrays.asList("home")));
    check("an adb job: the allowed ones, one after another, and no other",
        PhoneLinkPolicy.summaryTo(null, signedIn, two).equals(Arrays.asList("work", "home")));
    check("an adb job with nobody allowed: nobody", PhoneLinkPolicy.summaryTo(null, signedIn, new HashSet<String>()).isEmpty());

    Profile legacy = new Profile("", "", "https://inbox.example.com", "", "", "", "tok", "ten", "");
    Profile named = new Profile("home", "Home", "https://inbox.example.com", "", "", "", "tok", "ten", "");
    check("the permission follows a profile that gets its directory key", PhoneLinkPolicy.carry(
        PhoneLinkPolicy.seed(null, legacy.key()), Collections.singletonList(legacy), Collections.singletonList(named))
        .equals(new HashSet<String>(Arrays.asList("home"))));
    for (String kind : new String[]{"ping", "start", "queue", "beat", "read", "do", "tap", "live-start", "live-end"}) {
      check("refused: " + kind, PhoneLinkPolicy.refuses(kind, false));
      check("allowed: " + kind, !PhoneLinkPolicy.refuses(kind, true));
    }
    check("ending its own session passes", !PhoneLinkPolicy.refuses("end", false));
    for (String kind : new String[]{"read", "picture", "tap", "type", "swipe"}) {
      check("screen step: " + kind, PhoneLinkPolicy.screenMove(kind, ""));
    }
    check("going home is allowed, other keys are not",
        !PhoneLinkPolicy.screenMove("key", "home") && PhoneLinkPolicy.screenMove("key", "enter"));
  }

  private static String source(String pkg, String name) throws Exception {
    return new String(Files.readAllBytes(Paths.get(pkg, "android", "app", "src", "main", "java",
        "com", "personalagentos", "voiceinbox", name + ".java")), StandardCharsets.UTF_8);
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
