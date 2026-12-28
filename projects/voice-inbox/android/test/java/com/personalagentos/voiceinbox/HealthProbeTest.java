package com.personalagentos.voiceinbox;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.InetSocketAddress;

/**
 * JVM tests for HealthProbe (WP-13, cloud gateway; contract 13.5): a path is
 * healthy iff the origin answers 200 on /api/v1/health with a body naming the
 * voice-inbox service. Drives a real JDK HttpServer on 127.0.0.1:0.
 */
public final class HealthProbeTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) throws Exception {
    healthy();
    serverError();
    wrongBody();
    wrongPath();
    slowServer();
    closedPort();
    tailscaleAddresses();
    tailnetNameNeedsTailnetAddress();
    otherHostsSkipTheRule();
    slowResolverIsCutOff();
    dribblingServerIsCutOff();
    interruptedWait();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void healthy() throws Exception {
    HttpServer server = start(new Responder(200, "{\"ok\":true,\"service\":\"voice-inbox\"}"));
    try {
      // Warm-up (2026-12-01): a fresh JVM's first socket and HTTP stack start
      // can outrun the 2.5 s budget on a loaded machine (seen: one run where
      // the whole suite took 169 s) — a load artefact, not the probe. The
      // timed check below is unchanged and still can fail.
      HealthProbe.probe(origin(server), 30_000);
      check("a 200 voice-inbox body is healthy",
          HealthProbe.probe(origin(server), 2500));
    } finally {
      server.stop(0);
    }
  }

  private static void serverError() throws Exception {
    HttpServer server = start(new Responder(503, "nope"));
    try {
      check("a 503 is unhealthy", !HealthProbe.probe(origin(server), 2500));
    } finally {
      server.stop(0);
    }
  }

  private static void wrongBody() throws Exception {
    HttpServer server = start(new Responder(200, "{\"ok\":true,\"service\":\"something-else\"}"));
    try {
      check("a 200 with a foreign body is unhealthy", !HealthProbe.probe(origin(server), 2500));
    } finally {
      server.stop(0);
    }
  }

  /** The probe must target exactly /api/v1/health: the good body on another path satisfies nothing. */
  private static void wrongPath() throws Exception {
    HttpServer server = HttpServer.create(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 0);
    server.createContext("/api/v1/other", new Responder(200, "{\"ok\":true,\"service\":\"voice-inbox\"}"));
    server.start();
    try {
      check("a good body on a different path is unhealthy (the probe hits /api/v1/health)",
          !HealthProbe.probe(origin(server), 2500));
    } finally {
      server.stop(0);
    }
  }

  private static void slowServer() throws Exception {
    final long sleepMs = 2500;
    HttpServer server = start(new Responder(200, "{\"ok\":true,\"service\":\"voice-inbox\"}", sleepMs));
    try {
      int timeoutMs = 700;
      long startedAt = System.currentTimeMillis();
      boolean ok = HealthProbe.probe(origin(server), timeoutMs);
      long elapsed = System.currentTimeMillis() - startedAt;
      check("a server sleeping past the timeout reads as unhealthy", !ok);
      check("the probe gives up within timeout + 1 s (" + elapsed + " ms)",
          elapsed <= timeoutMs + 1000);
    } finally {
      server.stop(0);
    }
  }

  private static void closedPort() throws Exception {
    ServerSocket ss = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
    int port = ss.getLocalPort();
    ss.close();
    check("a closed port is unhealthy", !HealthProbe.probe("http://127.0.0.1:" + port, 1000));
    check("a garbage origin is unhealthy", !HealthProbe.probe("not a url", 1000));
    check("an empty origin is unhealthy", !HealthProbe.probe("", 1000));
  }

  // --- the Tailscale rule and the total deadline (2.1.70) ----------------------

