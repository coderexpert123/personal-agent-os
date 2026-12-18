package com.personalagentos.voiceinbox;

public final class ProfileHistoryPolicyTest {
  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) {
    ProfileHistoryPolicy.HostCheck cur = new ProfileHistoryPolicy.HostCheck() {
      @Override public boolean isCurrentProfileHost(String h) {
        return "a-direct.example.com".equals(h) || "a-relay.example.com".equals(h);
      }
    };
    String direct = ProfileHistoryPolicy.hostOf("https://a-direct.example.com/app?c=1");
    String relay = ProfileHistoryPolicy.hostOf("https://a-relay.example.com/app#c=2");
    String other = ProfileHistoryPolicy.hostOf("https://b-direct.example.com/app");
    check("prev entry on current direct host goes back",
        ProfileHistoryPolicy.backStaysInProfile(true, 2, direct, cur));
    check("prev entry on current relay host goes back",
        ProfileHistoryPolicy.backStaysInProfile(true, 1, relay, cur));
    check("prev entry on another profile host does not",
        !ProfileHistoryPolicy.backStaysInProfile(true, 1, other, cur));
    check("canGoBack false does not",
        !ProfileHistoryPolicy.backStaysInProfile(false, 2, direct, cur));
    check("index 0 does not",
        !ProfileHistoryPolicy.backStaysInProfile(true, 0, direct, cur));
    check("null prev host does not",
        !ProfileHistoryPolicy.backStaysInProfile(true, 1, null, cur));
    check("page on the direct or relay origin belongs to the profile",
        ProfileHistoryPolicy.pageBelongsTo("https://a.example/#c=1", "https://a.example", "https://r.example")
            && ProfileHistoryPolicy.pageBelongsTo("https://r.example/", "https://a.example", "https://r.example"));
    check("another profile's page, a blank page and empty origins do not",
        !ProfileHistoryPolicy.pageBelongsTo("https://b.example/", "https://a.example", "")
            && !ProfileHistoryPolicy.pageBelongsTo("about:blank", "https://a.example", "")
            && !ProfileHistoryPolicy.pageBelongsTo("", "", ""));
    check("null url -> null host", ProfileHistoryPolicy.hostOf(null) == null);
    check("garbage url -> null host", ProfileHistoryPolicy.hostOf("ht tp://bad host/ x") == null);
    check("garbage url does not go back",
        !ProfileHistoryPolicy.backStaysInProfile(true, 1,
            ProfileHistoryPolicy.hostOf("::: not a url"), cur));
    check("pipe in query -> host", "a.example".equals(ProfileHistoryPolicy.hostOf("https://a.example/x?q=a|b")));
    check("braces in fragment -> host", "a.example".equals(ProfileHistoryPolicy.hostOf("https://a.example/#c={x}")));
    check("underscore host kept", "my_host.ts.net".equals(ProfileHistoryPolicy.hostOf("https://my_host.ts.net/")));
    check("port dropped and lowercased", "a.example".equals(ProfileHistoryPolicy.hostOf("https://A.Example:8443/p")));
    check("userinfo dropped", "a.example".equals(ProfileHistoryPolicy.hostOf("https://u:p@a.example:1/p")));
    check("ipv6 bracket host", "[::1]".equals(ProfileHistoryPolicy.hostOf("http://[::1]:8080/p")));
    check("about:blank -> null", ProfileHistoryPolicy.hostOf("about:blank") == null);
    check("data: -> null", ProfileHistoryPolicy.hostOf("data:text/html,x") == null);
    check("null -> null", ProfileHistoryPolicy.hostOf(null) == null);
    // backAllowed: the floor is host-independent (Personal and Family share one host).
    ProfileHistoryPolicy.HostCheck both = new ProfileHistoryPolicy.HostCheck() {
      @Override public boolean isCurrentProfileHost(String h) {
        return "desktop.ts.net".equals(h);
      }
    };
    String shared = ProfileHistoryPolicy.hostOf("https://desktop.ts.net:10000/app");
    check("backAllowed: pop above the floor",
        ProfileHistoryPolicy.backAllowed(true, 3, 1, false, shared, both));
    check("backAllowed: pop to exactly the floor entry",
        ProfileHistoryPolicy.backAllowed(true, 2, 1, false, shared, both));
    check("backAllowed: at the floor is refused even on a shared host",
        !ProfileHistoryPolicy.backAllowed(true, 1, 1, false, shared, both));
    check("backAllowed: below the floor is refused",
        !ProfileHistoryPolicy.backAllowed(true, 2, 3, false, shared, both));
    check("backAllowed: floorPending refuses",
        !ProfileHistoryPolicy.backAllowed(true, 5, 1, true, shared, both));
    check("backAllowed: canGoBack false refuses",
        !ProfileHistoryPolicy.backAllowed(false, 5, 1, false, shared, both));
    check("backAllowed: host guard false refuses",
        !ProfileHistoryPolicy.backAllowed(true, 5, 1, false, other, cur));
    check("back breadcrumb does not pre-announce an action",
        "native back: idx=3 floor=1 pending=false prevHost=a.example profile=Work -> ".equals(
            ProfileHistoryPolicy.backBreadcrumbPrefix(3, 1, false, "a.example", "Work")));
    check("back breadcrumb with no host",
        "native back: idx=1 floor=1 pending=true prevHost=none profile=k1 -> ".equals(
            ProfileHistoryPolicy.backBreadcrumbPrefix(1, 1, true, null, "k1")));
    check("bounded history at 49 still forbids popping",
        !ProfileHistoryPolicy.backAllowed(true, 49, 49, false, shared, both));
    check("floorBreadcrumb",
        "native profile floor: profile=Family idx=4".equals(
            ProfileHistoryPolicy.floorBreadcrumb("Family", 4)));
    check("floorEntryMatches: same origin (entry has a path)",
        ProfileHistoryPolicy.floorEntryMatches("https://h.example", "https://h.example/app?x=1"));
    check("floorEntryMatches: same host, different port -> false",
        !ProfileHistoryPolicy.floorEntryMatches("https://h", "https://h:10000/"));
    check("floorEntryMatches: case differences -> true",
        ProfileHistoryPolicy.floorEntryMatches("HTTPS://H.Example", "https://h.EXAMPLE/x"));
    check("floorEntryMatches: explicit default port equals none",
        ProfileHistoryPolicy.floorEntryMatches("https://h", "https://h:443/x"));
    check("floorEntryMatches: different scheme -> false",
        !ProfileHistoryPolicy.floorEntryMatches("https://h", "http://h/"));
    check("floorEntryMatches: null/empty -> false",
        !ProfileHistoryPolicy.floorEntryMatches(null, "https://h")
            && !ProfileHistoryPolicy.floorEntryMatches("https://h", null)
            && !ProfileHistoryPolicy.floorEntryMatches("", "")
            && !ProfileHistoryPolicy.floorEntryMatches(null, null));
    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) { failures++; System.out.println("FAIL: " + name); }
  }
}
