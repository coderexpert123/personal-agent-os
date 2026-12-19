package com.personalagentos.voiceinbox;

import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;

/** Finding the Wireless debugging port on the phone itself (18 Dec 2026). */
public final class PhonePortsTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) throws Exception {
    byte[] hello = PhonePorts.hello();
    check("the hello is adb's CNXN", new String(hello, 0, 4, StandardCharsets.US_ASCII).equals("CNXN")
        && hello.length == 24 + 24);
    try (ServerSocket adb = answering("STLS"); ServerSocket other = answering("HTTP"); ServerSocket mute = answering("")) {
      check("Wireless debugging is recognised", PhonePorts.speaksAdb(adb.getLocalPort()));
      check("another service is not", !PhonePorts.speaksAdb(other.getLocalPort()));
      check("a silent service is not", !PhonePorts.speaksAdb(mute.getLocalPort()));
      int port = adb.getLocalPort();
      check("found in a range", PhonePorts.find(Math.max(1024, port - 40), Math.min(65535, port + 40)) == port);
    }
    int closed;
    try (ServerSocket s = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
      closed = s.getLocalPort();
    }
    check("a closed port is not", !PhonePorts.speaksAdb(closed));
    check("no port is not", !PhonePorts.speaksAdb(-1) && !PhonePorts.speaksAdb(0));
    String remote = new String(Files.readAllBytes(Paths.get("app", "src", "main", "java", "com", "personalagentos",
        "voiceinbox", "PhoneRemote.java")), StandardCharsets.UTF_8);
    check("a silent lookup is followed by asking the ports, on Wi-Fi only, not every minute",
        remote.contains("if (port <= 0 && onWifi(context))") && remote.contains("port = PhonePorts.find();")
            && remote.contains("PORTS_TRY_EVERY_MS"));
    System.out.println("PhonePortsTest: " + (checks - failures) + "/" + checks + " ok");
    if (failures > 0) System.exit(1);
  }

  private static ServerSocket answering(final String answer) throws IOException {
    final ServerSocket server = new ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"));
    Thread thread = new Thread() {
      @Override
      public void run() {
        while (!server.isClosed()) {
          try (Socket link = server.accept()) {
            InputStream in = link.getInputStream();
            in.read(new byte[64]);
            link.getOutputStream().write(answer.getBytes(StandardCharsets.US_ASCII));
            link.getOutputStream().flush();
            if (answer.isEmpty()) Thread.sleep(900);
          } catch (IOException | InterruptedException e) {
            // the next one
          }
        }
      }
    };
    thread.setDaemon(true);
    thread.start();
    return server;
  }

  private static void check(String name, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + name);
    }
  }
}