  private static void tailscaleAddresses() throws Exception {
    String[] yes = {"100.64.0.0", "100.100.1.2", "100.127.255.255", "::ffff:100.64.0.1", "fd7a:115c:a1e0::",
        "fd7a:115c:a1e0:ab12::1"};
    String[] no = {"100.63.255.255", "100.128.0.0", "10.64.0.1", "203.0.113.7", "::ffff:203.0.113.7",
        "fd7a:115c:a1e1::", "2001:db8::1", "::1"};
    for (String a : yes) check("a Tailscale address: " + a, HealthProbe.isTailscaleAddress(bytes(a)));
    for (String a : no) check("not a Tailscale address: " + a, !HealthProbe.isTailscaleAddress(bytes(a)));
    // InetAddress turns a mapped literal into IPv4, so the 16-byte form is built by hand.
    byte[] mapped = new byte[16];
    mapped[10] = mapped[11] = (byte) 0xff;
    mapped[12] = 100;
    mapped[13] = 64;
    check("a mapped IPv6 address counts by its IPv4 part", HealthProbe.isTailscaleAddress(mapped));
    mapped[13] = 63;
    check("a mapped public address does not", !HealthProbe.isTailscaleAddress(mapped));
  }

  private static byte[] bytes(String literal) throws Exception {
    return InetAddress.getByName(literal).getAddress();
  }

  private static HealthProbe.Resolver answers(final String... literals) {
    return new HealthProbe.Resolver() {
      public InetAddress[] resolve(String host) throws java.net.UnknownHostException {
        if (literals.length == 0) throw new java.net.UnknownHostException(host);
        InetAddress[] out = new InetAddress[literals.length];
        for (int i = 0; i < out.length; i++) out[i] = InetAddress.getByName(literals[i]);
        return out;
      }
    };
  }

  /** A local server set as the HTTP proxy, so any connection the probe opens to any name is counted. */
  private static HttpServer proxy(final java.util.concurrent.atomic.AtomicInteger hits) throws Exception {
    HttpServer server = HttpServer.create(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 0);
    final Responder good = new Responder(200, "{\"ok\":true,\"service\":\"voice-inbox\"}");
    server.createContext("/", new com.sun.net.httpserver.HttpHandler() {
      public void handle(HttpExchange ex) throws java.io.IOException {
        hits.incrementAndGet();
        good.handle(ex);
      }
    });
    server.start();
    System.setProperty("http.proxyHost", "127.0.0.1");
    System.setProperty("http.proxyPort", String.valueOf(server.getAddress().getPort()));
    return server;
  }

  private static void stopProxy(HttpServer server) {
    System.clearProperty("http.proxyHost");
    System.clearProperty("http.proxyPort");
    server.stop(0);
  }

  private static void tailnetNameNeedsTailnetAddress() throws Exception {
    java.util.concurrent.atomic.AtomicInteger hits = new java.util.concurrent.atomic.AtomicInteger();
    HttpServer server = proxy(hits);
    try {
      for (String origin : new String[] {"http://box.tail0.ts.net", "http://BOX.tail0.TS.NET.:10001"}) {
        long startedAt = System.currentTimeMillis();
        boolean ok = HealthProbe.probe(origin, 2500, answers("203.0.113.7", "2001:db8::1"));
        long elapsed = System.currentTimeMillis() - startedAt;
        check(origin + " with only public addresses is unhealthy", !ok);
        check(origin + " with only public addresses answers at once (" + elapsed + " ms)", elapsed < 1000);
      }
      check("a name that does not resolve is unhealthy",
          !HealthProbe.probe("http://box.tail0.ts.net", 2500, answers()));
      check("no connection was opened (" + hits.get() + ")", hits.get() == 0);
      check("the same name on a tailnet address is healthy",
          HealthProbe.probe("http://box.tail0.ts.net", 2500, answers("100.100.1.2")));
      check("one tailnet address among public ones is enough",
          HealthProbe.probe("http://box.tail0.ts.net", 2500, answers("203.0.113.7", "fd7a:115c:a1e0::5")));
      check("both were really asked (" + hits.get() + ")", hits.get() == 2);
    } finally {
      stopProxy(server);
    }
  }

  private static void otherHostsSkipTheRule() throws Exception {
    java.util.concurrent.atomic.AtomicInteger hits = new java.util.concurrent.atomic.AtomicInteger();
    HttpServer server = proxy(hits);
    try {
      check("a relay host is not subject to the rule",
          HealthProbe.probe("http://relay.example.com", 2500, answers("203.0.113.7")));
      check("nor a name that only ends in the letters ts.net",
          HealthProbe.probe("http://notts.net", 2500, answers()));
    } finally {
      stopProxy(server);
    }
  }

