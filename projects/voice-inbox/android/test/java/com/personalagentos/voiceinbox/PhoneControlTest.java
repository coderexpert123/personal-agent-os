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

    // Waiting (18 Dec 2026): a quiet phone says so instead of looking stuck.
    final long quiet = PhoneControlSession.WAITING_MS;
    PhoneControlSession w = new PhoneControlSession();
    check("no session is never waiting", !w.waiting(quiet * 2));
    w.start("e", 1000);
    check("a fresh session is not waiting", !w.waiting(1000 + quiet - 1) && w.waitingFrom() == 1000 + quiet);
    check("no command for a while: waiting", w.waiting(1000 + quiet));
    check("a command ends the wait", "active".equals(w.beat("e", 1000 + quiet + 5)) && !w.waiting(1000 + quiet + 6)
        && w.waiting(1000 + 2 * quiet + 5));
    check("the wait ends with the lease", !w.waiting(1000 + quiet + 5 + lease));
    check("waiting comes well before the session ends by itself", quiet * 2 <= lease
        && PhoneControlSession.WAITING_TEXT.startsWith("Waiting for the assistant"));

    // Live mode under the assistant's banner (24 Dec 2026): the hand-off could never start ("busy").
    PhoneControlSession h = new PhoneControlSession();
    check("no session, no host", h.host(0).isEmpty());
    h.start("a", 0);
    check("the person's own switch-on stays busy while the assistant holds the phone",
        "busy".equals(h.liveStart("", "live-1", 1)));
    check("the hand-off starts under the assistant's session", "a".equals(h.host(1))
        && "active".equals(h.liveStart("a", "live-1", 1)));
    check("its banner stays, the assistant stays active", h.bannerShown(2) && "active".equals(h.status("a", 2)));
    check("live mode's ticks go on but do not renew the lease", "active".equals(h.liveBeat("live-1", lease - 1))
        && !h.bannerDue(lease));
    check("so it ends with a lapsed lease", "none".equals(h.liveBeat("live-1", lease)));
    h.start("a", lease);
    check("and a restarted session does not bring it back", "none".equals(h.liveBeat("live-1", lease + 1)));
    h.liveStart("a", "live-2", lease + 1);
    check("the worker's poll renews what live mode runs under", "active".equals(h.beat("a", 2 * lease - 1))
        && "active".equals(h.liveBeat("live-2", 2 * lease + 5)));
    check("a running job keeps the session, like any job", "active".equals(h.beat("live-2", 3 * lease - 2))
        && h.bannerShown(4 * lease - 3));
    check("a new id stops the old one's job", "active".equals(h.liveStart("a", "live-3", 3 * lease))
        && "none".equals(h.beat("live-2", 3 * lease)));
    h.liveEnd("live-3");
    check("live mode going off leaves the assistant's session", h.bannerShown(3 * lease + 1)
        && "active".equals(h.status("a", 3 * lease + 1)) && "none".equals(h.beat("live-3", 3 * lease + 1)));
    h.liveStart("a", "live-4", 3 * lease + 2);
    h.end("a");
    check("the assistant's end takes live mode with it", "none".equals(h.liveBeat("live-4", 3 * lease + 3))
        && "none".equals(h.liveStart("a", "live-5", 3 * lease + 3)) && !h.bannerDue(3 * lease + 3));
    h.start("b", 0);
    h.liveStart("b", "live-6", 1);
    h.stopByPerson();
    check("Stop ends both and is final, also for a start still on its way",
        "none".equals(h.liveBeat("live-6", 2)) && "stopped".equals(h.status("b", 2))
            && "stopped".equals(h.liveStart("b", "live-7", 2)) && !h.bannerDue(2));
    check("the person's own live mode has no banner and hosts nothing", "active".equals(h.liveStart("", "live-8", 3))
        && !h.bannerShown(4) && h.host(4).isEmpty() && "active".equals(h.liveBeat("live-8", 4)));
    h.start("c", 5);
    check("the assistant taking the phone ends the person's live mode", h.bannerShown(6)
        && "none".equals(h.liveBeat("live-8", 6)));

    line();
    pauses();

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
    check("the banner turns to waiting and back", src.contains("SESSION.waiting(now)")
        && src.contains("PhoneControlSession.WAITING_TEXT") && occurrences(src, "commandCame();") >= 3);
    check("a job's own beats count as commands",
        src.contains("if (PhoneControlSession.ACTIVE.equals(status[0])) commandCame();"));
    String runner = read(main.resolve(Paths.get(
        "java", "com", "personalagentos", "voiceinbox", "PhoneJobRunner.java")));
    check("the app makes no finger gesture itself", !runner.contains("dispatchGesture")
        && runner.contains("job.progress.put(\"pointer\", ask)") && src.contains("\"do-pointer\""));
    check("without a computer watching, a finger gesture is handed back", runner.contains("if (!job.pointer)"));
    check("without a computer, what lies under a swipe scrolls itself first",
        runner.contains("if (job.pointer || !listSwipe(p[0], p[1], p[2], p[3])) pointer("));
    String remote = read(main.resolve(Paths.get(
        "java", "com", "personalagentos", "voiceinbox", "PhoneRemote.java")));
    int single = remote.indexOf("PhoneJobRunner.SINGLE.contains(kind)");
    check("a single move over the app's link comes only after the session check",
        single > 0 && remote.indexOf("if (!PhoneControlSession.ACTIVE.equals(status)) return status;") < single);
    check("live mode over the app's link routes the four ops through LiveModeService",
        remote.contains("\"live-start\".equals(kind)") && remote.contains("\"live-say\".equals(kind)")
            && remote.contains("\"live-status\".equals(kind)") && remote.contains("\"live-end\".equals(kind)")
            && remote.contains("LiveModeService.overAdb(context, op, text)")
            && remote.contains("live(context, kind, text(op, \"text\"))"));
    check("live-end works when the phone is locked and before the session check",
        remote.contains("!\"live-end\".equals(kind)")
            && remote.indexOf("if (\"live-end\".equals(kind))") > 0
            && remote.indexOf("if (\"live-end\".equals(kind))") < remote.indexOf(
                "String status = banner(context, \"beat\", sid, \"\", bottom);"));
    check("full access never goes over the app's link",
        !remote.contains("\"live-full\".equals(kind)"));
    check("a password field is never typed into from afar", runner.contains("if (field.isPassword()) return \"password\""));
    String live = read(main.resolve(Paths.get(
        "java", "com", "personalagentos", "voiceinbox", "LiveModeService.java")));
    check("the banner's Stop turns live mode off at once", src.contains("LiveModeService.stoppedByPerson();"));
    check("live-start hands over the assistant's session and says when it cannot start",
        live.contains("switchOn(context, PhoneControlReceiver.handOffHost())")
            && live.contains("cannotStart(context) != 0") && live.contains("return \"failed\";"));
    check("only the holder's call touches the banner", occurrences(src, "if (active && !show(") == 2
        && !src.contains("if (!show("));
    check("the line works over both links", occurrences(src, "result = ask(context, op, sid, now);") == 2
        && remote.contains("\"queue\".equals(kind) || \"beat\".equals(kind)") && src.contains("SESSION.keepPlace(sid, now);"));
    check("a refused beat over the app's link is not taken for a busy job", remote.contains("return \"phone-busy\";"));
    check("live mode's own work is told before every request", src.contains("SESSION.liveBusy(LiveModeService.busyForPerson());"));
    check("start needs the overlay permission", src.contains("Settings.canDrawOverlays(context)"));

    int read = src.indexOf("private void read(String sid");
    String body = read < 0 ? "" : src.substring(read, src.indexOf("private void reply", read));
    check("the screen is read only in an active session",
        body.indexOf("ACTIVE.equals(status)") > 0
            && body.indexOf("ACTIVE.equals(status)") < body.indexOf("PhoneScreenReader.read"));
    check("a Stop during the read keeps the text back", body.contains("ACTIVE.equals(after) ? tree : after"));
    String reader = read(main.resolve(Paths.get(
        "java", "com", "personalagentos", "voiceinbox", "PhoneScreenReader.java")));
    check("the reader does not consult BubbleDenylist", !reader.contains("BubbleDenylist"));
    check("what lies under our own banner is still read",
        body.contains("bannerSpot()") && reader.contains("PhoneSteps.underBanner("));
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

  /** One line for everyone (25 Dec 2026): the phone alone decides who has it. */
  private static void line() {
    final long lease = PhoneControlSession.LEASE_MS, asking = PhoneControlSession.ASKING_MS, gone = PhoneControlSession.GONE_MS;
    PhoneControlSession s = new PhoneControlSession();
    check("a free phone goes to who asks", "active".equals(s.queue("a", 0)) && s.bannerShown(1));
    check("start never takes it from another assistant", "busy".equals(s.start("b", 1)) && "active".equals(s.status("a", 1)));
    check("the others wait in the order they came", "waiting-1".equals(s.queue("b", 1)) && "waiting-2".equals(s.queue("c", 2))
        && "waiting-1".equals(s.queue("b", 3)) && "waiting-2".equals(s.queue("c", 4)));
    check("a waiting or refused call leaves the holder's lease and clock alone", s.leaseUntil() == lease
        && s.waitingFrom() == PhoneControlSession.WAITING_MS && "none".equals(s.beat("b", 5)) && s.leaseUntil() == lease);
    check("the holder may ask again while others wait", "active".equals(s.start("a", 5)) && "active".equals(s.queue("a", 5)));
    s.end("a");
    check("a free phone goes to the first in line only", "waiting-2".equals(s.queue("c", 6)) && "busy".equals(s.start("c", 6))
        && "busy".equals(s.start("a", 6)) && "active".equals(s.queue("b", 6)));
    s.end("c");
    check("end leaves the line", "waiting-1".equals(s.queue("d", 7)) && "active".equals(s.status("b", 7)));

    PhoneControlSession l = new PhoneControlSession();
    l.start("a", 0);
    l.queue("b", lease - 1);
    check("a lapsed session does not come back while someone is next", "none".equals(l.beat("a", lease)) && "busy".equals(l.start("a", lease)));
    check("nor once they have the phone", "active".equals(l.queue("b", lease)) && "busy".equals(l.start("a", lease + 1)));
    l.end("b");
    check("it does when the phone is free and nobody waits", "active".equals(l.start("a", lease + 2)));

    PhoneControlSession q = new PhoneControlSession();
    q.start("a", 0);
    q.queue("slow", 1);
    q.queue("b", 2);
    q.end("a");
    check("one that stopped asking blocks nobody", "waiting-3".equals(q.queue("c", 2 + asking)) && "active".equals(q.queue("b", 3 + asking)));
    q.beat("b", gone);
    check("and keeps its place", "waiting-1".equals(q.queue("slow", gone)));
    q.beat("b", 2 * gone - 1);
    check("until it was silent for two minutes", "waiting-1".equals(q.queue("c", 2 * gone)) && "waiting-2".equals(q.queue("slow", 2 * gone)));
    q.beat("b", 3 * gone - 2);
    q.keepPlace("c", 3 * gone - 1);
    q.keepPlace("new", 3 * gone - 1);
    check("a locked phone keeps a place but gives none", "waiting-1".equals(q.queue("c", 3 * gone))
        && "waiting-2".equals(q.queue("new", 3 * gone)));

    PhoneControlSession p = new PhoneControlSession();
    p.start("a", 0);
    p.queue("b", 1);
    p.queue("c", 1);
    p.stopByPerson();
    check("Stop is for the holder and for everyone in line", "stopped".equals(p.start("a", 2)) && "stopped".equals(p.queue("b", 2))
        && "stopped".equals(p.queue("c", 2)) && !p.bannerDue(2));
    check("a new request gets the phone at once", "active".equals(p.queue("d", 3)));
    p.stopByPerson();
    check("and the first ones stay stopped", "stopped".equals(p.queue("a", 4)) && "stopped".equals(p.start("b", 4)));
    for (int i = 0; i < 200; i++) {
      p.start("x" + i, 5);
      p.stopByPerson();
    }
    check("only so many are remembered, the newest", "stopped".equals(p.status("x199", 6)) && "none".equals(p.status("a", 6)));

    PhoneControlSession v = new PhoneControlSession();
    v.liveStart("", "live-1", 0);
    v.liveBusy(true);
    check("live mode at work for the person is left alone", "busy".equals(v.start("a", 1)) && "waiting-1".equals(v.queue("a", 1))
        && "active".equals(v.liveBeat("live-1", 1)));
    check("its own new id goes on past the line", "active".equals(v.liveStart("", "live-2", 2)) && v.byLive());
    v.liveBusy(false);
    check("an idle one is taken over, by whoever is next", "busy".equals(v.start("b", 3)) && "active".equals(v.queue("a", 3))
        && v.bannerShown(3) && "none".equals(v.liveBeat("live-2", 3)));
    v.queue("b", 4);
    check("the person's live mode never takes it from an assistant", "busy".equals(v.liveStart("", "live-3", 4)));
    v.end("a");
    check("on a free phone the person goes before those waiting", "active".equals(v.liveStart("", "live-4", 5)));
    v.liveBusy(true);
    check("who keep their place", "waiting-1".equals(v.queue("b", 6)));

    PhoneControlSession g = new PhoneControlSession();
    g.start("a", 0);
    g.liveStart("a", "live-1", 1);
    g.queue("b", 2);
    g.start("b", 2);
    check("live mode under the holder goes on while others ask", "active".equals(g.liveBeat("live-1", 3)) && "a".equals(g.host(3)));
    check("only the holder's own live mode is its to end", g.heldByOther("b", 3) && !g.heldByOther("a", 3));
  }

  /** The person's pause (31 Dec 2026). */
  private static void pauses() {
    final long lease = PhoneControlSession.LEASE_MS;

    PhoneControlSession s = paused();
    check("a second pause tap does nothing", !s.pause(2001) && s.paused(2001));
    check("the holder is told paused", "paused".equals(s.beat("a", 3000)) && "paused".equals(s.status("a", 3000))
        && "paused".equals(s.start("a", 3000)) && "paused".equals(s.queue("a", 3000)) && "paused".equals(s.looked("a", 3000)));
    check("others are busy, wait or are none", "busy".equals(s.start("b", 3000)) && "waiting-1".equals(s.queue("b", 3000))
        && "none".equals(s.beat("b", 3000)) && "none".equals(s.status("b", 3000)));
    check("the paused banner stays and never says waiting", s.bannerShown(3000) && !s.waiting(602000));
    check("the seconds paused", "60".equals(s.pausedFor("a", 62000)) && "none".equals(s.pausedFor("b", 62000)));
    check("the holder is the host", "a".equals(s.host(3000)));

    check("go on works once", s.goOn(62000) && !s.goOn(62001) && !s.paused(62001));
    check("after it a beat is active", "active".equals(s.beat("a", 62001)));
    check("but the screen has to be looked at first", "look-first".equals(s.said("active", "a", false))
        && "active".equals(s.said("active", "a", true)) && "paused".equals(s.said("paused", "a", false)));
    check("once looked, active again", "looked".equals(s.looked("a", 70000)) && "active".equals(s.said("active", "a", false))
        && "60".equals(s.pausedFor("a", 70000)));
    check("the ordinary lease is back", s.bannerDue(182000) && !s.bannerDue(183000));

    s = new PhoneControlSession();
    s.start("a", 1000);
    s.pause(2000);
    s.goOn(12000);
    s.pause(20000);
    check("a second pause adds up", "15".equals(s.pausedFor("a", 25000)));

    s = paused();
    check("still paused just before 30 minutes", "paused".equals(s.status("a", 1801999)));
    check("then the pause is over", "pause-over".equals(s.status("a", 1802000)) && !s.bannerDue(1802000) && !s.goOn(1802000));
    check("and stays over", "pause-over".equals(s.start("a", 1802001)) && "pause-over".equals(s.queue("a", 1802001))
        && "pause-over".equals(s.beat("a", 1802001)) && "pause-over".equals(s.liveStart("a", "l1", 1802001))
        && "pause-over".equals(s.pausedFor("a", 1802001)));
    check("a new request starts", "active".equals(s.start("b", 1802002)));
    s.end("a");
    check("the end of the old one changes nothing", "active".equals(s.status("b", 1802003)));
    check("goOn is checked against the time even when nothing else was", !paused().goOn(1802000));

    s = paused();
    check("another waits", "waiting-1".equals(s.queue("b", 3000)));
    s.stopByPerson();
    check("Stop ends the pause for all", "stopped".equals(s.status("a", 4000)) && "stopped".equals(s.start("a", 4000))
        && "stopped".equals(s.start("b", 4000)) && !s.goOn(4000) && !s.bannerDue(4000) && !s.paused(4000));
    check("a new one starts after Stop", "active".equals(s.start("c", 4000)));

    s = paused();
    s.end("a");
    check("the pause outlives the end", "none".equals(s.status("a", 3000)) && s.bannerShown(3000) && s.paused(3000)
        && s.host(3000).isEmpty());
    check("and the next one waits", "busy".equals(s.start("b", 3000)) && "waiting-1".equals(s.queue("b", 3000))
        && "busy".equals(s.liveStart("", "l1", 3000)));
    check("go on then frees the phone", s.goOn(4000) && !s.bannerDue(4000));
    check("for the line", "active".equals(s.queue("b", 4001)) && "0".equals(s.pausedFor("b", 4001)));
    s = paused();
    s.stopByPerson();
    s.start("c", 4000);
    s.pause(5000);
    s.end("c");
    check("a stopped host hears stopped, also in a pause", "stopped".equals(s.liveStart("a", "l1", 5001)));
    s = paused();
    s.end("a");
    s.stopByPerson();
    check("Stop never remembers the holder that ended", "none".equals(s.status("(nobody)", 3001)));

    s = live();
    check("live mode alone pauses without a banner", !s.bannerShown(3000) && "paused".equals(s.liveBeat("l1", 3000))
        && s.host(3000).isEmpty());
    check("a new id of live mode is told paused", "paused".equals(s.liveStart("", "l2", 3000))
        && "paused".equals(s.liveBeat("l1", 3000)));
    check("an assistant waits for it", "busy".equals(s.start("a", 3000)) && "waiting-1".equals(s.queue("a", 3000)));
    check("live mode goes on without looking", s.goOn(4000) && "active".equals(s.liveBeat("l1", 4001))
        && "active".equals(s.said("active", "l1", false)));
    s = live();
    s.liveEnd("l1");
    check("live mode's end ends its pause", "active".equals(s.start("a", 3000)));
    check("its pause runs out too", "pause-over".equals(live().liveBeat("l1", 1802000)));

    s = hosted();
    check("live mode under an assistant is told paused", "paused".equals(s.liveBeat("l1", 3000))
        && "paused".equals(s.beat("a", 3000)) && "paused".equals(s.liveStart("a", "l2", 3000)));
    s.liveEnd("l1");
    check("its end leaves the pause", "paused".equals(s.beat("a", 3000)));
    s = hosted();
    s.end("a");
    check("the assistant's end takes it along", "none".equals(s.liveBeat("l1", 3000)));
    s = hosted();
    check("both are over after 30 minutes", "pause-over".equals(s.status("a", 1802000))
        && "pause-over".equals(s.liveBeat("l1", 1802000)));

    s = new PhoneControlSession();
    check("nothing runs: no pause", !s.pause(1000) && !s.goOn(1000) && !s.paused(1000));
    s.start("a", 0);
    check("nor after the lease lapsed", !s.pause(lease));

    s = new PhoneControlSession();
    s.lostInPause("a");
    check("a pause lost with the app is over", "pause-over".equals(s.start("a", 1)) && "pause-over".equals(s.queue("a", 1))
        && "pause-over".equals(s.beat("a", 1)) && "pause-over".equals(s.status("a", 1)));
    check("others start", "active".equals(s.start("b", 1)));
  }

  /** The assistant "a" started at 1000 and was paused at 2000. */
  private static PhoneControlSession paused() {
    PhoneControlSession s = new PhoneControlSession();
    check("a session starts", "active".equals(s.start("a", 1000)));
    check("and pauses", s.pause(2000));
    return s;
  }

  /** Live mode's own session "l1", paused at 2000. */
  private static PhoneControlSession live() {
    PhoneControlSession s = new PhoneControlSession();
    s.liveBusy(false);
    check("live mode starts", "active".equals(s.liveStart("", "l1", 1000)));
    check("and pauses", s.pause(2000));
    return s;
  }

  /** Live mode "l1" under the assistant "a", paused at 2000. */
  private static PhoneControlSession hosted() {
    PhoneControlSession s = new PhoneControlSession();
    s.start("a", 1000);
    s.liveStart("a", "l1", 1000);
    s.pause(2000);
    return s;
  }

  private static String read(Path p) {
    try {
      return new String(Files.readAllBytes(p), StandardCharsets.UTF_8);
    } catch (java.io.IOException e) {
      return "";
    }
  }

  private static int occurrences(String text, String piece) {
    int count = 0;
    for (int at = text.indexOf(piece); at >= 0; at = text.indexOf(piece, at + piece.length())) count++;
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
