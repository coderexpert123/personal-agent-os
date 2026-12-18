package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

/** Phone control: the session rules, plus source pins for the banner's guards. */
public final class PhoneControlTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) throws Exception {
    final long lease = PhoneControlSession.LEASE_MS;

    PhoneControlSession s = new PhoneControlSession();
    check("nothing runs at first", "none".equals(s.status("a", 0)) && !s.bannerDue(0));
    check("a beat never starts a session", "none".equals(s.beat("a", 0)) && !s.bannerDue(0));
    check("an empty id never starts", "none".equals(s.start("", 0)) && !s.bannerDue(0));
    check("start", "active".equals(s.start("a", 0)) && s.bannerDue(1));
    check("another id is not active", "none".equals(s.beat("b", 1)));
    check("beat renews", "active".equals(s.beat("a", lease - 1)) && s.bannerDue(lease + 5));
    check("lease lapses without a beat", !s.bannerDue(2 * lease) && "none".equals(s.beat("a", 2 * lease)));
    check("a lapsed session may restart", "active".equals(s.start("a", 2 * lease)));
    s.end("b");
    check("end of another id changes nothing", s.bannerDue(2 * lease + 1));
    s.end("a");
    check("end takes the banner down", !s.bannerDue(2 * lease + 1));

    s.start("c", 0);
    s.stopByPerson();
    check("Stop takes the banner down", !s.bannerDue(1));
    check("a stopped session reports stopped", "stopped".equals(s.beat("c", 1)));
    check("a stopped session cannot restart", "stopped".equals(s.start("c", 1)) && !s.bannerDue(1));
    check("a new session can start after a stop", "active".equals(s.start("d", 2)));
    check("the stopped one stays stopped", "stopped".equals(s.status("c", 3)));

    Path main = Paths.get("app", "src", "main");
    String manifest = read(main.resolve("AndroidManifest.xml"));
    int at = manifest.indexOf(".PhoneControlReceiver");
    String tag = at < 0 ? "" : manifest.substring(at, manifest.indexOf(">", at));
    check("receiver is declared", at > 0);
    check("receiver demands DUMP from the sender",
        tag.contains("android:permission=\"android.permission.DUMP\""));
    String src = read(main.resolve(Paths.get(
        "java", "com", "personalagentos", "voiceinbox", "PhoneControlReceiver.java")));
    check("two layers: protected screens hide one, a stopped service drops the other",
        src.contains("TYPE_APPLICATION_OVERLAY") && src.contains("TYPE_ACCESSIBILITY_OVERLAY"));
    String service = read(main.resolve(Paths.get(
        "java", "com", "personalagentos", "voiceinbox", "DictationAccessibilityService.java")));
    check("the top layer comes back when the service reconnects",
        service.contains("PhoneControlReceiver.onServiceReady()"));
    check("the top layer goes with the service",
        service.contains("PhoneControlReceiver.onServiceGone()"));
    check("both layers use the same placement rule", 
        src.contains("params.setFitInsetsTypes(WindowInsets.Type.displayCutout())"));
    check("Stop is wired", src.contains("SESSION.stopByPerson()"));
    check("start needs the overlay permission", src.contains("Settings.canDrawOverlays(context)"));

    int read = src.indexOf("private void read(String sid)");
    String body = read < 0 ? "" : src.substring(read, src.indexOf("private void reply", read));
    check("the screen is read only in an active session",
        body.indexOf("ACTIVE.equals(status)") > 0
            && body.indexOf("ACTIVE.equals(status)") < body.indexOf("PhoneScreenReader.read"));
    check("a Stop during the read keeps the text back", body.contains("ACTIVE.equals(after) ? tree : after"));
    String reader = read(main.resolve(Paths.get(
        "java", "com", "personalagentos", "voiceinbox", "PhoneScreenReader.java")));
    check("the reader does not consult BubbleDenylist", !reader.contains("BubbleDenylist"));
    check("what lies under our own banner is still read",
        body.contains("bannerSpot()") && reader.contains("banner.contains(r.centerX(), r.centerY())"));
    check("with the keyboard up, what lies outside its keys is still read",
        reader.contains("TYPE_INPUT_METHOD") && reader.contains("!keyboard.contains(r.centerX(), r.centerY())"));
    check("the go-ahead waits until the banner has left the spot",
        src.contains("!arrived()") && src.contains("\"not-moved\""));
    check("the banner shows its whole text", src.contains("new FitText(host)")
        && !src.contains("setMaxLines") && !src.contains("setEllipsize"));
    check("a password field gives no text", reader.contains("password || hintShown ? null : n.getText()"));

    System.out.println("PhoneControlTest: " + (checks - failures) + "/" + checks + " ok");
    if (failures > 0) System.exit(1);
  }

  private static String read(Path p) {
    try {
      return new String(Files.readAllBytes(p), StandardCharsets.UTF_8);
    } catch (java.io.IOException e) {
      return "";
    }
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }
}
