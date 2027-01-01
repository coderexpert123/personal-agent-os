package com.personalagentos.voiceinbox;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.Set;

/** Live voice control (18 Dec 2026): cutting speech, the words on the screen, and the wiring. */
public final class LiveModeTest {

  private static int failures = 0;
  private static int checks = 0;
  private static final Path MAIN = Paths.get("app", "src", "main");

  public static void main(String[] args) throws Exception {
    speech();
    loudPlaces();
    turns();
    words();
    comingAndGoing();
    buttons();
    pins();
    underTheBanner();
    wiring();
    elsewhereRounds();
    places();
    System.out.println("LiveModeTest: " + (checks - failures) + "/" + checks + " ok");
    if (failures > 0) System.exit(1);
  }

  /** One frame of noise (or a voice-like tone) at about this level. */
  private static short[] frame(Random random, double level) {
    short[] f = new short[LiveVad.FRAME];
    for (int i = 0; i < f.length; i++) f[i] = (short) Math.max(-32000, Math.min(32000, random.nextGaussian() * level));
    return f;
  }

  private static short[] feed(LiveVad vad, Random random, double level, int frames) {
    short[] last = null;
    for (int i = 0; i < frames; i++) {
      short[] piece = vad.feed(frame(random, level));
      if (piece != null) last = piece;
    }
    return last;
  }