  private static void slowResolverIsCutOff() {
    HealthProbe.Resolver slow = new HealthProbe.Resolver() {
      public InetAddress[] resolve(String host) throws java.net.UnknownHostException {
        try {
          Thread.sleep(6000);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
        }
        throw new java.net.UnknownHostException(host);
      }
    };
    long startedAt = System.currentTimeMillis();
    boolean ok = HealthProbe.probe("http://box.tail0.ts.net", 500, slow);
    long elapsed = System.currentTimeMillis() - startedAt;
    check("a lookup that hangs reads as unhealthy", !ok);
    check("the deadline covers the lookup (" + elapsed + " ms)", elapsed >= 900 && elapsed <= 1500);
  }

  /** Accepts, then sends one byte a second: inside the headers, or in the body after them. */
  private static ServerSocket dribbler(final String atOnce, final String slowly) throws Exception {
    final ServerSocket ss = new ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"));
    Thread t = new Thread() {
      @Override
      public void run() {
        try (java.net.Socket s = ss.accept()) {
          s.getInputStream().read(new byte[4096]);
          java.io.OutputStream os = s.getOutputStream();
          os.write(atOnce.getBytes("US-ASCII"));
          os.flush();
          // Ends after 8 s so that a probe without a deadline returns (late) instead of hanging.
          for (int i = 0; i < 8; i++) {
            Thread.sleep(1000);
            os.write(slowly.charAt(i % slowly.length()));
            os.flush();
          }
        } catch (Exception ignored) {
          // the probe closed the connection
        }
      }
    };
    t.setDaemon(true);
    t.start();
    return ss;
  }

  private static void dribblingServerIsCutOff() throws Exception {
    String[][] cases = {
        {"headers", "HTTP/1.1 200 OK\r\nX-Slow: ", "a"},
        {"body", "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n", "a"},
    };
    for (String[] c : cases) {
      ServerSocket ss = dribbler(c[1], c[2]);
      try {
        int timeoutMs = 1500; // longer than the gap between bytes: the read timeout alone never fires
        long startedAt = System.currentTimeMillis();
        boolean ok = HealthProbe.probe("http://127.0.0.1:" + ss.getLocalPort(), timeoutMs);
        long elapsed = System.currentTimeMillis() - startedAt;
        check("dribbled " + c[0] + " read as unhealthy", !ok);
        check("dribbled " + c[0] + " cut off within 2 x timeout + 500 ms (" + elapsed + " ms)",
            elapsed <= 2 * timeoutMs + 500);
      } finally {
        ss.close();
      }
    }
  }

  private static void interruptedWait() throws Exception {
    HttpServer server = start(new Responder(200, "{\"ok\":true,\"service\":\"voice-inbox\"}", 1500));
    try {
      Thread.currentThread().interrupt();
      boolean ok = HealthProbe.probe(origin(server), 5000);
      boolean kept = Thread.interrupted();
      check("an interrupted wait is unhealthy", !ok);
      check("and keeps the interrupt flag", kept);
    } finally {
      server.stop(0);
    }
  }

  // --- tiny HTTP server helpers -------------------------------------------------

  private static String origin(HttpServer server) {
    return "http://127.0.0.1:" + server.getAddress().getPort();
  }

  private static final class Responder implements com.sun.net.httpserver.HttpHandler {
    private final int status;
    private final String body;
    private final long sleepMs;

    Responder(int status, String body) {
      this(status, body, 0);
    }

    Responder(int status, String body, long sleepMs) {
      this.status = status;
      this.body = body;
      this.sleepMs = sleepMs;
    }

    public void handle(HttpExchange ex) throws java.io.IOException {
      if (sleepMs > 0) {
        try {
          Thread.sleep(sleepMs);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
        }
      }
      byte[] bytes = body.getBytes(java.nio.charset.StandardCharsets.UTF_8);
      ex.getResponseHeaders().set("Content-Type", "application/json");
      ex.sendResponseHeaders(status, bytes.length);
      java.io.OutputStream os = ex.getResponseBody();
      os.write(bytes);
      os.close();
    }
  }

  private static HttpServer start(com.sun.net.httpserver.HttpHandler handler) throws java.io.IOException {
    HttpServer server = HttpServer.create(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 0);
    server.createContext("/api/v1/health", handler);
    server.start();
    return server;
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
