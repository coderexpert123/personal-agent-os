package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Where the phone wants a finger, a PIN or a password before it goes on (live voice control). On
 * 18 Dec 2026 live mode pressed "Use PIN", the box came up, and its own rule threw that screen away
 * unread. This class only finds such a place. LiveModeService waits there until the person is through,
 * and with full access types what they said for it (PhoneJobRunner.pin). No Android types: LiveModeTest runs it.
 */
final class LivePin {

  /** Why a job stopped there, word for word: its other steps go on once the way is clear. */
  static final String WHY = "a PIN or a finger is asked for";

  private static final String SYSTEM = "com.android.systemui", SETTINGS = "com.android.settings";
  private static final Pattern PIN = word("pin|pass ?code");
  private static final Pattern MPIN = word("m-?pin");
  private static final Pattern PASSWORD = word("pass ?word");
  private static final Pattern CODE = word("otp|one[- ]time (?:password|code)|(?:verification|security) code|cvv");
  private static final Pattern UPI = word("upi");
  private static final Pattern FINGER = word("finger(?:print)?|face|sensor");
  private static final Pattern INSTEAD = Pattern.compile(
      "^use (?:your )?(?:(?:device|phone|screen|screen lock|lock screen) )?(pin|pattern|pass ?word|pass ?code|screen lock)$",
      Pattern.CASE_INSENSITIVE);
  private static final Pattern KEY = Pattern.compile("^(\\d)(?!\\d)\\D{0,24}$");
  private static final Pattern GO = Pattern.compile("^(?:ok(?:ay)?|done|submit|confirm|enter|next|continue|proceed|verify|"
      + "unlock|go|log ?in|sign ?in|tick|\u2713|\u2714|\u2192)$", Pattern.CASE_INSENSITIVE);
  private static final Pattern DELETES = word("delete|clear|erase|back ?space|back|remove");
  private static final Pattern REFUSED = word("wrong|incorrect|invalid|not correct|(?:does ?n.t|not) match|try again|too many");
  /** The phone's own prompt has a title, a button or two and little else; its notifications have many more. */
  private static final int PROMPT_ITEMS = 4;

  /** The box to type into, or one for each digit. Empty for the fingerprint prompt and a page with its own keys. */
  final List<PhoneSteps.Item> boxes = new ArrayList<PhoneSteps.Item>();
  /** The page's own keys 0 to 9; null when the keyboard types. */
  PhoneSteps.Item[] keys;
  /** "Use PIN", under the fingerprint prompt. */
  PhoneSteps.Item instead;
  /**
   * What it wants: "pin" (the phone's own, or any), "upi" (the one that moves money), "password" or "code". Only
   * what was said for that kind is typed there: a wrong try on the phone's lock or a payment counts against the person.
   */
  String kind = "pin";
  /** What the page calls it. */
  private String called = "PIN";
  /** A bank or payment page that shows other apps nothing. */
  boolean unseen;
  /** The app that asks: the phone's own PIN opens every app that asks for it through the phone. */
  String front = "";

  private LivePin() {}

  private static Pattern word(String words) {
    return Pattern.compile("\\b(?:" + words + ")\\b", Pattern.CASE_INSENSITIVE);
  }

  /** What this screen of the app in front asks for; null when it asks for nothing of the kind. */
  static LivePin on(PhoneSteps.Screen screen, String front) {
    if (screen == null) return null;
    LivePin gate = new LivePin();
    gate.front = front;
    String words = screen.outline.replace("(password field)", "");
    boolean upi = UPI.matcher(words).find(), mpin = MPIN.matcher(words).find();
    boolean pin = mpin || PIN.matcher(words).find();
    // The phone's own lock names the app it opens, and that name may have UPI in it.
    if ((upi || mpin) && !SYSTEM.equals(front) && !SETTINGS.equals(front)) gate.wants("upi", upi ? "UPI PIN" : "MPIN");
    else if (!pin && CODE.matcher(words).find()) gate.wants("code", "code");
    else if (!pin && PASSWORD.matcher(words).find()) gate.wants("password", "password");
    boolean form = false;
    for (PhoneSteps.Item item : screen.items) {
      if (item.password) gate.boxes.add(item);
      else if (item.field) form = true;
    }
    int boxes = gate.boxes.size();
    // A name and a password, or a new PIN twice, is a form to fill in, not a door.
    if (!form && (boxes == 1 || (boxes >= 4 && boxes <= 8))) return gate;
    if (form || boxes > 0) return null;
    if (pin) gate.keys = keys(screen);
    if (gate.keys != null) return gate;
    if (!SYSTEM.equals(front)) return null;
    boolean prompt = screen.items.size() <= PROMPT_ITEMS && FINGER.matcher(screen.outline).find();
    for (PhoneSteps.Item item : screen.items) {
      Matcher way = INSTEAD.matcher(item.name.trim());
      if (!way.matches()) continue;
      prompt = true;
      // A pattern is drawn, not typed.
      if (!"pattern".equalsIgnoreCase(way.group(1))) gate.instead = item;
    }
    return prompt ? gate : null;
  }