  private static void speech() {
    Random random = new Random(7);
    LiveVad vad = new LiveVad();
    check("a quiet room is nothing said", feed(vad, random, 60, 500) == null && !vad.speaking());
    check("speech starts a piece", feed(vad, random, 1500, 60) == null && vad.speaking());
    check("a breath does not end it", feed(vad, random, 60, LiveVad.PAUSE_FRAMES - 5) == null && vad.speaking());
    feed(vad, random, 1500, 40);
    short[] piece = feed(vad, random, 60, LiveVad.PAUSE_FRAMES + 5);
    check("a pause ends it", piece != null && !vad.speaking());
    int frames = piece == null ? 0 : piece.length / LiveVad.FRAME;
    check("how loud it was is known, its pauses left out", vad.spoken() > 1200 && vad.spoken() < 1800 && vad.room() < vad.spoken() / 3);
    check("the whole sentence is in it, with the moment before it",
        frames >= 60 + 40 + LiveVad.PAUSE_FRAMES && frames <= 60 + 40 + 2 * LiveVad.PAUSE_FRAMES + LiveVad.BEFORE_FRAMES);

    // The operator, 28 Dec 2026: "Hey buddy" was heard and nothing after it. As loud as they measured, in a room as quiet.
    // It closed 12 s after the last answer, once in the middle of their next sentence (operator, 28 Dec 2026).
    check("a called session waits a minute", !LiveVad.freeOver(59_000, false) && LiveVad.freeOver(61_000, false));
    check("and does not close on somebody who is speaking", !LiveVad.freeOver(70_000, true));
    check("but a TV does not hold it open for ever", LiveVad.freeOver(81_000, true));

    LiveVad called = new LiveVad(LiveVad.LEAST_FREE), held = new LiveVad();
    feed(called, random, 5, 60);
    feed(called, random, 130, 40);
    check("after a call from across the room a quiet sentence is heard", feed(called, random, 5, LiveVad.PAUSE_FRAMES + 5) != null);
    feed(held, random, 5, 60);
    feed(held, random, 130, 40);
    check("a phone in the hand still takes that for the room next door", feed(held, random, 5, LiveVad.PAUSE_FRAMES + 5) == null);
    LiveVad fanFar = new LiveVad(LiveVad.LEAST_FREE);
    feed(fanFar, random, 60, 300);
    check("a fan is not speech after a call either", feed(fanFar, random, 110, 300) == null && !fanFar.speaking());

    LiveVad knock = new LiveVad();
    feed(knock, random, 60, 200);
    check("a knock is not speech", feed(knock, random, 3000, 5) == null
        && feed(knock, random, 60, 100) == null && !knock.speaking());

    LiveVad fan = new LiveVad();
    feed(fan, random, 200, 600);
    check("a steady fan is the room", feed(fan, random, 420, 300) == null && !fan.speaking());
    check("speech over the fan is heard", feed(fan, random, 2500, 50) == null && fan.speaking());

    LiveVad endless = new LiveVad();
    feed(endless, random, 60, 200);
    short[] cut = feed(endless, random, 2000, LiveVad.MOST_FRAMES + 5);
    check("talk without a pause is cut at the limit", cut != null && cut.length <= LiveVad.MOST_FRAMES * LiveVad.FRAME);

    LiveVad parts = new LiveVad();
    parts.parts(true);
    feed(parts, random, 60, 50);
    short[] part = feed(parts, random, 2000, LiveVad.PART_FRAMES + 5);
    check("long talk goes to the listener in parts, and goes on", part != null && part.length <= LiveVad.PART_FRAMES * LiveVad.FRAME && parts.speaking());
    short[] rest = feed(parts, random, 60, LiveVad.PAUSE_FRAMES + 5);
    check("and its end always comes, also when only quiet was left", rest != null && !parts.goesOn() && !parts.speaking());
    LiveVad longTalk = new LiveVad();
    feed(longTalk, random, 60, 200);
    for (int i = 0; i < 18; i++) {
      feed(longTalk, random, 3000, 24);
      feed(longTalk, random, 60, 4);
    }
    check("a long loud sentence is one piece", longTalk.speaking());
    check("and is not taken for the room", feed(longTalk, random, 60, LiveVad.PAUSE_FRAMES + 5) != null && longTalk.room() < 200);
    check("so softer words after it are heard", feed(longTalk, random, 700, 30) == null && longTalk.speaking());

    LiveVad dropped = new LiveVad();
    feed(dropped, random, 1500, 60);
    dropped.reset();
    check("a reset forgets what was being said", !dropped.speaking() && feed(dropped, random, 60, 100) == null);

    byte[] wav = LiveVad.wav(new short[]{1, -2, 300});
    ByteBuffer b = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN);
    check("the sound goes out as a WAV file", new String(wav, 0, 4, StandardCharsets.US_ASCII).equals("RIFF")
        && new String(wav, 8, 8, StandardCharsets.US_ASCII).equals("WAVEfmt ") && b.getInt(24) == 16000
        && b.getShort(22) == 1 && b.getShort(34) == 16 && b.getInt(40) == 6 && wav.length == 50 && b.getShort(48) == 300);
    check("the longest piece fits the server's limit (1.5 MB)",
        LiveVad.MOST_FRAMES * LiveVad.FRAME * 2 + 44 < 1_500_000);
  }

  /** A low hum (a road, an engine) at about this level, its wave going on from frame to frame. */
  private static short[] hum(double level, int at) {
    short[] f = new short[LiveVad.FRAME];
    for (int i = 0; i < f.length; i++) f[i] = (short) (Math.sqrt(2) * level * Math.sin(2 * Math.PI * 60 * (at * LiveVad.FRAME + i) / LiveVad.RATE));
    return f;
  }

  private static void loudPlaces() {
    Random random = new Random(11);
    LiveVad road = new LiveVad();
    for (int i = 0; i < 300; i++) road.feed(hum(1500, i));
    check("a road's rumble is not taken for the room's level", road.room() < 200 && !road.speaking());
    short[] said = null;
    for (int i = 0; i < 60; i++) {
      short[] voice = frame(random, 1500), rumble = hum(1500, 300 + i);
      for (int k = 0; k < voice.length; k++) voice[k] = (short) Math.max(-32000, Math.min(32000, voice[k] + rumble[k]));
      road.feed(voice);
    }
    check("so a voice over it is heard", road.speaking());
    for (int i = 0; i < LiveVad.PAUSE_FRAMES + 5 && said == null; i++) said = road.feed(hum(1500, 360 + i));
    check("and goes out with the rumble in it, as it came", said != null && LiveVad.level(Arrays.copyOfRange(said, 0, LiveVad.FRAME)) > 1000);

    long now = 1_000;
    LiveNoise loud = new LiveNoise(now);
    for (int i = 0; i < 50 * 40; i++) loud.frame(frame(random, 10), 650);
    check("a loud place is told to hold the phone closer once nothing was heard for a while",
        !loud.hint(650, false, now + LiveNoise.HINT_MS - 1) && !loud.hint(650, true, now + LiveNoise.HINT_MS)
        && loud.hint(650, false, now + LiveNoise.HINT_MS) && !loud.hint(650, false, now + 60_000));
    Map<String, Object> said40 = loud.report();
    check("the computer is told how long and how loud", said40.get("seconds").equals(40) && said40.get("pieces").equals(0)
        && said40.get("room").equals(650) && said40.get("loud_seconds").equals(40) && Boolean.TRUE.equals(said40.get("hinted")));
    short[] last = loud.unheard();
    check("a session that heard nothing sends its last 30 s", last != null && last.length == LiveNoise.KEEP
        && LiveVad.wav(last).length <= 30 * 16_000 * 2 + 44);
    LiveNoise order = new LiveNoise(now);
    for (int i = 0; i < 50 * 31; i++) {
      short[] f = new short[LiveVad.FRAME];
      Arrays.fill(f, (short) (i / 50));
      order.frame(f, 50);
    }
    short[] kept = order.unheard();
    check("oldest first, the newest at the end", kept != null && kept[0] == 1 && kept[kept.length - 1] == 30);
    LiveNoise quiet = new LiveNoise(now);
    for (int i = 0; i < 50 * 20; i++) quiet.frame(frame(random, 10), 60);
    check("a quiet room gets no such hint", !quiet.hint(60, false, now + 60_000));
    quiet.piece(now + 5_000);
    check("a session that heard something keeps its sound to itself", quiet.unheard() == null && quiet.report().get("pieces").equals(1));
    LiveNoise flick = new LiveNoise(now);
    for (int i = 0; i < 50 * 3; i++) flick.frame(frame(random, 10), 60);
    check("nor does one switched off at once", flick.unheard() == null);
  }

  private static Map<String, Object> answer(String route, int quiet) {
    Map<String, Object> a = new LinkedHashMap<String, Object>();
    a.put("route", route);
    if (quiet > 0) a.put("quiet", quiet);
    return a;
  }

  /** One request said with pauses in it is one request (operator, 18 Dec 2026: "wait for a longer pause"). */
  private static void turns() {
    LiveTurn t = new LiveTurn();
    Map<String, Object> job = answer("job", 2500);
    check("nothing is due before anything was said", t.due(false, 0) == null && !t.open());
    check("the first piece stands alone", Arrays.equals(t.heard(1000), new int[]{1, 1}) && t.open());
    check("the next one belongs to it while nothing was done", Arrays.equals(t.heard(3000), new int[]{2, 1}));
    check("an answer to the first half is not used", !t.answered(1, job) && t.due(false, 60_000) == null);
    check("the one to all of it is", t.answered(2, job));
    long due = 3000 + 2500 - LiveTurn.CUT_MS;
    check("it waits until the person has been quiet long enough", t.due(false, due - 1) == null);
    check("and while they are speaking again", t.due(true, due) == null);
    check("then it is done, once", t.due(false, due) == job && t.due(false, due) == null && !t.open());
    check("what is said next is a new request", Arrays.equals(t.heard(9000), new int[]{3, 3}));
    check("after an answer was given nothing is open, until a piece is heard again: that holds the next job back", t.open());
    t.answered(3, job);
    check("more words take the place of an answer that was waiting", Arrays.equals(t.heard(9500), new int[]{4, 3})
        && t.due(false, 99_000) == null);
    Map<String, Object> stop = answer("stop_job", 0);
    t.answered(4, stop);
    check("a stop, a change or a plain press does not wait, whoever is speaking", t.due(true, 9501) == stop);
    t.heard(20_000);
    t.answered(5, job);
    long most = 20_000 + 2500 + LiveTurn.UNJUDGED_MS;
    check("speech nobody has judged yet holds it a few seconds, not for ever", t.due(true, most - 1) == null && t.due(true, most) == job);
    t.heard(40_000);
    t.answered(6, job);
    t.more(44_000);
    check("more of the same request is waited for", t.due(true, 40_000 + 2500 + LiveTurn.UNJUDGED_MS) == null && t.due(false, 44_000 + 2500 - LiveTurn.CUT_MS) == job);
    t.more(50_000);
    check("and alone it is no request", !t.open());
  }

  private static void words() throws Exception {
    List<String> steps = Arrays.asList("Open search", "Tap the group [e6] \"Priya\"");
    check("each step of a longer job is named as it comes, without the item's number",
        LiveText.step(steps, 0).equals("Opening search") && LiveText.step(steps, 1).equals("Tapping the group \"Priya\"")
        && LiveText.step(steps, 2).equals("Tapping the group \"Priya\""));
    // Operator, 20 Dec 2026: what Jev is told is shown as narration, never as an order.
    String[][] said = {
        {"Tap the button History at the top right", "Tapping the button History at the top right"},
        {"Type the destination into the search box", "Typing the destination into the search box"},
        {"Scroll down to the list", "Scrolling down to the list"}, {"Press Enter", "Pressing Enter"},
        {"Wait for the page to load", "Waiting for the page to load"}, {"Long press the message", "Long-pressing the message"},
        {"Go back", "Going back"}, {"Close the pop-up", "Closing the pop-up"}, {"Swipe up on JioHotstar", "Swiping up on JioHotstar"},
        {"Set the time", "Setting the time"}, {"Submit the form", "Submitting the form"}, {"Open Gmail", "Opening Gmail"},
        {"Then select the first one", "Selecting the first one"}, {"Copy the link", "Copying the link"}, {"Turn on Wi-Fi", "Turning on Wi-Fi"},
        {"Look for Krystian Zimerman", "Looking for Krystian Zimerman"}, {"Use the search", "Using the search"}, {"See all", "Seeing all"},
        {"The search box: type Goa", "The search box: type Goa"}, {"Searching for Goa", "Searching for Goa"},
        {"Tap the address bar and clear it", "Tapping the address bar and clearing it"},
        {"Type the search in the address bar, then press Go", "Typing the search in the address bar, then pressing Go"},
        {"Tap \"Gmail and Drive\" in the list", "Tapping \"Gmail and Drive\" in the list"}};
    boolean all = true;
    for (String[] one : said) if (!LiveText.narrate(one[0]).equals(one[1])) { all = false; System.out.println("narrate: " + one[0] + " -> " + LiveText.narrate(one[0])); }
    check("each step is narrated as it is done, not given as an order", all);
    check("a single step is what the thinking already says", LiveText.step(Arrays.asList("scroll down"), 0).isEmpty()
        && LiveText.step(Collections.<String>emptyList(), 0).isEmpty());
    check("what was heard is quoted back", LiveText.heard(" open   maps ").equals("\u201copen maps\u201d")
        && LiveText.heard("").isEmpty());
    Map<String, Object> reply = new LinkedHashMap<String, Object>();
    reply.put("route", "done");
    check("a finished job is not a question", !LiveText.asks(reply) && !LiveText.asks(null));
    reply.put("question", true);
    check("an answer marked as a question is one", LiveText.asks(reply));
    reply.remove("question");
    reply.put("route", "ask");
    check("so is one that wants a yes or no", LiveText.asks(reply));
    Map<String, Object> opened = LiveText.finished("Open Gmail", ""), pay = LiveText.finished("Pay Ravi", "BHIM is open. Finish the payment yourself.");
    check("what was read aloud keeps its end", LiveText.tail("one two three four", 11).equals("\u2026three four")
        && LiveText.tail(" one  two ", 600).equals("one two") && LiveText.tail(null, 600).isEmpty());
    check("a bare Done is shown and not read aloud", "Done.".equals(opened.get("show")) && "done".equals(opened.get("route")) && LiveText.aloud(opened).isEmpty());
    check("what they must know at the end is read aloud whole", LiveText.aloud(pay).equals("BHIM is open. Finish the payment yourself."));
    Map<String, Object> told = new LinkedHashMap<String, Object>();
    told.put("show", "Done: x Next: Which one?");
    check("an answer without say, as an older server gives it, is read aloud", LiveText.aloud(told).equals("Done: x Next: Which one?") && LiveText.aloud(null).isEmpty());
    told.put("say", "Which one?");
    check("say is read in place of the caption", LiveText.aloud(told).equals("Which one?"));
    String live = read(MAIN.resolve("java/com/personalagentos/voiceinbox/LiveModeService.java"));
    check("live mode ends a request and speaks a reply by these rules", live.contains("LiveText.finished(heard, LiveText.text(reply, \"after\"))")
        && live.contains("LiveText.aloud(reply)") && !live.contains("aloud(LiveText.text(reply, \"show\"))"));
    check("news after a talk too", read(MAIN.resolve("java/com/personalagentos/voiceinbox/WakeService.java")).contains("LiveText.aloud(reply)"));
    Map<String, Object> m = new LinkedHashMap<String, Object>();
    m.put("n", 4);
    check("a missing or wrong field reads as empty", LiveText.text(m, "n").isEmpty() && LiveText.text(null, "x").isEmpty()
        && LiveText.map(m, "n") == null && LiveText.list(m, "n").isEmpty());
  }

  /** Words that come and go: "it should go immediately after coming" (operator, 18 Dec 2026). */
  private static void comingAndGoing() {
    LiveWords w = new LiveWords();
    check("nothing is on the screen until there is something to say", w.at(0).isEmpty() && w.changesIn(0) == -1);
    w.say("Opening YouTube", 1000);
    check("a line shows at once", w.at(1000).equals("Opening YouTube"));
    long gone = 1000 + LiveWords.readingTime("Opening YouTube");
    check("and is gone once it could be read", w.changesIn(1000) == gone - 1000
        && w.at(gone - 1).equals("Opening YouTube") && w.at(gone).isEmpty());
    check("a long line gets longer, never more than six seconds", LiveWords.readingTime(new String(new char[60])) > 2500
        && LiveWords.readingTime(new String(new char[400])) == 6000 && LiveWords.readingTime("Done.") == 1500);
    w.say("one", 10_000);
    w.say("two", 10_100);
    check("a newer line waits until the first could be seen", w.at(10_900).equals("one") && w.at(11_000).equals("two"));
    w.say("a", 20_000);
    w.say("b", 20_010);
    w.say("c", 20_020);
    w.say("d", 20_030);
    check("of many, the oldest waiting line is dropped", w.at(20_500).equals("a") && w.at(21_000).equals("c")
        && w.at(22_000).equals("d"));
    check("the same words are not said twice in a row", same());
    w.ask("Press Send? Say yes or no.");
    check("a question shows at once", w.at(30_000).equals("Press Send? Say yes or no.") && w.changesIn(30_000) == -1);
    w.say("Still waiting for a yes or no", 31_000);
    check("another line is seen over it for a moment", w.at(31_000).equals("Still waiting for a yes or no") && w.changesIn(31_000) > 0);
    check("a question stays until it is answered", w.at(60_000).equals("Press Send? Say yes or no.") && w.changesIn(60_000) == -1);
    w.clear();
    check("then it goes", w.at(60_001).isEmpty() && w.changesIn(60_001) == -1);
    w.busy(true);
    check("while it works there are dots", w.at(70_000).startsWith("\u2022"));
    check("the dots move on every half second", !w.at(70_000).equals(w.at(70_500)) && w.changesIn(70_100) == 400);
    w.say("Opening Keep", 71_000);
    check("a line comes before the dots", w.at(71_000).equals("Opening Keep") && w.at(80_000).startsWith("\u2022"));
    w.ask("Shall I go on?");
    check("and so does a question", w.at(81_000).equals("Shall I go on?"));
    w.clear();
    w.busy(false);
    check("no dots when nothing is worked on", w.at(82_000).isEmpty() && w.changesIn(82_000) == -1);
  }

  private static boolean same() {
    LiveWords w = new LiveWords();
    w.say("x", 0);
    w.say("x", 100);
    return w.at(1600).isEmpty();
  }

  private static void buttons() {
    String node = "<node i=\"%d\" class=\"android.widget.Button\" text=\"%s\" clickable=\"true\" bounds=\"[0,%d][100,%d]\"></node>";
    PhoneSteps.Screen one = PhoneSteps.readScreen("<hierarchy>" + String.format(node, 0, "Send", 0, 90)
        + String.format(node, 1, "Cancel", 100, 190) + "</hierarchy>");
    String send = null;
    for (PhoneSteps.Item i : one.items) if (i.name.contains("Send")) send = PhoneSteps.describe(i);
    PhoneSteps.Item found = send == null ? null : LiveText.named(one, send);
    check("the final press is found by its name", found != null && found.box[3] == 90);
    PhoneSteps.Screen two = PhoneSteps.readScreen("<hierarchy>" + String.format(node, 0, "Send", 0, 90)
        + String.format(node, 1, "Send", 100, 190) + "</hierarchy>");
    check("two buttons of that name: none is guessed", send != null && LiveText.named(two, send) == null);
    check("a button that is gone is not found", LiveText.named(one, "button \"Delete\"") == null);
  }

  /** YouTube's top bar under the banner, with the boxes read on the phone on 18 Dec 2026. */
  private static void underTheBanner() {
    int[] banner = {0, 135, 1080, 400};
    check("a bar partly under the banner is gone through", PhoneSteps.underBanner(new int[]{0, 0, 1080, 262}, banner, true));
    check("the search button wholly under it is read", PhoneSteps.underBanner(new int[]{954, 136, 1080, 262}, banner, false));
    check("an invisible button beside it stays unread", !PhoneSteps.underBanner(new int[]{0, 0, 1080, 262}, banner, false)
        && !PhoneSteps.underBanner(new int[]{0, 500, 200, 600}, banner, true));
    check("with no banner nothing is under it", !PhoneSteps.underBanner(new int[]{0, 0, 10, 10}, new int[]{0, 0, 0, 0}, true));
    PhoneSteps.Screen s = PhoneSteps.readScreen("<hierarchy><node i=\"0\" class=\"android.widget.ImageView\" clickable=\"true\""
        + " bounds=\"[954,136][1080,262]\"></node><node i=\"1\" class=\"android.widget.Button\" text=\"Home\" clickable=\"true\""
        + " bounds=\"[0,2200][200,2300]\"></node></hierarchy>");
    String placed = LiveText.placed(s, 1080, 2400);
    check("a button without words comes with its place", placed.contains("[e1] (no label, top right)")
        && !placed.contains("[e2] (no label"));
    check("places read as a person would say them", LiveText.place(new int[]{0, 388, 1080, 514}, 1080, 2400).equals("upper, full width")
        && LiveText.place(new int[]{480, 2200, 600, 2300}, 1080, 2400).equals("bottom centre"));
  }

  private static void wiring() throws Exception {
    Path pkg = MAIN.resolve(Paths.get("java", "com", "personalagentos", "voiceinbox"));
    String service = read(pkg.resolve("LiveModeService.java"));
    String manifest = read(MAIN.resolve("AndroidManifest.xml"));
    String banner = read(pkg.resolve("PhoneControlReceiver.java"));
    String bubble = read(pkg.resolve("DictationBubbleView.java"));
    check("the service is not open to other apps", tag(manifest, ".LiveModeService").contains("android:exported=\"false\""));
    check("the switch is not open to other apps", tag(manifest, ".LiveModeActivity").contains("android:exported=\"false\""));
    check("the service says it uses the microphone", tag(manifest, ".LiveModeService").contains("microphone|specialUse")
        && manifest.contains("android.permission.FOREGROUND_SERVICE_MICROPHONE"));
    check("the app does not ask for the list of all packages", !manifest.contains("QUERY_ALL_PACKAGES"));
    check("the app icon's long-press menu has it", manifest.contains("@xml/shortcuts")
        && read(MAIN.resolve(Paths.get("res", "xml", "shortcuts.xml"))).contains("LiveModeActivity"));
    String caption = read(pkg.resolve("LiveCaption.java"));
    check("its words have no bar or ground, let touches through and keep the screen on", caption.contains("FLAG_NOT_TOUCHABLE")
        && caption.contains("FLAG_KEEP_SCREEN_ON") && caption.contains("TYPE_ACCESSIBILITY_OVERLAY")
        && !caption.contains("setBackground") && !caption.contains("new Button"));
    check("a question goes once it is answered, a press that waits for a yes keeps its question",
        service.contains("isEmpty() && asking && pending == null) answered();"));
    check("live mode puts up no banner", !service.contains("phone_control_stop") && banner.contains("if (SESSION.bannerShown(now)) {")
        && banner.contains("if (SESSION.bannerShown(SystemClock.elapsedRealtime())) showTop();"));
    check("it never takes the phone from the assistant",
        banner.contains("SESSION.liveStart(host, sid, now)") && service.contains("switchOn(context, \"\");"));
    String mic = read(pkg.resolve("LiveMic.java"));
    check("it has no voice", !service.contains("TextToSpeech") && !service.contains("AUDIOFOCUS_GAIN)") && !service.contains("AUDIOFOCUS_GAIN_TRANSIENT)") && !manifest.contains("TTS_SERVICE"));
    check("its one sound is the beep of a question", occurrences(service, "startTone(") == 1 && occurrences(service, " beep();") == 1
        && service.contains("if (question) beep();"));
    check("its own beep starts nothing", service.contains("if (!vad.speaking() && SystemClock.elapsedRealtime() < beepUntil) continue;"));
    check("a dictation is not an instruction", service.contains("if (DictationService.captureInFlight) {"));
    check("other apps keep their microphone", mic.contains("setPrivacySensitive(false)"));
    check("it never switches the phone to call sound", !service.contains("setMode(") && !mic.contains("setMode("));
    check("the sound is compared by its level only", !mic.contains("FileOutputStream") && !mic.contains("LiveVad.wav"));
    check("a locked screen, a call and quiet switch it off", service.contains("Intent.ACTION_SCREEN_OFF")
        && service.contains("AudioManager.MODE_IN_CALL") && service.contains("IDLE_MS = 180_000"));
    String client = read(pkg.resolve("DictationApiClient.java"));
    check("it works with the profile that has the phone, never the dictation one", client.contains("private volatile String kept;")
        && client.contains("ProfileStore.liveKey(profiles, ProfileStore.currentKey(all, profiles), liveOff(all))")
        && service.contains("client.openLabel()"));
    check("the stored set is copied, and changed only under one lock", client.contains("new HashSet<String>()")
        && client.contains("synchronized boolean elsewhere(String key)") && client.contains("synchronized void runsAgain(String key)"));
    check("an answer is judged against the profile that gave it", service.contains("String at = client.openKey();")
        && service.contains("client.postJson(at, \"api/v1/voice-live/\" + path,")
        && service.contains("Boolean.TRUE.equals(reply.get(\"elsewhere\")) && moves-- > 0 && client.elsewhere(at)"));
    check("ready has its short wait, moves like the rest, and asks the open profile whether it runs there again",
        service.contains("post(\"ready\", body)") && service.contains("\"ready\".equals(path) ? 10_000")
        && service.contains("client.runsAgain(app)"));
    check("the opened conversation always names its profile", service.contains(
        "String key = Boolean.TRUE.equals(reply.get(\"other\")) ? client.otherKey() : client.openKey();")
        && service.contains("if (!key.isEmpty()) there.putExtra(ProfileStore.EXTRA_PROFILE_ID, key);"));
    check("it says that it can carry a question to the other notes", service.contains("body.put(\"relays\", true);"));
    check("the question is taken from every first and later thinking answer", occurrences(service, "relay(first);") == 1
        && occurrences(service, "relay(reply);") == 2
        && service.contains("relay(reply);\n          if (on && reply != null && \"thinking\""));
    check("what the other notes say goes back, also when they could not be asked",
        service.contains("toOther(\"lookup\", body)") && service.contains("instanceof String) known.put(\"known\"")
        && service.contains("post(\"known\", known);"));
    check("it does not start during a call", service.contains("return R.string.live_mode_call;"));
    check("a TV in the room does not keep it on", service.contains("quiet > (mid ? most + LAST_WORDS_MS : most)"));
    check("it listens longer only while the assistant has something of theirs", service.contains("most = away || awayOther ? AWAY_MS : IDLE_MS")
        && service.contains("AWAY_MS = 600_000"));
    check("what went to the assistant is heard, and what came back waits for a quiet moment", service.contains("ToneGenerator.TONE_PROP_ACK")
        && service.contains("} else if (!working && !mid && !asking) {"));
    check("words it could not make out leave an open question open",
        service.indexOf("if (\"busy\".equals(route) || failed) {") > 0
        && service.indexOf("if (\"busy\".equals(route) || failed) {") < service.indexOf("    if (asking) answered();"));
    check("banks and password fields are never sent", service.contains("LiveText.password(screen)")
        && service.contains("BubbleDenylist.isDenied(front[0])"));
    check("holding the bubble starts it, dragging it does not", bubble.contains("onTap.onBubbleLongPress()")
        && occurrences(bubble, "main.removeCallbacks(longPress);") == 3);
    check("words added to a running request go along with its next result", service.contains("body.put(\"steer\", more);")
        && service.contains("if (mission == null && more.isEmpty()"));
    check("words that come as a job ends are not lost", service.contains("if (!working) again();")
        && occurrences(service, "again();") == 2);
    check("a new instruction gives the old job's session up before it starts", service.indexOf("newSession();\n        startWork(reply);") > 0);
    check("a second request waits until nothing runs and no question is open",
        service.contains("if (!working && !mid && !asking && !later.isEmpty())"));
    check("what is said over a job stops it before the next press", service.contains("if (!wasAdded()) continue;")
        && service.contains("if (!over(mine)) newSession();"));
    check("a move decided without the last words is decided again", service.contains("wasAdded() && (i < 2 && moves(reply)"));
    check("each piece goes out with its number and the first one it belongs to", service.contains("body.put(\"seq\", piece[0]);")
        && service.contains("body.put(\"since\", LivePause.since(piece, restSeq, restAsked));"));
    check("nothing heard is dropped", !service.contains("if (waiting.get() >= 2) return;"));
    check("an answer is acted on only when it is due", occurrences(service, "heard(due)") == 1 && occurrences(service, " heard(reply)") == 0);
    check("the assistant gets a request once the person is done talking", service.contains("post(\"send\", body)"));
    check("words about a running job are heard out before its next move", occurrences(service, "more.addAll(restOfIt(mine));") == 2);
    check("a question stays while its answer is being said", service.contains("if (asking && !mid && now - askedAt > QUESTION_MS)"));
    check("the server is told why there is no screen", service.contains("seen.hidden = \"password\"")
        && service.contains("seen.hidden = \"private\""));
    check("an app is searched only where it lets others in", service.contains("if (!a.exported || a.permission != null"));
    check("no sound is written to disk or the log", !service.contains("FileOutputStream"));
    check("every frame is counted, and a session tells the computer how loud it was once the microphone is let go",
        service.indexOf("noise.frame(frame, vad.room());") > service.indexOf("short[] frame = LiveMic.frame(mic);")
        && service.indexOf("tellNoise(noise);") > service.indexOf("if (mic != null) mic.release();")
        && service.contains("post" + "Json(\"api/v1/voice-live/noise\""));
    String runner = read(pkg.resolve("PhoneJobRunner.java"));
    check("full access is off until it is switched on", service.contains(".getBoolean(FULL_ACCESS, false)")
        && occurrences(service, "boolean full = fullAccess(this);") == 3);
    check("a job has it only with the switch on", runner.contains("Boolean.TRUE.equals(job.get(\"full\")) && LiveModeService.fullAccess(context)"));
    check("a PIN that worked is kept in memory only, the one that pays until live mode ends", !service.contains("PROVEN.toString")
        && service.contains("if (!on) PROVEN.clear();") && service.contains("startsWith(\"upi \")) doors.remove();")
        && service.contains("!\"code\".equals(gate.kind)) PROVEN.put(spot, secret);") && service.contains("!typed.contains(spot)"));
    check("a page that asks for a PIN is never in a picture, nor any page without full access", service.contains("if (!shown && gate == null) shot = PhoneJobRunner.see(sid, forWords);")
        && service.indexOf("if (!fullAccess(this)) return body;") < service.indexOf("body.put(\"picture\"") && occurrences(service, "PhoneJobRunner.see(") == 1);
    check("the picture for words just said does not wait for them to be judged, a job's moves still do",
        runner.contains("while (!job.unheld && SystemClock.elapsedRealtime() < heldUntil) {") && occurrences(runner, ".unheld = ") == 1
        && occurrences(service, "now.forWords = true;") == 2 && runner.contains("job.unheld = forWords;"));
    check("a finger only with full access, and one touch for a yes", runner.contains("run.finger = run.fullAccess ? finger : null;")
        && service.contains("if (full) return said(PhoneJobRunner.press(sid, finger, x, y));"));
    check("a nameless press sends no finger onto the keyboard", runner.contains(
        "if ((label == null || label.isEmpty()) && !PhoneScreenReader.keyboardArea(phone.service).contains(x, y)) {"));
    check("a PIN is kept in memory, used once and never logged", service.contains("all.remove();") && occurrences(service, "secrets.clear();") == 1
        && occurrences(service, "forget();") == 3 && service.contains("Log.i(TAG, \"live mode PIN: \" + made);") && !service.contains("putString("));
    check("what was said for one kind of page goes into no other", runner.contains("!gate.kind.equals(kind) || !gate.takes(value)")
        && service.contains("!gate.kind.equals(LiveText.text(pin, \"kind\")) || !gate.takes(value)"));
    check("without full access Jev does not see a bank", runner.contains("run.keepsOut = job.get(\"full\") != null && !run.fullAccess ||")
        && runner.contains("return job.keepsOut && LiveModeService.isPrivate(service, app);"));
    check("a voice that waited stays silent in a pause", occurrences(service, "voice.goOn();") == 1
        && lineAt(service, service.indexOf("voice.goOn();"), 0).contains("!resting"));
    check("every press looks for a pause first", occurrences(runner, "still();") >= 25);
    check("the pause is counted before the session knows of it", banner.indexOf("pauses++") >= 0
        && banner.indexOf("pauses++") < banner.indexOf("SESSION.pause("));
    int presses = 0;
    boolean guarded = true;
    for (int at = service.indexOf("said(PhoneJobRunner"); at >= 0; at = service.indexOf("said(PhoneJobRunner", at + 1)) {
      presses++;
      guarded &= lineAt(service, at, -1).trim().equals("if (over(mine)) return PhoneControlSession.PAUSED_WHY;");
    }
    check("the press they said yes to is not made after a pause", presses == 4 && guarded);
    check("nor the backup touch", occurrences(service, "BackupTouch.make(") == 1
        && lineAt(service, service.indexOf("BackupTouch.make("), -1).contains("calm != PhoneControlReceiver.pauses()"));
    String backup = read(pkg.resolve("BackupTouch.java")), typing = read(pkg.resolve("PhoneKeyboard.java"));
    String wake = read(pkg.resolve("WakeService.java"));
    check("Hey buddy lets the microphone go in any pause", lineAt(wake, wake.indexOf("WakeGate.whyNot("), 0).contains("|| PhoneControlReceiver.resting(), inCall(audio)"));
    check("nor asks for news in it, nor says what came", lineAt(wake, wake.indexOf("if (LiveModeService.isOn() ||"), 0).contains("|| PhoneControlReceiver.resting() ||")
        && lineAt(wake, wake.indexOf("private boolean tell("), 2).trim().equals("boolean waited = false;")
        && lineAt(wake, wake.indexOf("private boolean tell("), 3).contains("while (alive && (PhoneControlReceiver.resting() || waited && inCall("));
    check("held for a pause, it is not said once Hey buddy is off", wake.contains("if (waited && !alive) return true;"));
    check("words said after a yes are kept with the request, not with the yes", occurrences(service, "keepToo(request, more, mine);") == 2
        && service.contains("request = LiveText.text(atWork, \"heard\");"));
    check("a pause rests for 30 minutes at most, and every end of one ends that", banner.contains("restUntil = now + PhoneControlSession.PAUSE_MS;")
        && occurrences(banner, "restUntil = 0;") == 1 && occurrences(banner, "rested();") == 4
        && lineAt(banner, banner.indexOf("SESSION.goOn(now);"), 1).trim().equals("rested();")
        && lineAt(banner, banner.indexOf("SESSION.liveEnd(sid);"), 1).trim().equals("rested();")
        && lineAt(banner, banner.indexOf("private static void hide() {"), 1).trim().equals("rested();")
        && lineAt(banner, banner.indexOf("SESSION.stopByPerson();"), 1).trim().equals("hide();"));
    check("a backup touch that waited looks for a pause right before it is made", service.contains("BackupTouch.make(LiveModeService.this, calm, ")
        && occurrences(backup, ".dispatchGesture(") == 1
        && lineAt(backup, backup.indexOf(".dispatchGesture("), -1).trim().equals("if (calm != PhoneControlReceiver.pauses()) return 2;"));
    for (String act : new String[]{"line.performContextMenuAction(", "line.commitText("}) {
      check("nothing is typed once a pause began: " + act, occurrences(typing, act) == 1
          && lineAt(typing, typing.indexOf(act), -1).trim().equals("if (calm != PhoneControlReceiver.pauses()) return false;"));
    }
    check("typing goes by the job's own pause count, not one of its own", typing.contains("String text, boolean all, int calm) {")
        && !typing.contains("int calm = ") && occurrences(runner, "PhoneKeyboard.type(") == 5 && occurrences(runner, "job.born)") == 5);
    check("a PIN question goes when they move on, and only a pause keeps its end from clearing the line",
        service.contains("if (!door.isEmpty() && calm == PhoneControlReceiver.pauses()) answered();")
        && lineAt(service, service.indexOf("private String through("), 1).trim().equals("final int calm = PhoneControlReceiver.pauses();"));
    check("a PIN that pays is not kept when a pause fell on it", service.contains("if (calm == PhoneControlReceiver.pauses() && \"done\".equals(made)")
        && lineAt(service, service.indexOf("PROVEN.put(spot, secret);"), -1).trim().equals("synchronized (rests) {"));
    check("a press on a yes, a finished job and a typed PIN stand in the request in hand",
        lineAt(service, service.indexOf("String made = pressIt(press, mine);"), 1).contains("didToo(LivePause.pressed(press, ")
        && occurrences(service, "jobOver(result, mine);") == 2
        && lineAt(service, service.indexOf("String made = PhoneJobRunner.pin("), 1).contains("didToo(LivePause.typed(gate.kind, \"done\".equals(made)), \"done\".equals(made), mine);"));
    check("and what the last job did is put after them", service.contains("LivePause.add(work, now);") && !service.contains("work.put(name, now.get(name))"));
    String rests = service.substring(service.indexOf("private void rest() {"), service.indexOf("private void goOnNow() {"));
    String goesOn = service.substring(service.indexOf("private void goOnNow() {"), service.indexOf("private void begin() {"));
    int cleared = rests.indexOf("unread = false;"), locked = rests.indexOf("synchronized (this) {");
    check("a pause clears unread under the lock that sets it, once no question stands", locked >= 0 && rests.indexOf("asking = false;") < locked
        && cleared > locked && cleared < rests.indexOf("}", locked) && service.contains("private synchronized void overMine("));
    check("a question read out anew after a pause does not count as unread", goesOn.indexOf("unread = false;", goesOn.indexOf("pending = keptPending;")) >= 0
        && goesOn.indexOf("unread = false;", goesOn.indexOf("pending = keptPending;")) < goesOn.indexOf("aloud(keptLine);"));
    String answer = service.substring(service.indexOf("private void answer("), service.indexOf("private void stopWork() {"));
    int lock = answer.lastIndexOf("synchronized (rests) {"), marks = answer.indexOf("unread = asks ? held");
    check("unread is set with its question, after the look for a pause", lock >= 0 && answer.indexOf("if (resting) {", lock) > lock
        && marks > answer.indexOf("if (resting) {", lock) && marks < answer.indexOf("pending = LiveText.map("));
    check("words after a pause are not joined to a yes from before it", service.contains("body.put(\"since\", LivePause.since(piece, restSeq, restAsked));"));
    String restore = banner.substring(banner.indexOf("private static void restore("), banner.indexOf("static void pauseByPerson("));
    check("a paused request stays over after a second restart too", restore.contains("SESSION.lostInPause(sid);") && !restore.contains("remove(")
        && !restore.contains("remember("));
    String icons = read(pkg.resolve("PhoneControlIcons.java")), controls = read(pkg.resolve("LiveControls.java"));
    check("the signs have names and a finger's size", icons.contains("setContentDescription(") && icons.contains("48 *"));
    for (String name : new String[]{"phone_control_pause", "phone_control_go_on", "phone_control_stop"}) {
      check("both windows have " + name, banner.contains("R.string." + name) && controls.contains("R.string." + name));
    }
  }

  /** The line that holds this place, or one so many lines away. */
  private static String lineAt(String text, int at, int away) {
    if (at < 0) return "";
    int line = occurrences(text.substring(0, at), "\n") + away;
    return line < 0 ? "" : text.split("\n", -1)[line];
  }

  /** Every server says elsewhere: each round rules one profile out, so the sending ends (operator, 27 Dec 2026). */
  private static void elsewhereRounds() {
    List<Profile> all = Arrays.asList(signedIn("a"), signedIn("b"), signedIn("c"));
    Set<String> off = new HashSet<String>();
    String at = "a", asked = "";
    for (int round = 0; round <= all.size(); round++) {
      asked += at;
      off.add(at);
      String next = ProfileStore.liveKey(all, at, off);
      if (next.equals(at)) break;
      at = next;
    }
    check("each profile is asked once, and it stops when none is left", asked.equals("abc") && at.equals("c"));
  }

  private static Profile signedIn(String id) {
    return new Profile(id, id, "https://" + id + ".ts.net", "", "", "", "tok", "", "");
  }

  /** Places the model names in its picture, and the page they were on. */
  private static void places() {
    List<String> steps = LiveText.onScreen(Arrays.asList("Touch 180,420: the account Work", "Type the name"), 3f, 3.05f);
    check("a place in the picture becomes one on the screen", steps.equals(Arrays.asList("Touch 540,1281: the account Work", "Type the name")));
    check("a step is shown without its numbers", LiveText.step(steps, 0).equals("Touching the account Work"));
    steps = LiveText.onScreen(Arrays.asList("Drag 20,200 to 300,200: the bar of the video", "x"), 3f, 3.05f);
    check("both ends of a drag are places too", steps.get(0).equals("Drag 60,610 to 900,610: the bar of the video")
        && LiveText.step(steps, 0).equals("Dragging the bar of the video"));
    steps = LiveText.onScreen(Arrays.asList("Long press 20,200: the message Wow", "Tap the thumbs-up"), 3f, 3.05f);
    check("a hold is a place too, and reads as one", steps.get(0).equals("Hold 60,610: the message Wow") && LiveText.step(steps, 0).equals("Holding the message Wow"));
    steps = LiveText.onScreen(Arrays.asList("Double-tap 180,420: the map", "double click at (20, 200): the photo"), 3f, 3.05f);
    check("a double tap is a place too, and reads as one", steps.equals(Arrays.asList("Double-tap 540,1281: the map", "Double-tap 60,610: the photo"))
        && LiveText.step(steps, 0).equals("Double-tapping the map"));
    java.util.regex.Matcher read = PhoneSteps.DOUBLE.matcher(steps.get(0));
    check("the rescaled step is one the phone reads", read.matches() && "540".equals(read.group(1)) && "1281".equals(read.group(2))
        && "the map".equals(read.group(3).trim()));
    check("after a double tap the screen is read at once, as after a touch",
        LiveText.atPlace(Collections.<String, Object>singletonMap("did", Arrays.asList("double tap the map"))));
    String was = "in.org.npci.upiapp\nPay 500\nTo Asha\nBank account\n10:41";
    check("a clock that moved leaves it the same page", LiveText.samePage(was, was.replace("10:41", "10:42")));
    check("another app or another page is not", !LiveText.samePage(was, was.replace("in.org.npci.upiapp", "com.whatsapp"))
        && !LiveText.samePage(was, "in.org.npci.upiapp\nPaid\nShare receipt") && !LiveText.samePage("", was));
  }

  private static final String PAY = "in.org.npci.upiapp", SHOP = "com.example.shop", SYSTEM = "com.android.systemui";

  private static PhoneSteps.Screen page(String... nodes) {
    return PhoneSteps.readScreen("<hierarchy><node class=\"android.widget.FrameLayout\" bounds=\"[0,0][1080,2400]\">"
        + String.join("", nodes) + "</node></hierarchy>");
  }

  private static String at(String kind, String text, String more, int x, int y) {
    return "<node class=\"android.widget." + kind + "\" text=\"" + text + "\" " + more
        + " bounds=\"[" + x + "," + y + "][" + (x + 300) + "," + (y + 100) + "]\" />";
  }

  private static String label(String text) {
    return at("TextView", text, "", 0, 100);
  }

  private static String button(String text, int x, int y) {
    return at("Button", text, "clickable=\"true\"", x, y);
  }

  private static String box(boolean secret, int y) {
    return at("EditText", "", "editable=\"true\" password=\"" + secret + "\"", 0, y);
  }

  /** 1 2 3 / 4 5 6 / 7 8 9 / left 0 right. */
  private static String keys(String left, String right) {
    StringBuilder out = new StringBuilder();
    for (int i = 1; i <= 9; i++) out.append(button("" + i, (i - 1) % 3 * 350, 1000 + (i - 1) / 3 * 150));
    return out + button(left, 0, 1450) + button("0", 350, 1450) + button(right, 700, 1450);
  }

  /**
   * On 18 Dec 2026 live mode pressed "Use PIN", and the page that came up was thrown away unread, since a password
   * box was on it. The pages below are Android 15's own and the kinds that payment apps show.
   */
  private static void pins() {
    LivePin own = LivePin.on(page(label("Enter your PIN to continue"), box(true, 900)), SYSTEM);
    check("the page behind Use PIN is seen", own != null && own.boxes.size() == 1 && own.kind.equals("pin"));
    check("a password for some site does not go in there", own != null && own.takes("2468") && !own.takes("mango7"));
    check("and it says what it wants", own != null && own.line(true).equals("It wants your PIN. Say it, or type it.")
        && own.line(false).equals("Type your PIN, and I'll go on by myself."));
    LivePin finger = LivePin.on(page(label("Unlock BHIM"), button("Use PIN", 0, 2200)), SYSTEM);
    check("the fingerprint prompt is seen, with the way to the PIN", finger != null && finger.instead != null
        && finger.instead.name.equals("Use PIN") && finger.line(true).equals("Touch the fingerprint sensor, or say your PIN."));
    check("the finger and the PIN box behind it are not the same question", finger != null && !finger.like(own) && finger.like(finger));
    check("the phone's own lock wants the phone's PIN, whatever app it opens", LivePin.on(page(label("Unlock BHIM UPI"),
        button("Use PIN", 0, 2200)), SYSTEM).kind.equals("pin"));
    LivePin drawn = LivePin.on(page(label("Touch the fingerprint sensor"), button("Use pattern", 0, 2200)), SYSTEM);
    check("a pattern cannot be said", drawn != null && drawn.instead == null && !drawn.takes("2468")
        && drawn.line(true).equals("Touch the fingerprint sensor, and I'll go on."));
    check("a Use PIN in some app is only a button", LivePin.on(page(label("Unlock"), button("Use PIN", 0, 2200)), SHOP) == null);

    PhoneSteps.Screen pad = page(label("Enter 4-digit UPI PIN"), keys("", ""));
    LivePin upi = LivePin.on(pad, PAY);
    check("a page with its own number keys is seen, and that its PIN moves money", upi != null && upi.kind.equals("upi") && upi.keys != null
        && upi.keys[7].name.equals("7") && upi.takes("1357") && !upi.takes("mango7"));
    PhoneSteps.Item tick = upi == null ? null : upi.button(pad);
    check("its tick without a name is right of the 0", tick != null && tick.box[0] == 700 && tick.box[1] == 1450);
    PhoneSteps.Screen wipes = page(label("Enter 4-digit UPI PIN"), keys("", "Delete"));
    check("a key that deletes is no tick", LivePin.on(wipes, PAY).button(wipes) == null);
    PhoneSteps.Screen named = page(label("Enter 4-digit UPI PIN"), keys("", ""), button("Submit", 0, 2000));
    check("a button with a name comes first", LivePin.on(named, PAY).button(named).name.equals("Submit"));
    check("a phone dial is no PIN page", LivePin.on(page(label("Call"), keys("*", "#")), SHOP) == null);

    String[] digits = new String[4];
    for (int i = 0; i < 4; i++) digits[i] = box(true, 300 + 200 * i);
    LivePin four = LivePin.on(page(label("Enter MPIN"), String.join("", digits)), SHOP);
    check("a box for each digit takes just that many", four != null && four.takes("1234") && !four.takes("123456"));
    check("the MPIN of a bank is not the phone's PIN", four.kind.equals("upi") && four.line(true).equals("It wants your MPIN. Say it, or type it."));
    LivePin sms = LivePin.on(page(label("Enter the OTP sent to your phone"), box(true, 300)), SHOP);
    check("a one-time code is neither", sms != null && sms.kind.equals("code") && sms.line(false).equals("Type the code, and I'll go on by myself."));
    check("a form to sign in with a name is filled in by Jev", LivePin.on(page(label("Sign in"), box(false, 300), box(true, 500)), SHOP) == null);
    LivePin word = LivePin.on(page(label("Enter your password"), box(true, 300)), SHOP);
    check("a password alone is asked for as one", word != null && word.kind.equals("password") && word.takes("mango7")
        && word.line(true).startsWith("It wants your password. Type it, or say"));
    check("no PIN, no door", LivePin.on(page(label("Send money"), button("Meera", 0, 300)), PAY) == null && LivePin.on(null, PAY) == null);

    PhoneSteps.Screen blank = page(at("FrameLayout", "", "", 0, 0));
    check("a payment app that shows nothing may be at its PIN page", LivePin.unseen(blank, PAY, "me").unseen
        && LivePin.unseen(null, PAY, "me").line(true).startsWith("I can't see this page."));
    check("any other app is not, and nor is one with words", LivePin.unseen(blank, SHOP, "me") == null
        && LivePin.unseen(blank, PAY, PAY) == null && LivePin.unseen(page(label("Send money")), PAY, "me") == null);
    check("a wrong one is noticed", LivePin.refused(page(label("Incorrect PIN. 2 attempts left"))) && !LivePin.refused(page(label("Enter UPI PIN"))));

    Map<String, Object> job = new LinkedHashMap<String, Object>();
    job.put("goal", "pay");
    job.put("steps", Arrays.asList("a", "b", "c"));
    check("after the PIN the steps left over go on", LiveText.rest(job, 1).get("steps").equals(Arrays.asList("b", "c"))
        && "pay".equals(LiveText.rest(job, 9).get("goal")) && LiveText.list(LiveText.rest(job, 9), "steps").isEmpty());
  }

  private static String tag(String manifest, String name) {
    int at = manifest.indexOf("\"" + name + "\"");
    return at < 0 ? "" : manifest.substring(at, manifest.indexOf('>', at));
  }

  private static int occurrences(String haystack, String needle) {
    int count = 0;
    for (int at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length())) count++;
    return count;
  }

  private static String read(Path p) throws Exception {
    return Files.isRegularFile(p) ? new String(Files.readAllBytes(p), StandardCharsets.UTF_8) : "";
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }
}
