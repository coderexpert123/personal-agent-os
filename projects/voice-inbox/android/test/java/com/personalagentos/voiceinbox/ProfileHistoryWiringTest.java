package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

/** Pins how MainActivity keeps back inside the current profile. */
public final class ProfileHistoryWiringTest {
  private static int failures = 0;
  private static int checks = 0;
  private static final Path PKG = Paths.get("app", "src", "main", "java",
      "com", "personalagentos", "voiceinbox");

  public static void main(String[] args) throws Exception {
    Path f = PKG.resolve("MainActivity.java");
    String src = Files.isRegularFile(f)
        ? new String(Files.readAllBytes(f), StandardCharsets.UTF_8).replace("\r\n", "\n") : "";
    check("MainActivity.java present", !src.isEmpty());

    check("no clear-on-finish fields left",
        !src.contains("historyProfileKey") && !src.contains("clearHistoryOnFinish"));

    String back = slice(src, "public void onBackPressed() {", "\n  }");
    int list = back.indexOf("web.copyBackForwardList()");
    int pol = back.indexOf("ProfileHistoryPolicy.backAllowed(");
    int go = back.indexOf("web.evaluateJavascript(ProfileHistoryPolicy.BACK_JS");
    check("onBackPressed reads copyBackForwardList", list >= 0);
    check("only the page can pop, subject to the native policy",
        list >= 0 && pol > list && go > pol && !back.contains(".goBack()")
            && back.substring(go).contains("+ pop +"));
    check("onBackPressed checks the previous item via isCurrentProfileHost",
        back.contains("getItemAtIndex(idx - 1)") && back.contains("isCurrentProfileHost(host)"));

    // The history floor (2.1.10).
    String apply = slice(src, "private void applyPath(", "web.loadUrl(");
    int arm = apply.indexOf("floorPending = true;");
    check("applyPath arms floorPending before web.loadUrl", arm >= 0 && apply.endsWith("web.loadUrl("));
    check("applyPath arms only on a profile-key change",
        apply.contains("boolean profileChanged = !p.key().equals(floorProfileKey);")
            && apply.contains("if (profileChanged) {")
            && apply.indexOf("if (profileChanged) {") < arm
            && apply.contains("floorProfileKey = p.key();"));
    // 2.1.11: a profile switch clears the shared WebView history BEFORE loading
    // the new profile, and ONLY on a profile-key change — a same-profile
    // direct/relay path change must keep the in-profile history.
    String clearBlock = "if (profileChanged) {\n      web.stopLoading();\n"
        + "      web.clearHistory();\n    }\n    if (sameDocument) {\n";
    check("applyPath stops loading and clears history in the profile-key-change arm before loadUrl",
        apply.contains(clearBlock));
    check("clearHistory happens exactly once, inside applyPath",
        count(src, "web.clearHistory()") == 1 && count(apply, "web.clearHistory()") == 1);
    check("stopLoading happens exactly once, inside applyPath",
        count(src, "web.stopLoading()") == 1 && count(apply, "web.stopLoading()") == 1);
    String dh = slice(src, "public void doUpdateVisitedHistory(", "onPageFinished");
    check("doUpdateVisitedHistory fixes the floor from the committed index",
        dh.contains("if (floorPending && ProfileHistoryPolicy.floorEntryMatches(floorOrigin, originOf(url)))")
            && dh.contains("historyFloor = view.copyBackForwardList().getCurrentIndex();")
            && dh.contains("floorPending = false;"));
    check("doUpdateVisitedHistory no longer gates on isCurrentProfileHost",
        !dh.contains("isCurrentProfileHost("));
    check("applyPath records floorOrigin from originOf(p.originFor(path)) before loadUrl",
        apply.contains("floorOrigin = originOf(p.originFor(path));"));
    check("doUpdateVisitedHistory holds the crumb instead of firing it",
        dh.contains("pendingFloorCrumb = ProfileHistoryPolicy.floorBreadcrumb("));
    String pf = slice(src, "public void onPageFinished(", "syncSessionToken();");
    String pfTail = src.substring(Math.max(0, src.indexOf(pf)) + pf.length(),
        Math.min(src.length(), src.indexOf(pf) + pf.length() + 250));
    check("onPageFinished emits pendingFloorCrumb after the injections, then clears it",
        pfTail.contains("pendingFloorCrumb != null") && pfTail.contains("pendingFloorCrumb = null;")
            && pfTail.contains("pageBreadcrumb(crumb)")
            && pf.contains("injectReturnShim(view);"));
    check("pending switch and concurrent presses do not reach the page",
        back.contains("if (probingSwitch || floorPending || pendingBack != null) return;"));
    check("same-URL navigation revokes the pending exit",
        dh.contains("pendingBack = null;") && back.contains("if (pendingBack != this) return;"));
    check("stale profile or WebView cannot exit",
        back.contains("page != web") && back.contains("!key.equals(currentKey)"));
    check("a stale callback also revokes on a pending floor and a moved history",
        back.contains("if (page != web || floorPending || !key.equals(currentKey)")
            && back.contains("if (idx != page.copyBackForwardList().getCurrentIndex()")
            && back.contains("!java.util.Objects.equals(url, page.getUrl())"));
    check("onBackPressed no longer calls backStaysInProfile directly",
        !back.contains("ProfileHistoryPolicy.backStaysInProfile("));
    int exit = back.indexOf("MainActivity.super.onBackPressed();");
    int log = back.indexOf("pageBreadcrumb(crumb + \"exit\")");
    int confirm = back.indexOf("if (!\"\\\"exit\\\"\".equals(result)) return;");
    check("only a confirmed exit logs exit and leaves; dispatch does not fall through",
        confirm >= 0 && confirm < log && log < exit && exit < go
            && back.substring(go).contains("pendingBack);\n      return;"));
    check("backAllowed gets the held floor and pending flag",
        back.contains("historyFloor,") && back.contains("floorPending"));
    String gone = slice(src, "public boolean onRenderProcessGone(", "return true;");
    check("renderer-gone resets the floor",
        gone.contains("historyFloor = 0;") && gone.contains("floorPending = false;")
            && gone.contains("floorProfileKey = \"\";")
            && gone.contains("floorOrigin = \"\";") && gone.contains("pendingFloorCrumb = null;"));
    String create = slice(src, "protected void onCreate(", "openCurrent();");
    int sw = create.indexOf("switchToNotificationProfile(getIntent())");
    check("onCreate switches to the notification's profile before openCurrent", sw >= 0);
    check("onCreate's notification switch keeps the Recents guard",
        sw >= 0 && create.substring(Math.max(0, sw - 400), sw)
            .contains("FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY"));
    String helper = slice(src, "private void switchToNotificationProfile(", "}, key);");
    check("the helper reads EXTRA_PROFILE_ID and persists the profile",
        helper.contains("ProfileStore.EXTRA_PROFILE_ID") && helper.contains("persistProfiles("));
    check("pageBreadcrumb escapes via JSONObject.quote",
        src.contains("void pageBreadcrumb(String msg)")
            && src.contains("clientLog(\"") && src.contains("JSONObject.quote(msg)"));

    // 2.1.18: the name and the notification taps follow the page ON SCREEN.
    String open = slice(src, "private void openCurrent() {", "\n  }\n");
    int stale = open.indexOf("if (seq != openSeq) return;");
    check("a superseded path answer never loads a page",
        open.contains("final int seq = ++openSeq;") && stale >= 0
            && stale < open.indexOf("probingSwitch = false;")
            && stale < open.indexOf("applyPath(p, path, convId);"));
    check("superseding a probe for the same profile keeps its conversation",
        open.contains("if (wanted == null && p.key().equals(openingKey)) wanted = openingConv;"));
    String label = slice(src, "String currentProfileLabel() {", "\n  }\n");
    check("the label names the page on screen before the chosen profile",
        label.contains("profileOnScreen()")
            && label.indexOf("profileOnScreen()") < label.indexOf("labelOf(profiles, currentKey)"));
    String tap = slice(src, "protected void onNewIntent(", "openConversationLive(id);");
    check("a tap during a switch opens with the load, not in the old page",
        tap.contains("|| !pageIsCurrentProfile()) {\n      pendingConversationId = id;\n      openCurrent();\n      return;"));
    String started = slice(src, "public void onPageStarted(", "\n    }\n");
    check("a page of another profile starting is checked",
        started.contains("else scheduleProfileCheck();"));
    String heal = slice(src, "private void healProfileMismatch() {", "\n  }\n");
    check("the heal is bounded and waits for a choice in flight",
        heal.contains("healTries >= 2") && heal.contains("!openingKey.isEmpty()")
            && heal.contains("openCurrent();"));
    String resume = slice(src, "private void maybeRechooseOnResume() {", "\n  }\n");
    check("a resume probe about a route left behind changes nothing",
        resume.contains("if (!p.key().equals(currentKey) || !path.equals(currentPath)"));
    String onScreen = slice(src, "static String conversationOnScreen(", "\n  }\n");
    check("the other profile's page never counts as this profile's open conversation",
        onScreen.contains("!a.pageIsCurrentProfile()"));
    String next = slice(src, "boolean switchToNextProfile() {", "\n  }\n");
    check("a second tap while a switch loads does not undo it",
        next.contains("if ((probingSwitch || floorPending) && now - switchStartedMs < 8000) return;"));

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static String slice(String s, String from, String to) {
    int a = s.indexOf(from);
    if (a < 0) return "";
    int b = s.indexOf(to, a);
    return b < 0 ? "" : s.substring(a, b + to.length());
  }

  private static int count(String s, String needle) {
    int n = 0;
    for (int i = s.indexOf(needle); i >= 0; i = s.indexOf(needle, i + needle.length())) n++;
    return n;
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) { failures++; System.out.println("FAIL: " + name); }
  }
}