  private void wants(String what, String name) {
    kind = what;
    called = name;
  }

  /** A page of a bank or payment app without a word on it: such apps may hide their PIN page from others. */
  static LivePin unseen(PhoneSteps.Screen screen, String front, String own) {
    if (!BubbleDenylist.isDenied(front) || SYSTEM.equals(front) || own.equals(front)) return null;
    if (screen != null && screen.outline.contains("\"")) return null;
    LivePin gate = new LivePin();
    gate.unseen = true;
    return gate;
  }

  /** The ten number keys; null when the screen has not exactly one of each. */
  private static PhoneSteps.Item[] keys(PhoneSteps.Screen screen) {
    PhoneSteps.Item[] keys = new PhoneSteps.Item[10];
    int found = 0;
    for (PhoneSteps.Item item : screen.items) {
      Matcher key = KEY.matcher(item.name.trim());
      if (!key.matches()) continue;
      int number = key.group(1).charAt(0) - '0';
      if (keys[number] != null) return null;
      keys[number] = item;
      found++;
    }
    return found == 10 ? keys : null;
  }

  /** It can be typed here, as far as can be told. */
  boolean takes(String value) {
    if (value == null || unseen || (boxes.isEmpty() && keys == null && instead == null)) return false;
    if (boxes.size() > 1) return value.length() == boxes.size();
    if ("password".equals(kind)) return !value.isEmpty() && keys == null;
    return value.matches("code".equals(kind) ? "\\d{3,10}" : "\\d{4,16}");
  }

  /** The same question is still being asked. */
  boolean like(LivePin other) {
    return other != null && kind.equals(other.kind) && (keys == null) == (other.keys == null)
        && boxes.isEmpty() == other.boxes.isEmpty() && unseen == other.unseen;
  }

  static boolean refused(PhoneSteps.Screen screen) {
    return screen != null && REFUSED.matcher(screen.outline).find();
  }

  /** The button that hands it in, where the page waits for one; null when there is none. */
  PhoneSteps.Item button(PhoneSteps.Screen screen) {
    for (PhoneSteps.Item item : screen.items) if (GO.matcher(item.name.trim()).matches()) return item;
    if (keys == null) return null;
    // A tick without a label stands right of the 0, where the key on the left deletes.
    int[] zero = keys[0].box;
    PhoneSteps.Item left = null, right = null;
    for (PhoneSteps.Item item : screen.items) {
      int middle = (item.box[1] + item.box[3]) / 2;
      if (middle < zero[1] || middle > zero[3]) continue;
      if (item.box[0] >= zero[2]) right = item;
      else if (item.box[2] <= zero[0]) left = item;
    }
    return left != null && right != null && !DELETES.matcher(right.name).find() ? right : null;
  }

  /** What the person reads while it waits. says: what they say is typed for them. */
  String line(boolean says) {
    if (unseen) return "I can't see this page. If it wants your PIN, type it, and I'll go on by myself.";
    if (boxes.isEmpty() && keys == null) {
      return says && instead != null && "pin".equals(kind) ? "Touch the fingerprint sensor, or say your PIN." : "Touch the fingerprint sensor, and I'll go on.";
    }
    String what = ("code".equals(kind) ? "the " : "your ") + called;
    if (!says) return "Type " + what + ", and I'll go on by myself.";
    // A word on its own could be anything; a number is not.
    return "It wants " + what + ("password".equals(kind) ? ". Type it, or say \u201cmy password is\u201d and then the password." : ". Say it, or type it.");
  }
}