package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.List;
import java.util.stream.Collectors;
import java.util.stream.Stream;

/**
 * Backup touch (23 Dec 2026): the pure policy cases, plus source pins for the
 * declaration, the service lifecycle, the LiveModeService fallback and the
 * finally that switches the service off again.
 */
public final class TouchBackupTest {

  private static int failures = 0;
  private static int checks = 0;

  private static final Path MAIN = Paths.get("app", "src", "main");
  private static final Path PKG = MAIN.resolve(
      Paths.get("java", "com", "personalagentos", "voiceinbox"));  // android namespace com/personalagentos/voiceinbox

  private static final String APP = "com.personalagentos.voiceinbox";
  private static final String DICT_FULL = APP + "/" + APP + ".DictationAccessibilityService";
  private static final String DICT_SHORT = APP + "/.DictationAccessibilityService";
  private static final String MINE_FULL = APP + "/" + APP + ".TouchBackupService";
  private static final String MINE_SHORT = APP + "/.TouchBackupService";

  public static void main(String[] args) throws Exception {
    policy();
    xmlAndManifest();
    service();
    backupTouch();
    liveModeFallback();
    fingerFailed();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void policy() {
    check("null front package not allowed", !TouchBackupPolicy.allowed(null));
    check("empty front package not allowed", !TouchBackupPolicy.allowed(""));
    check("denylisted bank package not allowed",
        !TouchBackupPolicy.allowed("com.sbi.lotusintouch"));
    check("package with bank in its name not allowed",
        !TouchBackupPolicy.allowed("com.example.mybankapp"));
    check("package with upi in its name not allowed",
        !TouchBackupPolicy.allowed("com.example.upiapp"));
    check("package with wallet in its name not allowed",
        !TouchBackupPolicy.allowed("com.example.wallet"));
    check("package with paytm in its name not allowed", // pii-scan:ignore-line (public app-name fragment)
        !TouchBackupPolicy.allowed("com.example.paytm")); // pii-scan:ignore-line (public app-name fragment)
    check("package with phonepe in its name not allowed", // pii-scan:ignore-line (public app-name fragment)
        !TouchBackupPolicy.allowed("com.example.phonepe")); // pii-scan:ignore-line (public app-name fragment)
    check("package with payzapp in its name not allowed",
        !TouchBackupPolicy.allowed("com.example.payzapp"));
    check("package with hdfc in its name not allowed", // pii-scan:ignore-line (public app-name fragment)
        !TouchBackupPolicy.allowed("com.example.hdfc")); // pii-scan:ignore-line (public app-name fragment)
    check("dreamplug package not allowed",
        !TouchBackupPolicy.allowed("com.dreamplug.androidapp"));
    check("our own package allowed", TouchBackupPolicy.allowed(APP));
    check("system ui allowed", TouchBackupPolicy.allowed("com.android.systemui"));
    check("ordinary app allowed", TouchBackupPolicy.allowed("com.whatsapp"));
    check("gmail allowed", TouchBackupPolicy.allowed("com.google.android.gm"));

    check("tap supported", TouchBackupPolicy.supports("tap"));
    check("hold supported", TouchBackupPolicy.supports("hold"));
    check("swipe supported", TouchBackupPolicy.supports("swipe"));
    check("drag supported", TouchBackupPolicy.supports("drag"));
    check("double supported", TouchBackupPolicy.supports("double"));
    check("type unsupported", !TouchBackupPolicy.supports("type"));
    check("enter unsupported", !TouchBackupPolicy.supports("enter"));
    check("null kind unsupported", !TouchBackupPolicy.supports(null));

    check("enabledList: null current refused",
        TouchBackupPolicy.enabledList(null, MINE_FULL, DICT_FULL) == null);
    check("enabledList: empty current refused",
        TouchBackupPolicy.enabledList("", MINE_FULL, DICT_FULL) == null);
    check("enabledList: current without dictation refused",
        TouchBackupPolicy.enabledList("com.other/.Svc", MINE_FULL, DICT_FULL) == null);
    check("enabledList: adds mine after dictation (full spelling)",
        (DICT_FULL + ":" + MINE_FULL).equals(
            TouchBackupPolicy.enabledList(DICT_FULL, MINE_FULL, DICT_FULL)));
    check("enabledList: recognizes dictation short spelling",
        ("com.other/.Svc:" + DICT_SHORT + ":" + MINE_FULL).equals(
            TouchBackupPolicy.enabledList("com.other/.Svc:" + DICT_SHORT, MINE_FULL, DICT_FULL)));
    check("enabledList: unchanged when mine already full",
        (DICT_FULL + ":" + MINE_FULL).equals(
            TouchBackupPolicy.enabledList(DICT_FULL + ":" + MINE_FULL, MINE_FULL, DICT_FULL)));
    check("enabledList: unchanged when mine already short",
        (DICT_FULL + ":" + MINE_SHORT).equals(
            TouchBackupPolicy.enabledList(DICT_FULL + ":" + MINE_SHORT, MINE_FULL, DICT_FULL)));
    check("enabledList: refuses another service alone",
        TouchBackupPolicy.enabledList("com.other/.Svc:" + MINE_FULL, MINE_FULL, DICT_FULL) == null);
  }

  private static void xmlAndManifest() throws Exception {
    Path backupXml = MAIN.resolve(Paths.get("res", "xml", "touch_backup_accessibility.xml"));
    check("touch_backup_accessibility.xml exists", Files.isRegularFile(backupXml));
    String x = readRelaxed(backupXml);
    check("backup xml declares canPerformGestures", x.contains("android:canPerformGestures=\"true\""));
    check("backup xml feedbackGeneric", x.contains("android:accessibilityFeedbackType=\"feedbackGeneric\""));
    check("backup xml description", x.contains("@string/touch_backup_description"));
    check("backup xml has no event types", !x.contains("accessibilityEventTypes"));
    check("backup xml has no window content", !x.contains("canRetrieveWindowContent"));
    check("backup xml has no flags", !x.contains("accessibilityFlags"));

    List<Path> xmls;
    try (Stream<Path> walk = Files.walk(MAIN.resolve(Paths.get("res", "xml")))) {
      xmls = walk.filter(Files::isRegularFile).collect(Collectors.toList());
    }
    for (Path p : xmls) {
      String name = p.getFileName().toString();
      int count = occurrences(readRelaxed(p), "canPerformGestures");
      if (name.equals("touch_backup_accessibility.xml")) {
        check("canPerformGestures appears once in " + name, count == 1);
      } else {
        check("canPerformGestures absent from " + name, count == 0);
      }
    }

    String strings = readRelaxed(MAIN.resolve(Paths.get("res", "values", "strings.xml")));
    check("strings has backup touch label",
        strings.contains("touch_backup_label\">Voice Inbox backup touch"));
    check("strings has backup touch description",
        strings.contains("touch_backup_description\">Lets live mode make a touch when the computer cannot. Off unless that happens."));

    String manifest = readRelaxed(MAIN.resolve("AndroidManifest.xml"));
    check("manifest declares .TouchBackupService", manifest.contains(".TouchBackupService"));
    check("manifest backup service meta-data",
        manifest.contains("@xml/touch_backup_accessibility"));
    check("manifest backup service label", manifest.contains("@string/touch_backup_label"));
    int svc = manifest.indexOf(".TouchBackupService");
    int open = svc < 0 ? -1 : manifest.lastIndexOf("<service", svc);
    int close = svc < 0 ? -1 : manifest.indexOf("</service>", svc);
    String block = (open < 0 || close <= open) ? "" : manifest.substring(open, close);
    check("backup service exported true", block.contains("android:exported=\"true\""));
    check("backup service binds accessibility permission",
        block.contains("android.permission.BIND_ACCESSIBILITY_SERVICE"));
  }

  private static void service() throws Exception {
    String s = readRelaxed(PKG.resolve("TouchBackupService.java"));
    check("TouchBackupService.java present", !s.isEmpty());
    check("service extends AccessibilityService", s.contains("extends AccessibilityService"));
    check("service has static volatile INSTANCE",
        s.contains("public static volatile TouchBackupService INSTANCE"));
    check("service switches itself off when nothing is wanted",
        s.contains("if (!wanted) disableSelf();"));
    check("service clears INSTANCE on unbind and destroy",
        occurrences(s, "INSTANCE = null;") >= 2);
  }

  private static void backupTouch() throws Exception {
    String s = readRelaxed(PKG.resolve("BackupTouch.java"));
    check("BackupTouch.java present", !s.isEmpty());
    check("BackupTouch refuses the main thread",
        s.contains("Looper.myLooper() == Looper.getMainLooper()"));
    check("BackupTouch reads ENABLED_ACCESSIBILITY_SERVICES once",
        occurrences(s, "Settings.Secure.getString") == 1
            && s.contains("Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES"));
    check("BackupTouch writes through putString once",
        occurrences(s, "Settings.Secure.putString") == 1
            && s.contains("Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES, next"));
    check("BackupTouch uses enabledList", s.contains("TouchBackupPolicy.enabledList("));
    check("BackupTouch checks application windows",
        s.contains("AccessibilityWindowInfo.TYPE_APPLICATION"));
    check("BackupTouch waits for the service (3 s)", s.contains("3_000"));
    check("BackupTouch uses willContinue + continueStroke for drag",
        s.contains("DRAG_HOLD_MS = 600")
            && s.contains("DRAG_HOLD_MS, true")
            && s.contains(".continueStroke("));
    check("BackupTouch dispatches with a main-looper handler",
        s.contains("dispatchGesture(") && s.contains("new Handler(Looper.getMainLooper())"));
    check("BackupTouch has completed/cancelled callbacks",
        s.contains("onCompleted(") && s.contains("onCancelled("));
    int fin = s.indexOf("finally {");
    int disable = fin < 0 ? -1 : s.indexOf("disableSelf()", fin);
    check("BackupTouch calls disableSelf in a finally",
        fin >= 0 && disable > fin
            && s.substring(fin, disable).contains("TouchBackupService.wanted = false;"));
  }

  private static void liveModeFallback() throws Exception {
    String s = readRelaxed(PKG.resolve("LiveModeService.java"));
    check("LiveModeService.java present", !s.isEmpty());
    check("LiveModeService falls back on made=no-link",
        s.contains("if (\"no-link\".equals(made)) {"));
    check("LiveModeService calls BackupTouch.make once",
        occurrences(s, "BackupTouch.make(") == 1);
    int branch = s.indexOf("if (\"no-link\".equals(made)) {");
    int call = s.indexOf("BackupTouch.make(");
    int normalReturn = s.indexOf("return made instanceof String ? (String) made : answer == null ? \"no-link\" : \"unsure\";");
    check("BackupTouch.make sits inside the no-link branch",
        branch >= 0 && call > branch && call < normalReturn);
    check("a request that failed is judged by fingerFailed",
        s.contains("return TouchBackupPolicy.fingerFailed(e);")
            && s.contains("\"live mode backup touch kind=\""));
  }

  /** A request that may have reached the computer is never "no-link": the app would press a second time. */
  private static void fingerFailed() {
    for (Exception never : new Exception[]{
        new java.net.ConnectException("Connection refused"),
        new java.net.UnknownHostException("box.example"),
        new java.net.NoRouteToHostException("No route to host"),
        new java.net.SocketTimeoutException("Connect timed out"),
        new java.net.SocketTimeoutException("failed to connect to box.example (port 443) after 8000ms"),
        new java.io.IOException("HTTP 400"),
        new java.io.IOException("HTTP 403"),
        new IllegalStateException("dictation profile has no origin")}) {
      check("never sent: " + never, "no-link".equals(TouchBackupPolicy.fingerFailed(never)));
    }
    for (Exception maybe : new Exception[]{
        new java.net.SocketTimeoutException("Read timed out"),
        new java.net.SocketTimeoutException("timeout"),
        new java.net.SocketTimeoutException(),
        new java.net.SocketException("Connection reset"),
        new java.io.IOException("HTTP 500"),
        new java.io.IOException("HTTP 502"),
        new java.io.IOException("unexpected end of stream"),
        new IllegalArgumentException("not JSON"),
        new ClassCastException("not an object")}) {
      check("may have landed: " + maybe, "unsure".equals(TouchBackupPolicy.fingerFailed(maybe)));
    }
  }

  private static String readRelaxed(Path p) throws Exception {
    if (!Files.isRegularFile(p)) return "";
    return new String(Files.readAllBytes(p), StandardCharsets.UTF_8);
  }

  private static int occurrences(String haystack, String needle) {
    int count = 0;
    int idx = 0;
    while ((idx = haystack.indexOf(needle, idx)) >= 0) {
      count++;
      idx += needle.length();
    }
    return count;
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }
}
