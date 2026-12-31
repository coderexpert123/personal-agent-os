package com.personalagentos.voiceinbox;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The wall of quick hands: HandsChannel and HandsRules over real readings (PhoneSteps.readScreen). What must not happen: a final press
 * without a yes; one yes used twice; a yes for one page used on another; a press on what has taken the label's place;
 * Enter doing what a button would be asked about.
 */
public final class HandsRulesTest {

  private static int failures = 0;
  private static int checks = 0;
  private static final String APP = "Shop";

  public static void main(String[] args) {
    reading();
    presses();
    enter();
    typing();
    drags();
    places();
    selected();
    tackedOn();
    sameName();
    words();
    keys();
    parts();
    lineEnds();
    doublePress();
    longQuestion();
    judgedNames();
    freshReading();
    fullScreen();
    finalNames();
    lyingThere();
    typable();
    wholeNames();
    eitherServer();
    onTop();
    keyMarks();
    keyboardWords();
    longScreen();
    held();
    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  /** The server shortens for the model, so a long screen goes whole. */
  private static void longScreen() {
    for (int count : new int[]{30, 90}) {
      StringBuilder nodes = new StringBuilder();
      for (int i = 0; i < count; i++) {
        nodes.append("<node class=\"android.widget.TextView\" text=\"").append(new String(new char[900]).replace('\0', '\u0b85'))
            .append("\" bounds=\"[0,").append(i).append("][400,").append(i + 1).append("]\"/>");
      }
      String outline = (String) data(one(screen(nodes.toString()), op("elements", entry())), "outline");
      check(count + " paragraphs", count == 30 ? outline.length() > 27_000 && !outline.endsWith("(more: scroll or seek)")
          : outline.length() > 59_000 && outline.length() < 60_100 && outline.endsWith("(more: scroll or seek)"));
    }
  }

  private static void reading() {
    String xml = screen(button("Book now", 0, 0, 400, 100, " enabled=\"false\"")
        + "<node class=\"android.widget.FrameLayout\" clickable=\"true\" enabled=\"false\" bounds=\"[0,200][400,300]\">"
        + button("Reserve", 0, 200, 400, 300, "") + "</node>");
    PhoneSteps.Screen usual = PhoneSteps.readScreen(xml);
    check("a disabled button is no item of a job", usual.items.size() == 1 && usual.items.get(0).name.equals("Reserve"));
    PhoneSteps.Screen all = PhoneSteps.readScreen(xml, true);
    check("a whole reading has it, as disabled", all.items.size() == 2 && all.items.get(0).disabled && !all.items.get(1).disabled
        && all.items.get(0).said[0].equals("Book now")
        && all.outline.contains("\"Book now\" (disabled)"));
    check("a disabled one is not pressed", "Book now is disabled".equals(
        one(xml, press(10, 10, "Book now", names("Book now"))).get("why")));
    String field = screen("<node class=\"android.widget.EditText\" editable=\"true\" focused=\"true\" text=\"SAVE10\""
        + " hint=\"Promo code\" bounds=\"[0,0][400,100]\"></node>");
    PhoneSteps.Item box = PhoneSteps.readScreen(field, true).items.get(0);
    check("a field is called by its label, never by what is in it",
        HandsRules.name(box).equals("Promo code") && HandsRules.value(box).equals("SAVE10") && box.focused);
    PhoneSteps.Item list = items("<node class=\"android.widget.Spinner\" clickable=\"true\" text=\"Town\" content-desc=\"Pune\""
        + " bounds=\"[0,0][400,100]\"></node>").get(0);
    check("a list by its text, with its choice as the value",
        HandsRules.name(list).equals("Town") && HandsRules.value(list).equals("Pune"));
    check("a slider known by its description alone is judged by it", "final".equals(kind(one(screen(
        "<node class=\"android.widget.SeekBar\" clickable=\"true\" content-desc=\"Slide to pay\" bounds=\"[0,0][400,100]\"></node>"),
        press(10, 10, "", names(""))))));
  }

  private static void presses() {
    StringBuilder many = new StringBuilder();
    for (int i = 0; i < 129; i++) many.append(button("Row " + i, 0, i * 10, 400, i * 10 + 10, ""));
    many.append(button("Pay", 0, 1290, 400, 1300, ""));
    Map<String, Object> v = one(screen(many.toString()), press(200, 1295, "", names("Pay")));
    check("the 130th thing is judged too", "final".equals(kind(v)) && "Pay".equals(refused(v, "button"))
        && number(refused(v, "x")) == 200 && number(refused(v, "y")) == 1295);

    String shop = screen(button("Book now", 0, 0, 400, 100, "") + button("Details", 0, 200, 400, 300, ""));
    Map<String, Object> book = press(10, 10, "Book now", names("Book now"));
    Bench bench = new Bench(shop, yes(1, "BOOK  Now", "Reserve"));
    v = bench.run(book, book, press(10, 210, "", names("Details")), press(900, 900, "", names()));
    check("a yes presses it once", ok(bench.answers.get(0)) && data(bench.answers.get(0), "spent") == Boolean.TRUE
        && "Book now".equals(data(bench.answers.get(0), "label")));
    check("and not twice", "spent".equals(kind(bench.answers.get(1))));
    check("what is not final needs no yes", ok(bench.answers.get(2)) && data(bench.answers.get(2), "spent") == null);
    check("an empty place is no item", ok(v) && "".equals(data(v, "label")));
    check("a yes holds for its own app only", "final".equals(kind(
        new Bench(shop, yes(1, "Book now")).at("Other").run(book))));
    check("only whole labels count", "final".equals(kind(new Bench(shop, yes(1, "Book")).run(book))));
    bench = new Bench(shop, none());
    bench.run(freed(book, entry("label", "Book now", "app", APP)), book);
    check("free needs no yes and uses none", ok(bench.answers.get(0)) && data(bench.answers.get(0), "spent") == null);
    check("and holds for that operation alone", "final".equals(kind(bench.answers.get(1))));
    check("free in one app is not free in another", "final".equals(kind(one(shop,
        freed(book, entry("label", "Book now", "app", "Other"))))));

    v = new Bench(screen(button("Delete", 0, 0, 400, 100, "")), yes(1, "Book now")).run(book);
    check("another button in its place is not pressed", "Book now is no longer there".equals(v.get("why")));
    // A final button lies over the one asked for, the same size.
    v = one(screen(button("Menu", 0, 0, 400, 100, "") + button("Delete", 0, 0, 400, 100, "")),
        press(10, 10, "Menu", names("Menu", "Delete")));
    check("a final button over the place is judged", "Delete".equals(refused(v, "button")));
    bench = new Bench(screen(button("Send", 0, 0, 400, 100, "") + button("Delete", 0, 0, 400, 100, "")
        + button("Send", 0, 500, 400, 600, "")), yes(1, "Send"));
    bench.run(press(10, 10, "", names("Send", "Delete")), press(10, 510, "", names("Send")));
    check("one of two is not enough", !ok(bench.answers.get(0)));
    check("and nothing was used up", data(bench.answers.get(1), "spent") == Boolean.TRUE);
    bench = new Bench(screen(button("Delete", 0, 0, 400, 100, "")), yes(1, "Delete"));
    bench.starts.add(start(APP, yes(1, "Send")));
    check("a new run's lists replace the old", "final".equals(kind(bench.run(press(10, 10, "", names("Delete"))))));
  }

  /** The time of a hold reaches the phone's long press; 0 says the usual time. */
  private static void held() {
    String shop = screen(button("Details", 0, 0, 400, 100, ""));
    Object[][] cases = {{600, 600}, {null, 0}, {10, 50}, {9000, 3000}};
    for (Object[] one : cases) {
      Bench bench = new Bench(shop, none());
      bench.run(one[0] == null ? press(900, 900, "", names(), "long", true)
          : press(900, 900, "", names(), "long", true, "held", one[0]));
      check("held " + one[0] + " reaches longPress as " + one[1], bench.moves.equals(Arrays.asList("long 900 900 " + one[1])));
    }
  }

  private static void enter() {
    Map<String, Object> enter = on(key("enter", names("Delete")), "Button", "Delete");
    check("Enter with the focus on Delete is refused", "Delete".equals(refused(one(screen(
        button("Delete", 0, 0, 400, 100, " focused=\"true\"")), enter), "button")));
    check("on a harmless button it goes", ok(one(screen(button("Next", 0, 0, 400, 100, " focused=\"true\"")),
        on(key("enter", names("Next")), "Button", "Next"))));
    String search = screen(field("Search", 0, 0, 400, 100, " focused=\"true\""));
    Map<String, Object> at = on(key("enter", null), "TextInput", "Search");
    Map<String, Object> v = one(search, at);
    check("Enter in a field needs an entry", "enter".equals(refused(v, "key"))
        && "Enter in \"Search\"".equals(refused(v, "button")));
    Bench bench = new Bench(search, list(entry("key", "enter", "in", "Search", "times", 1)));
    bench.run(at, at);
    check("a yes for Enter in that field, once", data(bench.answers.get(0), "spent") == Boolean.TRUE
        && "spent".equals(kind(bench.answers.get(1))));
    Map<String, Object> free = entry("key", "enter", "in", "Search", "app", APP);
    check("a free field takes Enter", ok(one(search, freed(at, free))));
    check("free Enter is no free press", !ok(one(screen(button("Send", 0, 0, 9, 9, "")),
        freed(press(1, 1, "", names("Send")), free))));
  }

  private static void typing() {
    String xml = screen(field("Note", 0, 0, 400, 300, "") + button("Go", 0, 600, 100, 700, ""));
    Bench bench = new Bench(xml, none());
    bench.run(type(10, 10, "a", names("Note")), type(10, 610, "x", names("Go")));
    check("text goes into the field at the place", ok(bench.answers.get(0)) && bench.moves.contains("type a"));
    check("a button is no field", "that is no text field".equals(bench.answers.get(1).get("why")));
    check("without a place or a focus there is no field", "that is no text field".equals(one(xml,
        type(null, null, "x", null)).get("why")));
  }

  private static void drags() {
    String xml = screen(button("Card", 0, 0, 100, 100, "") + button("Delete", 0, 500, 400, 600, "")
        + "<node class=\"android.widget.SeekBar\" clickable=\"true\" text=\"Pay\" bounds=\"[0,800][400,900]\"></node>");
    List<Object> all = names("Card", "Delete", "Pay");
    check("a drag onto Delete is a press on it", "final".equals(kind(one(xml, drag(10, 10, 10, 550, all)))));
    check("a slider that pays is judged where the drag begins", "final".equals(kind(one(xml, drag(10, 850, 390, 700, all)))));
    check("a harmless drag goes", ok(one(xml, drag(10, 10, 10, 300, all))));
  }

  private static void places() {
    List<PhoneSteps.Item> chrome = items("<node class=\"android.widget.EditText\" resource-id=\"com.android.chrome:id/url_bar\""
        + " editable=\"true\" text=\"www.Tickets.example/show?x=1\" bounds=\"[0,0][1000,150]\"></node>");
    check("a browser's page is its host", "tickets.example".equals(HandsRules.app("com.android.chrome", "Chrome", chrome, 2000)));
    check("with its port", "127.0.0.1:8123".equals(HandsRules.host("http://127.0.0.1:8123/a")));
    check("a file or a search is no host", HandsRules.host("file:///a/b.html") == null && HandsRules.host("two seats") == null);
    check("another app is its label", "Notes".equals(HandsRules.app("com.example.notes", "Notes", chrome, 2000)));
    List<PhoneSteps.Item> page = items("<node class=\"android.widget.EditText\" editable=\"true\" text=\"other.example\""
        + " bounds=\"[0,0][1000,150]\"></node>");
    check("a page's own field does not name Chrome's page", "Chrome".equals(HandsRules.app("com.android.chrome", "Chrome", page, 2000)));
    check("another browser's top field does", "other.example".equals(HandsRules.app("org.mozilla.firefox", "Firefox", page, 2000)));
  }

  // --- The findings of the wall's review --------------------------------------------------

  private static final String KEYS = "the phone's only keys are enter, and escape, which goes back; text goes in with type";

  /** A part of the screen as a picture: what is clipped, refused and reported (31 Dec 2026). */
  private static void parts() {
    check("part inside", part(100, 200, 300, 400, 100, 200, 300, 400));
    check("part over the left and top edge", part(-50, -20, 300, 400, 0, 0, 250, 380));
    check("part over the right and bottom edge", part(900, 1900, 300, 400, 900, 1900, 100, 100));
    check("part larger than the screen", part(-10, -10, 5000, 5000, 0, 0, 1000, 2000));
    check("huge numbers do not wrap round", part(10, 10, 9e18, 9e18, 10, 10, 990, 1990));
    double[][] none = {{100, 100, 0, 50}, {100, 100, 50, 0}, {100, 100, -5, 50}, {100, 100, 50, -5}, {1000, 0, 10, 10},
        {0, 2000, 10, 10}, {-20, 0, 20, 10}, {0, -20, 10, 20}};
    for (double[] b : none) check("no part: " + Arrays.toString(b), HandsRules.part(box(b[0], b[1], b[2], b[3]), 1000, 2000) == null);
    check("no part: not a box", HandsRules.part("all", 1000, 2000) == null && HandsRules.part(entry("left", 1, "top", 1, "w", 5), 1000, 2000) == null
        && HandsRules.part(entry("left", "1", "top", 1, "w", 5, "h", 5), 1000, 2000) == null);
    check("a part is never made larger", HandsRules.scale(800, 100, 60) == 1f && HandsRules.scale(800, 1600, 400) == 0.5f);

    Bench bench = new Bench(screen(button("Go", 0, 0, 100, 100, "")), none());
    bench.run(op("picture", entry("longest", 800)));
    Map<String, Object> whole = map(bench.answers.get(0).get("data"));
    check("a picture without a box is of the whole screen", bench.asked == null && whole != null && at(whole, 0, 0, 1000, 2000)
        && !whole.containsKey("wide") && !whole.containsKey("high"));
    check("a wide part is framed to the least height", Arrays.equals(HandsRules.framed(764, 184, 800), new int[]{800, 193, 800, 320}));
    check("a small part is enlarged", Arrays.equals(HandsRules.framed(214, 214, 800), new int[]{320, 320, 320, 320}));
    check("a part large enough stays as it is", Arrays.equals(HandsRules.framed(378, 378, 800), new int[]{378, 378, 378, 378}));
    check("a part too long is made smaller as before", Arrays.equals(HandsRules.framed(1080, 2400, 800), new int[]{360, 800, 360, 800}));
    check("a strip is made smaller and framed", Arrays.equals(HandsRules.framed(2000, 100, 800), new int[]{800, 40, 800, 320}));
    check("a tall strip is framed at the sides", Arrays.equals(HandsRules.framed(100, 2000, 800), new int[]{40, 800, 320, 800}));
    bench = new Bench(screen(button("Go", 0, 0, 100, 100, "")), none());
    Map<String, Object> cut = bench.run(op("picture", entry("box", box(900, 100, 300, 50))));
    check("a box is clipped, taken and reported", ok(cut) && Arrays.equals(bench.asked, new int[]{900, 100, 100, 50})
        && at(map(cut.get("data")), 900, 100, 100, 50));
    Map<String, Object> part = map(cut.get("data"));
    check("the size of the picture given is reported with a box", ((Number) part.get("wide")).intValue() == 640
        && ((Number) part.get("high")).intValue() == 320);
    bench = new Bench(screen(button("Go", 0, 0, 100, 100, "")), none());
    Map<String, Object> outside = bench.run(op("picture", entry("box", box(1200, 0, 50, 50))));
    check("a box outside is refused, and no picture is taken",
        !ok(outside) && "no such part of the screen".equals(outside.get("why")) && bench.pictures == 0);
  }

  private static Map<String, Object> box(double left, double top, double w, double h) {
    return entry("left", left, "top", top, "w", w, "h", h);
  }

  private static boolean part(double left, double top, double w, double h, int... wanted) {
    return Arrays.equals(HandsRules.part(box(left, top, w, h), 1000, 2000), wanted);
  }

  private static boolean at(Map<String, Object> data, int... wanted) {
    String[] names = {"left", "top", "w", "h"};
    for (int i = 0; i < names.length; i++) if (((Number) data.get(names[i])).intValue() != wanted[i]) return false;
    return true;
  }

  private static void keys() {
    String xml = screen(button("Delete", 0, 0, 400, 100, " focused=\"true\""));
    for (String combo : new String[]{"ctrl+m", "ctrl+J", "shift+ctrl+j", "shift+enter"}) {
      check("1: " + combo + " is Enter", "final".equals(kind(one(xml, on(key(combo, names("Delete")), "Button", "Delete")))));
    }
    for (String other : new String[]{" Enter ", "Enter", "enter\n", "\n", "tab", "space", "cmd+enter", "back"}) {
      Bench bench = new Bench(xml, yes(5, "Delete"));
      Map<String, Object> v = bench.run(key(other, names("Delete")));
      check("1: no such key: " + other.trim(), KEYS.equals(v.get("why")) && bench.moves.isEmpty());
    }
    Bench bench = new Bench(xml, none());
    bench.run(mark(key("escape", null), "nav"), mark(key("home", null), "nav"));
    check("1: escape is back, and a phone has no Home key", bench.moves.equals(Arrays.asList("key back"))
        && KEYS.equals(bench.answers.get(1).get("why")));
  }

  private static void lineEnds() {
    // A tall box in an app that is no chat.
    String xml = screen(field("Note", 0, 0, 400, 300, " focused=\"true\""));
    for (String end : new String[]{"\n", "\r", "\r\n"}) {
      Bench bench = new Bench(xml, list(entry("key", "enter", "in", "Note", "times", 1)));
      Map<String, Object> v = bench.run(type(null, null, "a" + end + "b", null));
      check("2: a line end that is not free is not typed", "a line end may send it here: type it without".equals(v.get("why"))
          && bench.moves.isEmpty());
    }
    Bench bench = new Bench(xml, none());
    bench.run(freed(type(null, null, "a\r\nb\rc\u0000\u000b\u0085\u2028\u2029\td", null),
        entry("key", "enter", "in", "Note", "app", APP)));
    check("2: free: one kind of line end, no other control character", bench.moves.equals(Arrays.asList("type a\nb\nc\td")));
  }

  private static void doublePress() {
    String xml = screen(button("Delete", 0, 0, 400, 100, "") + button("Map", 0, 200, 400, 300, ""));
    Map<String, Object> twice = press(10, 10, "Delete", names("Delete"), "times", 2);
    Bench bench = new Bench(xml, yes(5, "Delete"));
    Map<String, Object> v = bench.run(twice);
    check("3: a yes is no double press", "a button like this is pressed once, not twice".equals(v.get("why"))
        && bench.moves.isEmpty());
    bench = new Bench(xml, none());
    bench.run(freed(twice, entry("label", "Delete", "app", APP)), press(10, 210, "Map", names("Map"), "times", 2));
    check("3: a free one and a harmless one are", bench.moves.size() == 2 && bench.moves.get(0).startsWith("double")
        && bench.moves.get(1).startsWith("double"));
  }

  private static void longQuestion() {
    StringBuilder say = new StringBuilder("Shall I press these by myself: ");
    while (say.length() < 300) say.append("one more thing, ");
    say.append("Delete account?");
    check("6: a question is whole", LiveText.shown(say.toString(), true).equals(say.toString()));
    check("6: another line is still short", LiveText.shown(say.toString(), false).length() <= LiveText.MOST);
  }

  private static void judgedNames() {
    String xml = screen(button("Delete", 0, 0, 400, 100, "") + button("Archive", 0, 200, 400, 300, "")
        + field("Note", 0, 400, 400, 500, ""));
    Bench bench = new Bench(xml, yes(1, "Delete"));
    Map<String, Object> delete = press(10, 10, "", names("Delete"));
    bench.run(press(10, 10, "", names("Archive")), press(10, 10, "", null), delete);
    check("7: a name the server has not judged: moved, nothing pressed", moved(bench.answers.get(0))
        && "\"Delete\" is there now".equals(bench.answers.get(0).get("why")) && moved(bench.answers.get(1)));
    check("7: and no yes is used", data(bench.answers.get(2), "spent") == Boolean.TRUE && bench.moves.size() == 1);
    check("7: a drag judges both ends", moved(one(xml, drag(10, 210, 10, 10, names("Archive")))));
    check("7: a click into a field is judged", moved(one(xml, type(10, 410, "a", names()))));

    String focused = screen(button("Archive", 0, 0, 400, 100, " focused=\"true\""));
    check("8: Enter on a button needs its name", moved(one(focused, on(key("enter", names()), "Button", "Archive"))));
    check("8: and takes it", ok(one(focused, on(key("enter", names("Archive")), "Button", "Archive"))));
    String bare = screen(button("Archive", 0, 0, 400, 100, ""));
    Bench blind = new Bench(bare, none());
    blind.run(key("enter", null), unfocused(key("enter", null)));
    check("8: with nothing focused Enter needs the server's word", !ok(blind.answers.get(0))
        && "this key was not cleared".equals(blind.answers.get(0).get("why"))
        && ok(blind.answers.get(1)) && blind.moves.equals(Arrays.asList("key enter")));

    // It has the keys and takes no press, so it is no item.
    String outside = screen(button("Archive", 0, 0, 400, 100, "")
        + "<node class=\"android.view.View\" focused=\"true\" text=\"Pay now\" bounds=\"[0,200][400,300]\"></node>");
    Map<String, Object> focus = map(data(one(outside, op("elements", entry())), "focus"));
    check("11: focus outside the list is told", focus != null && "Pay now".equals(focus.get("name")));
    check("11: and judged by its own name", "final".equals(
        kind(one(outside, on(key("enter", names("Pay now")), "Group", "Pay now")))));
    check("11: and moved when the server judged another",
        moved(one(outside, on(key("enter", names("Archive")), "Group", "Pay now"))));
    check("11: and goes when it is cleared by that name", ok(one(outside,
        freed(on(key("enter", names("Pay now")), "Group", "Pay now"), entry("label", "Pay now", "app", APP)))));
    // Scrolled out of sight: in no read, and still where Enter goes.
    Bench hidden = new Bench(bare, none());
    hidden.keys = new Object[]{"Button", "Pay now", false, false};
    check("11: what only the phone knows has the keys is judged", "final".equals(
        kind(hidden.run(on(key("enter", names("Pay now")), "Button", "Pay now")))) && hidden.moves.isEmpty());
    hidden = new Bench(bare, none());
    hidden.keys = new Object[]{"EditText", "", true, true};
    hidden.messages(unfocused(key("enter", null)));
    check("11: a password box out of sight ends the job", hidden.answers.isEmpty() && hidden.moves.isEmpty()
        && "a password box is on the screen".equals(hidden.ended.get("why")));
    String wrapped = screen("<node class=\"android.widget.FrameLayout\" clickable=\"true\" focused=\"true\" bounds=\"[0,0][400,100]\">"
        + button("Delete", 0, 0, 400, 100, "") + "</node>");
    check("11: the keys of a wrapper are its button's", "final".equals(kind(one(wrapped, on(key("enter", names("Delete")), "Button", "Delete")))));
  }

  private static void freshReading() {
    Bench bench = new Bench(screen(button("Archive", 0, 0, 400, 100, "")), yes(1, "Delete"));
    bench.then = screen(button("Delete", 0, 0, 400, 100, ""));
    bench.run(op("elements", entry()), press(10, 10, "", names("Archive")));
    check("12: a press is judged on a reading of its own", moved(bench.answers.get(1)) && bench.moves.isEmpty());
  }

  private static void fullScreen() {
    StringBuilder rows = new StringBuilder();
    for (int i = 0; i < 401; i++) rows.append(button("Row " + i, 0, i * 2, 400, i * 2 + 2, ""));
    String xml = screen(rows.toString());
    Bench bench = new Bench(xml, none());
    bench.run(op("elements", entry()), press(10, 1, "", names("Row 0")));
    check("13: more than the list holds: full", data(bench.answers.get(0), "full") == Boolean.TRUE
        && ((List<?>) data(bench.answers.get(0), "items")).size() == 400);
    check("13: and no press", "there is too much on this screen to check it: scroll or open a smaller part".equals(
        bench.answers.get(1).get("why")) && bench.moves.isEmpty());
    StringBuilder parts = new StringBuilder(button("Archive", 0, 0, 400, 100, ""));
    for (int i = 0; i < 1499; i++) parts.append("<node class=\"android.view.View\" bounds=\"[0,0][1,1]\"></node>");
    check("13: a read cut at its most parts: no press", !ok(one(screen(parts.toString()), press(10, 10, "", names("Archive")))));
    String open = "<node class=\"android.view.View\" bounds=\"[0,0][1,1]\">";
    StringBuilder deep = new StringBuilder(), shallow = new StringBuilder();
    for (int i = 0; i < 60; i++) deep.append(open);
    for (int i = 0; i < 59; i++) shallow.append(open);
    for (int i = 0; i < 60; i++) deep.append("</node>");
    for (int i = 0; i < 59; i++) shallow.append("</node>");
    // The part inside the sixtieth is the deepest the phone reads.
    String at = deep.toString().replaceFirst("></node>", ">" + button("Archive", 0, 0, 400, 100, "") + "</node>");
    String above = shallow.toString().replaceFirst("></node>", ">" + button("Archive", 0, 0, 400, 100, "") + "</node>");
    check("13: a read as deep as it goes: full", data(one(screen(at), op("elements", entry())), "full") == Boolean.TRUE
        && !ok(one(screen(at), press(10, 10, "", names("Archive")))));
    check("13: one part less deep is not", ok(one(screen(above), press(10, 10, "", names("Archive")))));
    check("13: a small screen is not full", data(one(screen(button("Archive", 0, 0, 9, 9, "")), op("elements", entry())), "full") == null);
  }

  private static void finalNames() {
    StringBuilder longName = new StringBuilder("Open");
    while (longName.length() < 196) longName.append(" the folder");
    String cut = longName.substring(0, 196);
    String[] finals = {
        // 14: the word is in an ending that is taken off the shown name.
        "Continue \u2014 pay-order_12abcd9", "Next \u2014 delete_account_7b2c9d",
        // 15: or beyond the cut, or in letters that only look Latin, or in the longer list.
        cut + " and delete all", "D\u0435lete", "Se\u200bnd", "Check out", "Top up", "Renew",
        // A sign nobody sees or a trade mark beside the word hides nothing.
        "Google Pay\u2122", "Pay\u200bnow", "Send\u2060message", "PayNow", "pay_now",
        "buy_now", "Sell all shares", "Withdraw 900"};
    for (String said : finals) {
      String xml = screen(button(said, 0, 0, 400, 100, ""));
      Map<String, Object> item = map(((List<?>) data(one(xml, op("elements", entry())), "items")).get(0));
      check("14, 15: final: " + said, item.get("final") == Boolean.TRUE
          && "final".equals(kind(one(xml, press(10, 10, "", names(String.valueOf(item.get("name"))))))));
    }
    check("14: a harmless id is still taken off", "Note".equals(items(button("Note \u2014 note-window_9a8b7c", 0, 0, 9, 9, "")).get(0).name));
  }

  private static void lyingThere() {
    // A sheet over a button is bigger, and all around it.
    String sheet = screen(button("Close", 100, 100, 200, 200, "") + button("Pay now", 0, 0, 400, 400, ""));
    check("16: a sheet over a button is judged", "Pay now".equals(refused(one(sheet, press(150, 150, "Close",
        names("Close", "Pay now"))), "button")));
    check("16: and has to be judged by the server", moved(one(sheet, press(150, 150, "Close", names("Close")))));
    // In the tree a row around its button is not what the press reaches.
    String row = screen("<node class=\"android.widget.LinearLayout\" clickable=\"true\" text=\"Delete\" bounds=\"[0,0][400,100]\">"
        + button("Info", 300, 0, 400, 100, "") + button("More", 0, 0, 100, 100, "") + "</node>");
    check("16: an ancestor that alone says a final word counts", "Delete".equals(
        refused(one(row, press(350, 50, "Info", names("Info", "Delete"))), "button"))
        && moved(one(row, press(350, 50, "Info", names("Info")))));
    String said = screen("<node class=\"android.widget.LinearLayout\" clickable=\"true\" text=\"Delete\" bounds=\"[0,0][400,100]\">"
        + button("Info", 300, 0, 400, 100, "") + button("Delete", 0, 0, 100, 100, "") + "</node>");
    check("16: one that says only what a button inside it says is dropped", ok(one(said, press(350, 50, "Info", names("Info")))));
    String icon = screen("<node class=\"android.widget.LinearLayout\" clickable=\"true\" text=\"Delete\" bounds=\"[0,0][400,100]\">"
        + button("", 300, 0, 400, 100, "") + button("More", 0, 0, 100, 100, "") + "</node>");
    check("16: a part without a name goes by the one around it", "final".equals(kind(one(icon, press(350, 50, "", names("Delete"))))));
    List<?> read = (List<?>) data(one(row, op("elements", entry())), "items");
    // The row is read before what it holds.
    check("16: the reading says what is around what", map(read.get(1)).get("up").equals(map(read.get(0)).get("id"))
        && map(read.get(0)).get("up") == null);
  }

  private static void typable() {
    String look = "<node class=\"android.widget.EditText\" clickable=\"true\" focused=\"true\" text=\"Pay now\""
        + " bounds=\"[0,0][400,100]\"></node>";
    PhoneSteps.Item box = items(look).get(0);
    check("17: a box that cannot be typed into is a button", "Button".equals(box.role) && !box.field && HandsRules.isFinal(box));
    check("17: pressed only with a yes", "final".equals(kind(one(screen(look), press(10, 10, "", names("Pay now"))))));
    check("17: and no text goes into it", "that is no text field".equals(
        one(screen(look), type(10, 10, "a", names("Pay now"))).get("why")));
    check("17: the ordinary reading keeps it a field", PhoneSteps.readScreen(screen(look)).items.get(0).field);
    List<PhoneSteps.Item> bar = items("<node class=\"android.widget.EditText\" resource-id=\"com.android.chrome:id/url_bar\""
        + " clickable=\"true\" text=\"tickets.example\" bounds=\"[0,0][1000,150]\"></node>");
    check("17: an address bar still names the page", "tickets.example".equals(
        HandsRules.app("com.android.chrome", "Chrome", bar, 2000)));
    check("17: a password box of that kind ends the job", LiveText.password(PhoneSteps.readScreen(
        screen("<node class=\"android.widget.EditText\" password=\"true\" bounds=\"[0,0][9,9]\"></node>"), true)));
  }

  private static String run(char c, int times) {
    char[] out = new char[times];
    Arrays.fill(out, c);
    return new String(out);
  }

  private static Map<String, Object> first(String xml) {
    return map(((List<?>) data(one(xml, op("elements", entry())), "items")).get(0));
  }

  private static void wholeNames() {
    String said = "Open " + run('a', 240);
    Map<String, Object> item = first(screen(button(said, 0, 0, 400, 100, "")));
    check("18: a cut name comes with the whole one", said.equals(item.get("whole")) && String.valueOf(item.get("name")).length() == 200
        && item.get("endless") == null && item.get("final") == null);
    check("18: a short one does not", first(screen(button("Open", 0, 0, 400, 100, ""))).get("whole") == null);
    // As the phone's read hands over a longer text: its first 300.
    String cut = "Open " + run('a', 295);
    item = first(screen(button(cut, 0, 0, 400, 100, "")));
    check("18: a text the read cut is endless and final", item.get("endless") == Boolean.TRUE && item.get("final") == Boolean.TRUE
        && cut.equals(item.get("whole")));
    check("18: and not pressed without a yes", "final".equals(kind(one(screen(button(cut, 0, 0, 400, 100, "")),
        press(10, 10, "", names(cut.substring(0, 200)))))));
    item = first(screen(field("Note " + run('n', 210), 0, 0, 400, 100, " text=\"" + run('x', 300) + "\"")));
    check("18: a field's whole name is its label, never what it holds",
        ("Note " + run('n', 210)).equals(item.get("whole")) && item.get("endless") == null);
  }

  private static void onTop() {
    String button = button("Next", 100, 100, 200, 200, ""), sheet = button("", 0, 0, 400, 400, "");
    Map<String, Object> next = press(150, 150, "Next", names("Next"));
    Map<String, Object> covered = one(screen(button + sheet), next);
    check("19: a thing without a name on top: moved", moved(covered)
        && "something without a name is there now".equals(covered.get("why")));
    check("19: one that lies under is not on top", ok(one(screen(sheet + button), next)));
    check("19: nor what holds the button", ok(one(screen("<node class=\"android.widget.FrameLayout\" clickable=\"true\""
        + " bounds=\"[0,0][400,400]\">" + button + "</node>"), next)));
    check("19: a nameless part of a button is the button", ok(one(screen("<node class=\"android.widget.FrameLayout\""
        + " clickable=\"true\" text=\"Next\" bounds=\"[0,0][400,400]\">" + sheet + "</node>"),
        press(150, 150, "", names("Next")))));
    check("19: in a row named by its title as well", moved(one(screen("<node class=\"android.widget.LinearLayout\""
        + " clickable=\"true\" text=\"Your seats\" bounds=\"[0,0][400,400]\">" + button + sheet + "</node>"), next)));
    check("19: a drag and a click into a field as well", moved(one(screen(button + sheet), drag(150, 150, 150, 150, names("Next"))))
        && moved(one(screen(field("Note", 100, 100, 200, 200, "") + sheet), type(150, 150, "a", names("Note")))));
    check("19: the server says it let something nameless through", ok(one(screen(sheet), press(5, 5, "", names("")))));
    check("19: else what lies there came after its reading", moved(one(screen(sheet), press(5, 5, "", names()))));
    // What came after the last reading: the server had nothing there, and sends an empty list.
    String bin = button("", 100, 100, 200, 200, ""), note = field("Note", 0, 0, 400, 90, "");
    Bench photo = new Bench(screen(bin), none());
    check("20: a bin that came is not pressed", moved(photo.run(press(150, 150, "", names()))) && photo.moves.isEmpty());
    check("20: nor clicked before typing", !ok(one(screen(bin), type(150, 150, "a", names()))));
    check("20: nor met by the end of a drag", moved(one(screen(note + bin), drag(10, 10, 150, 150, names("Note")))));
    Map<String, Object> across = drag(150, 150, 340, 130, names(""));
    map(across.get("args")).put("bare", list(Boolean.TRUE, Boolean.FALSE));
    String two = screen(bin + button("", 300, 100, 380, 160, ""));
    check("20: a drag says it for each end: the far one was not seen", moved(one(two, across)));
    map(across.get("args")).put("bare", list(Boolean.TRUE, Boolean.TRUE));
    check("20: both seen, it goes", ok(one(two, across)));
    check("20: the send arrow after typing", moved(one(screen(note + button("", 300, 100, 380, 160, "")), press(340, 130, "", names()))));
    check("20: a drawing with nothing listed goes", ok(one(screen(note), press(900, 900, "", names()))));
    check("20: a field without a name goes", ok(one(screen(field("", 100, 100, 200, 200, "")), type(150, 150, "a", names("")))));
    Object[] ten = new Object[10];
    for (int i = 0; i < ten.length; i++) ten[i] = press(150, 150, "", names(""));
    Bench tiles = new Bench(screen(bin), none());
    check("20: a tile, again and again", ok(tiles.run(ten)) && tiles.moves.size() == 10);
  }

  private static void keyMarks() {
    String note = screen(field("Note", 0, 0, 400, 100, " focused=\"true\""));
    String next = screen(button("Next", 0, 0, 400, 100, " focused=\"true\""));
    String bare = screen(button("Next", 0, 0, 400, 100, ""));
    Map<String, Object> back = key("escape", null), enter = key("enter", names("Next"));
    check("20: Back without a mark is refused", "this key was not cleared".equals(one(bare, back).get("why")));
    check("20: as is a mark that is none", !ok(one(bare, mark(back, "all"))));
    check("20: Back that only moves goes", ok(one(bare, mark(back, "nav"))));
    check("20: \"text\" only while a field has the keys", ok(one(note, mark(back, "text")))
        && "no text field has the keys".equals(one(next, mark(back, "text")).get("why")));
    check("20: Enter is never free", !ok(one(next, mark(enter, "nav"))) && !ok(one(note, mark(key("enter", null), "text"))));
    Map<String, Object> gone = one(bare, on(enter, "Button", "Next")), other = one(note, on(enter, "Button", "Next"));
    check("20: nothing has the keys now: moved", moved(gone) && "nothing has the keys now".equals(gone.get("why")));
    check("20: something else has them: moved", moved(other) && "\"Note\" has the keys now".equals(other.get("why"))
        && moved(one(next, on(enter, "Group", "Next"))));
    check("20: unfocused, and something has them: moved", moved(one(next, unfocused(key("enter", names("Next"))))));
    check("20: back on what was seen", ok(one(note, on(back, "TextInput", "Note"))));
  }

  private static void keyboardWords() {
    check("21: a keyboard's action names what Enter presses", "Send".equals(PhoneSteps.sends(4, null))
        && "Search".equals(PhoneSteps.sends(3, "")));
    check("21: the app's own word first, where it is a final one", "Post it".equals(PhoneSteps.sends(3, " Post  it "))
        && PhoneSteps.sends(4, "Apply") == null);
    check("21: go, next, done and a line end name nothing", PhoneSteps.sends(2, null) == null && PhoneSteps.sends(5, null) == null
        && PhoneSteps.sends(6, null) == null && PhoneSteps.sends(0, null) == null
        && PhoneSteps.sends(0x40000000 | 4, null) == null);
    check("21: only about the box that has the cursor", PhoneSteps.sameBox("two seats", "two seats", "", null)
        && PhoneSteps.sameBox("", "", "Message", "Message") && !PhoneSteps.sameBox("two seats", "", "", null)
        && !PhoneSteps.sameBox("two seats", null, "", null) && !PhoneSteps.sameBox("", "", "Message", "Search")
        && !PhoneSteps.sameBox("", "", "", ""));
    String message = screen(field("Message", 0, 0, 400, 100, " focused=\"true\""));
    Bench bench = new Bench(message, none());
    bench.sends = "Send";
    bench.run(op("elements", entry()));
    check("21: the reading says it where the phone does, else not", "Send".equals(map(((List<?>) data(bench.answers.get(0), "items"))
        .get(0)).get("sends")) && first(message).get("sends") == null);
  }

  /** Typing over what is selected (PhoneSteps.allSelected). */
  private static void selected() {
    String held = "one\ntwo";
    check("all of it selected", PhoneSteps.allSelected(held, 0, held.length()));
    check("selected from the end", PhoneSteps.allSelected(held, held.length(), 0));
    check("a part selected", !PhoneSteps.allSelected(held, 0, 3) && !PhoneSteps.allSelected(held, 1, held.length()));
    check("nothing selected", !PhoneSteps.allSelected(held, 0, 0) && !PhoneSteps.allSelected(held, held.length(), held.length()));
    check("an empty box", !PhoneSteps.allSelected("", 0, 0) && !PhoneSteps.allSelected(" \n", 0, 2));
    check("a box that says nothing of a selection", !PhoneSteps.allSelected(held, -1, -1));
  }

  /** A technical id at the end of a name (PhoneSteps.withoutId), with the vectors of test_phone_steps.py. */
  private static void tackedOn() {
    String[][] tidied = {{"Remove note \u2014 note-row_7f3a9c2e1", "Remove note"}, {"Search \u2014 search_box-k29d4a71", "Search"},
        {"Shopping list \u2014 list-toggle_a81c3f9", "Shopping list"}, {"Neighbour \u2014 contact-row-id_4be7120d", "Neighbour"},
        {"Garden \u2013 bed_q4r8t2w6", "Garden"},
        // The label says the final or widening word itself.
        {"Submit form \u2014 form_submit-4a9c2e7", "Submit form"}, {"Delete all \u2014 delete_all-9f3k2a7", "Delete all"}};
    String[] kept = {"Book \u2014 BLR-DEL", "Buy \u2014 t-shirt", "Delete \u2014 delete-all", "Book \u2014 10-30am",
        "Window \u2014 Garden view", "Pay \u2014 5000", "Save - save-draft_8c1f4e2", "\u2014 save_draft_8c1f4e2",
        // Not a machine-made id: no "_", or no piece of 6 that mixes letters and digits.
        "Search box \u2014 search-input", "Delete photo \u2014 photo-beach-2024", "Call Mom \u2014 mom-home", "Rent \u2014 rent-march-2025",
        "Order 2 \u2014 order-9981223", "Alarm \u2014 alarm_1", "Song \u2014 track_12345678", "Note \u2014 a81c3f9d2",
        "Recipe \u2014 step_12ab",
        // An id, but the ending says something final or wider that the label does not.
        "Next \u2014 form_submit-4a9c2e7", "Continue \u2014 pay-order_12abcd9", "Delete \u2014 delete_all-9f3k2a7"};
    List<String> all = new ArrayList<String>();
    for (String[] pair : tidied) all.add(pair[0]);
    all.addAll(Arrays.asList(kept));
    for (int i = 0; i < all.size(); i++) {
      String said = all.get(i), name = i < tidied.length ? tidied[i][1] : said;
      PhoneSteps.Screen read = PhoneSteps.readScreen(screen("<node class=\"Button\" clickable=\"true\" text=\"" + said
          + "\" bounds=\"[0,0][100,40]\"/><node class=\"EditText\" editable=\"true\" text=\"" + said + "\" content-desc=\"" + said
          + "\" bounds=\"[0,50][100,90]\"/><node class=\"Spinner\" clickable=\"true\" text=\"" + said + "\" content-desc=\"" + said
          + "\" bounds=\"[0,100][100,140]\"/><node class=\"TextView\" text=\"" + said + "\" bounds=\"[0,150][100,190]\"/>"), true);
      PhoneSteps.Item button = read.items.get(0), field = read.items.get(1), pick = read.items.get(2);
      check("name of " + said, button.name.equals(name) && button.said[0].equals(name)
          && read.outline.contains("Button [e1] \"" + name + "\""));
      check("what a field and a list hold, and a line of text, stay: " + said, field.said[0].equals(said) && field.said[1].equals(name)
          && field.holds.equals(said) && pick.said[0].equals(name) && pick.said[1].equals(said)
          && read.outline.contains("- Text \"" + said + "\""));
    }
  }

  /** A tail stays when dropping it would make two names alike; the vectors of test_phone_steps.py. */
  private static void sameName() {
    String beach = "Delete photo \u2014 photo_beach7x2k9", hills = "Delete photo \u2014 photo_hills3m8q1";
    String home = "Call Mom \u2014 mom-home", work = "Call Mom \u2014 mom-work", note = "Remove note \u2014 note-row_7f3a9c2e1";
    String[][][] cases = {
        {{beach, hills}, {beach, hills}},
        {{home, work}, {home, work}},
        {{beach, "Delete photo"}, {beach, "Delete photo"}},
        {{beach, "delete  Photo"}, {beach, "delete Photo"}},
        {{beach}, {"Delete photo"}},
        {{beach, beach}, {"Delete photo", "Delete photo"}},
        {{beach, note}, {"Delete photo", "Remove note"}}};
    for (String[][] one : cases) {
      for (boolean rows : new boolean[]{false, true}) {
        for (boolean whole : new boolean[]{false, true}) {
          PhoneSteps.Screen read = PhoneSteps.readScreen(screen(pressable(rows, one[0])), whole);
          List<String> names = new ArrayList<String>();
          for (PhoneSteps.Item item : read.items) names.add(item.name);
          boolean said = names.equals(Arrays.asList(one[1]));
          if (!rows) for (String name : one[1]) said &= read.outline.contains("\"" + name + "\"");
          check((rows ? "rows " : "buttons ") + (whole ? "whole " : "") + Arrays.toString(one[0]), said);
        }
      }
    }
    String off = pressable(false, beach, hills).replace("text=\"" + hills + "\"", "text=\"" + hills + "\" enabled=\"false\"");
    for (boolean whole : new boolean[]{false, true}) {
      check("a twin that cannot be pressed now counts", PhoneSteps.readScreen(screen(off), whole).items.get(0).name.equals(beach));
    }
  }

  /** Buttons, or rows that can be pressed and are named by the line of text inside them. */
  private static String pressable(boolean rows, String... said) {
    StringBuilder out = new StringBuilder();
    for (int i = 0; i < said.length; i++) {
      String at = " bounds=\"[0," + 50 * i + "][100," + (50 * i + 40) + "]\"";
      out.append(rows ? "<node class=\"ViewGroup\" clickable=\"true\" text=\"\"" + at + "><node class=\"TextView\" text=\"" + said[i]
          + "\"" + at + "/></node>" : "<node class=\"Button\" clickable=\"true\" text=\"" + said[i] + "\"" + at + "/>");
    }
    return out.toString();
  }

  private static void words() {
    for (String word : new String[]{"Transmit", "Execute", "Sell", "Withdraw", "Donate", "Bid"}) {
      check(word + " counts as final", PhoneSteps.finalWord(word));
    }
    check("Transmission does not", !PhoneSteps.finalWord("Transmission"));
    // Ordinary steps keep the shorter list and read a joined name as one word; quick hands does not.
    for (String said : new String[]{"McCall", "Payment methods", "Deposit", "Sell", "Renew"}) {
      check("free for an ordinary step: " + said, !PhoneSteps.finalStep(said));
      check("final for quick hands: " + said, PhoneSteps.finalWord(said));
      PhoneSteps.Screen read = PhoneSteps.readScreen(screen("<node class=\"Button\" clickable=\"true\" text=\"" + said
          + "\" bounds=\"[0,0][100,40]\"/>"), true);
      check("a button of quick hands: " + said, HandsRules.isFinal(read.items.get(0)));
    }
    check("an unseen character hides nothing", PhoneSteps.finalStep("Pay\u200bnow"));
    // "_" parts words, and so does a letter beside a digit.
    for (String said : new String[]{"Next \u2014 delete_account_1", "delete_account", "Order3 items", "PAY500", "Pay500.00",
        "send2friends"}) {
      check("final: " + said, PhoneSteps.finalWord(said));
    }
    for (String said : new String[]{"MP3 player", "Resend code", "Top 10", "Bookmarks", "Orderly", "Reorder list"}) {
      check("not final: " + said, !PhoneSteps.finalWord(said));
    }
  }

  // --- The channel over a made-up phone --------------------------------------------------

  /** The server's messages in turn and the phone's screen; HandsChannel is what runs between them. */
  private static final class Bench implements HandsChannel.Link, HandsChannel.Person, HandsChannel.Phone {
    final List<Object> starts = new ArrayList<Object>();
    final List<Map<String, Object>> answers = new ArrayList<Map<String, Object>>();
    final List<String> moves = new ArrayList<String>();
    private final List<Object> messages = new ArrayList<Object>();
    private String xml, label = APP;
    /** What the phone says has the keys: class, text, field, password. */
    Object[] keys;
    /** What the phone says Enter in the first item presses. */
    String sends;
    /** The screen after the first answer. */
    String then;
    /** The part the last picture was asked of, and how many were taken. */
    int[] asked;
    int pictures;

    Bench(String xml, List<Object> approved) {
      this.xml = xml;
      starts.add(start(APP, approved));
    }

    Bench at(String app) {
      label = app;
      return this;
    }

    Map<String, Object> ended;

    void messages(Object... ops) {
      for (Object start : starts) messages.add(entry("start", start));
      for (Object op : ops) messages.add(entry("op", op));
      messages.add(entry("end", entry("status", "done")));
      ended = HandsChannel.run(this, this, this, entry(), "job", 5, "they said more");
    }

    /** The answer to the last operation. */
    Map<String, Object> run(Object... ops) {
      messages(ops);
      check("every operation was answered", answers.size() == ops.length);
      return answers.get(answers.size() - 1);
    }

    @Override public String post(String json, int waitMs) {
      Map<String, Object> answer = map(map(MiniJson.parse(json)).get("answer"));
      if (answer != null) {
        answers.add(answer);
        if (then != null) xml = then;
      }
      return messages.isEmpty() ? null : MiniJson.write(messages.remove(0));
    }

    @Override public boolean over() { return false; }
    @Override public boolean added() { return false; }
    @Override public boolean locked() { return false; }
    @Override public void show(String line) { }
    @Override public String label(String pkg) { return label; }
    @Override public PhoneSteps.Screen read() {
      PhoneSteps.Screen screen = PhoneSteps.readScreen(xml, true);
      if (keys != null) {
        PhoneSteps.keysOn(screen, "android.widget." + keys[0], (String) keys[1], "", "", (Boolean) keys[2], (Boolean) keys[3]);
      }
      if (sends != null) screen.items.get(0).sends = sends;
      return screen;
    }
    @Override public String app() { return "com.example.shop"; }
    @Override public int[] size() { return new int[]{1000, 2000}; }
    @Override public boolean offLimits() { return false; }
    @Override public LivePin gate(PhoneSteps.Screen screen) { return null; }
    @Override public String tap(int x, int y, String name) { return made("tap " + x + " " + y); }
    @Override public String longPress(int x, int y, int ms) { return made("long " + x + " " + y + " " + ms); }
    @Override public String doubleTap(int x, int y) { return made("double " + x + " " + y); }
    @Override public String type(int x, int y, String text, boolean replace) { made("type " + text); return text; }
    @Override public String key(String name) { return made("key " + name); }
    @Override public String swipe(int x1, int y1, int x2, int y2) { return made("swipe"); }
    @Override public String drag(int x1, int y1, int x2, int y2) { return made("drag"); }
    @Override public HandsChannel.Picture picture(int longest, boolean png, int[] part) {
      asked = part;
      pictures++;
      int[] p = part == null ? new int[]{0, 0, 1000, 2000} : part;
      int[] made = HandsRules.framed(p[2], p[3], longest);
      return new HandsChannel.Picture(new byte[]{1}, made[0], made[1], p[0], p[1], p[2], p[3], made[2], made[3]);
    }
    @Override public void end() { }

    private String made(String move) {
      moves.add(move);
      return "done";
    }
  }

  private static Map<String, Object> one(String xml, Map<String, Object> op) {
    return new Bench(xml, none()).run(op);
  }

  /** An operation as the server sends it; args: pairs, those with a null value left out. */
  private static Map<String, Object> op(String name, Map<String, Object> args) {
    args.values().removeAll(Collections.singleton(null));
    return entry("id", 1, "name", name, "args", args);
  }

  private static Map<String, Object> press(int x, int y, String label, List<Object> names, Object... more) {
    Map<String, Object> args = entry("x", x, "y", y, "label", label, "names", names);
    args.putAll(entry(more));
    return op("press", args);
  }

  private static Map<String, Object> type(Integer x, Integer y, String text, List<Object> names) {
    return op("type", entry("x", x, "y", y, "text", text, "replace", false, "names", names));
  }

  private static Map<String, Object> key(String keys, List<Object> names) {
    return op("key", entry("keys", keys, "names", names));
  }

  private static Map<String, Object> drag(int x1, int y1, int x2, int y2, List<Object> names) {
    return op("drag", entry("x1", x1, "y1", y1, "x2", x2, "y2", y2, "names", names));
  }

  private static Map<String, Object> freed(Map<String, Object> op, Object... free) {
    Map<String, Object> out = new LinkedHashMap<String, Object>(op);
    out.put("free", list(free));
    return out;
  }

  private static Map<String, Object> on(Map<String, Object> op, String role, String name) {
    return with(op, "on", entry("role", role, "name", name));
  }

  private static Map<String, Object> mark(Map<String, Object> op, Object free) {
    return with(op, "free", free);
  }

  /** The operation with one more in its args; the one given stays as it is. */
  private static Map<String, Object> with(Map<String, Object> op, String name, Object value) {
    Map<String, Object> out = new LinkedHashMap<String, Object>(op), args = new LinkedHashMap<String, Object>(map(op.get("args")));
    args.put(name, value);
    out.put("args", args);
    return out;
  }

  private static Map<String, Object> unfocused(Map<String, Object> op) {
    map(op.get("args")).put("unfocused", true);
    return op;
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> map(Object value) {
    return value instanceof Map ? (Map<String, Object>) value : null;
  }

  private static boolean ok(Map<String, Object> answer) {
    return Boolean.TRUE.equals(answer.get("ok"));
  }

  private static boolean moved(Map<String, Object> answer) {
    return !ok(answer) && Boolean.TRUE.equals(answer.get("moved"));
  }

  private static Object data(Map<String, Object> answer, String name) {
    Map<String, Object> data = map(answer.get("data"));
    return data == null ? null : data.get(name);
  }

  private static Object refused(Map<String, Object> answer, String name) {
    Map<String, Object> refused = map(answer.get("refused"));
    return refused == null ? null : refused.get(name);
  }

  private static Object kind(Map<String, Object> answer) {
    return refused(answer, "kind");
  }

  private static int number(Object value) {
    return value instanceof Number ? ((Number) value).intValue() : -1;
  }

  // --- Made-up screens and lists ---------------------------------------------------------

  private static String button(String text, int left, int top, int right, int bottom, String more) {
    return "<node class=\"android.widget.Button\" clickable=\"true\" text=\"" + text + "\"" + more + " bounds=\"[" + left + "," + top
        + "][" + right + "," + bottom + "]\"></node>";
  }

  private static String field(String hint, int left, int top, int right, int bottom, String more) {
    return "<node class=\"android.widget.EditText\" editable=\"true\" hint=\"" + hint + "\"" + more + " bounds=\"[" + left + ","
        + top + "][" + right + "," + bottom + "]\"></node>";
  }

  private static String screen(String nodes) {
    return "<hierarchy>" + nodes + "</hierarchy>";
  }

  private static List<PhoneSteps.Item> items(String nodes) {
    return PhoneSteps.readScreen(screen(nodes), true).items;
  }

  private static Map<String, Object> entry(Object... pairs) {
    Map<String, Object> out = new LinkedHashMap<String, Object>();
    for (int i = 0; i < pairs.length; i += 2) out.put((String) pairs[i], pairs[i + 1]);
    return out;
  }

  private static List<Object> list(Object... all) {
    return new ArrayList<Object>(Arrays.asList(all));
  }

  private static List<Object> names(String... all) {
    return new ArrayList<Object>(Arrays.asList((Object[]) all));
  }

  private static List<Object> none() {
    return list();
  }

  private static List<Object> yes(int times, String... labels) {
    return list(entry("labels", Arrays.asList(labels), "times", times));
  }

  /** The start of a server that sends "" for what it let through without a name. */
  private static Map<String, Object> start(String app, List<Object> approved) {
    return entry("app", app, "approved", approved, "nameless", true);
  }

  /** A server from before that says nothing of it: the names alone decide, as this phone always did. */
  private static void eitherServer() {
    String xml = screen(field("Note", 0, 0, 400, 90, "") + button("", 100, 100, 200, 200, ""));
    Object[][] cases = {{true, names(), false}, {true, names("Note"), false}, {true, names(""), true},
        {false, names(), true}, {false, names("Note"), false}, {false, names(""), false}};
    for (Object[] one : cases) {
      Bench bench = new Bench(xml, none());
      if (!(Boolean) one[0]) map(bench.starts.get(0)).remove("nameless");
      @SuppressWarnings("unchecked") List<Object> said = (List<Object>) one[1];
      check("22: nameless place, server says " + one[0] + ", names " + said,
          ok(bench.run(press(150, 150, "", said))) == (Boolean) one[2]);
    }
  }

  private static void check(String what, boolean ok) {
    checks++;
    if (ok) return;
    failures++;
    System.out.println("FAIL: " + what);
  }
}
