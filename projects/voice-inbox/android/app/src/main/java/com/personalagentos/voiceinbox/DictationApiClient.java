package com.personalagentos.voiceinbox;

import android.content.Context;
import android.content.SharedPreferences;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The ONE transcription client for the dictation bubble: multipart POST
 * /api/v1/dictations, poll GET /api/v1/dictations/<id>. Since the cloud
 * gateway (WP-14, contract 13.9) both the Bearer token and the base origin
 * come from the DICTATION PROFILE (the ProfileStore key dictation.profile,
 * default the first profile) — its current origin (direct, else relay) and
 * its own session. Extracted out of DictationService (WP-13, 2026-11-14) so
 * every capture surface rides the same pipeline — today the a11y bubble.
 */
public final class DictationApiClient {

  private static final int HTTP_TIMEOUT_MS = 30000;
  private static final Pattern ID_PATTERN =
      Pattern.compile("\"id\"\\s*:\\s*\"([^\"]+)\"");
  private static final Pattern STATE_PATTERN =
      Pattern.compile("\"state\"\\s*:\\s*\"([^\"]+)\"");
  private static final Pattern TEXT_PATTERN =
      Pattern.compile("\"text\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");

  private final Context context;

  public DictationApiClient(Context context) {
    this.context = context.getApplicationContext();
  }

  /** The profile dictations target (contract 13.9): the stored
   *  dictation.profile key, else the first profile; null when no profile
   *  exists or the stored one has left the list (not signed in). */
  private Profile dictationProfile() {
    SharedPreferences prefs =
        context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE);
    Map<String, ?> all = prefs.getAll();
    List<Profile> profiles = ProfileStore.decode(all);
    return ProfileStore.find(profiles, ProfileStore.dictationKey(all, profiles));
  }

  /** What to tell the person when a dictation has nowhere to go, as a string resource; 0 when it can be sent. */
  int signInMessage() {
    Profile home = dictationProfile();
    if (home != null && home.hasSession()) return 0;
    return profileCount() == 0 ? R.string.dictation_need_signin : R.string.dictation_home_signed_out;
  }

  /** The signed-in, named profiles a dictation can call out: every one but the dictation profile. */
  private List<Profile> otherDictationProfiles() {
    Map<String, ?> all = context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE).getAll();
    List<Profile> profiles = ProfileStore.decode(all);
    String home = ProfileStore.dictationKey(all, profiles);
    List<Profile> others = new ArrayList<Profile>();
    for (Profile p : profiles) {
      if (p.hasSession() && p.label != null && !p.label.isEmpty() && !p.key().equals(home)) others.add(p);
    }
    return others;
  }

  /** Their names ("Work, ..."). */
  List<String> otherLabels() {
    List<String> labels = new ArrayList<String>();
    for (Profile p : otherDictationProfiles()) labels.add(p.label);
    return labels;
  }

  /** The words cleaned by that profile's server; null when it gives no text. Any answer but 200 throws. */
  String cleanAt(String label, String text, String targetApp) throws Exception {
    Map<String, Object> body = new LinkedHashMap<String, Object>();
    body.put("text", text);
    if (targetApp != null && !targetApp.isEmpty()) body.put("target_app", targetApp);
    for (Profile p : otherDictationProfiles()) {
      if (!p.label.equals(label)) continue;
      String answer = post(p, "api/v1/dictations/cleanup", MiniJson.write(body), 15000);
      return answer == null ? null : DictationCallout.field(answer, "text");
    }
    return null;
  }

  /** The record's words as heard, before this server's cleanup; null when the server does not send them. */
  static String rawText(String record) {
    return DictationCallout.field(record, "raw_text");
  }

  /**
   * Resolved once per request: the dictation profile's token and base origin,
   * both derived from ONE prefs snapshot. Two separate reads could straddle a
   * profile-store write and pair one profile's token with another's origin
   * (contract 13.9 pairing; fix round 1). Null token = not signed in.
   */
  private static final class DictationTarget {
    final String token;
    final String base;

    DictationTarget(Profile p) {
      this.token = p.sessionToken;
      String origin = p.originFor(p.lastPath);
      this.base = origin == null || origin.isEmpty() ? null
          : (origin.endsWith("/") ? origin : origin + "/");
    }

    boolean signedIn() {
      return token != null && !token.isEmpty();
    }
  }

  private DictationTarget dictationTarget() {
    Profile p = dictationProfile();
    return p == null ? null : new DictationTarget(p);
  }

  /** The profile live mode works with: chosen when it was switched on, moved only when that server says elsewhere. */
  private volatile String kept;

  /**
   * Live voice control works with the profile that has the phone, whichever one is open in the app (operator, 27 Dec
   * 2026): the open one until its server has said that live mode does not run there. Never the dictation one.
   */
  private Profile openProfile() {
    Map<String, ?> all = context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE).getAll();
    List<Profile> profiles = ProfileStore.decode(all);
    String had = kept;
    Profile p = had == null ? null : ProfileStore.find(profiles, had);
    return p != null ? p : ProfileStore.find(profiles,
        ProfileStore.liveKey(profiles, ProfileStore.currentKey(all, profiles), liveOff(all)));
  }

  /** A copy of the stored set: the one prefs returns must not be changed. */
  private static Set<String> liveOff(Map<String, ?> all) {
    Set<String> off = new HashSet<String>();
    Object stored = all.get(ProfileStore.KEY_LIVE_OFF);
    if (stored instanceof Set) for (Object key : (Set<?>) stored) off.add(String.valueOf(key));
    return off;
  }

  /** Taken to another profile's work, live mode goes on with the one that has the phone (operator, 27 Dec 2026). */
  void keepOpen() {
    Profile p = openProfile();
    kept = p == null ? null : p.key();
  }

  /** The key of the profile live mode works with, else "". */
  String openKey() {
    Profile p = openProfile();
    return p == null ? "" : p.key();
  }

  /** The key of the profile open in the app, else "". */
  String appKey() {
    Map<String, ?> all = context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE).getAll();
    return ProfileStore.currentKey(all, ProfileStore.decode(all));
  }

  int profileCount() {
    return ProfileStore.decode(context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE).getAll()).size();
  }

  /**
   * That profile's server says live mode does not run there (operator, 27 Dec 2026). It is remembered for the next
   * start. true when live mode works with another profile now, so the request is worth sending again.
   */
  synchronized boolean elsewhere(String key) {
    if (key == null || key.isEmpty()) return false;
    SharedPreferences prefs = context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE);
    Map<String, ?> all = prefs.getAll();
    Set<String> off = liveOff(all);
    if (off.add(key)) prefs.edit().putStringSet(ProfileStore.KEY_LIVE_OFF, off).apply();
    // The other thread moved it already.
    if (kept != null && !kept.equals(key)) return true;
    List<Profile> profiles = ProfileStore.decode(all);
    String next = ProfileStore.liveKey(profiles, key, off);
    if (next.equals(key)) {
      // Every other one is ruled out too, perhaps from before the setting was moved: only this answer counts now, and
      // the others are asked again. The caller bounds the rounds.
      off.clear();
      off.add(key);
      prefs.edit().putStringSet(ProfileStore.KEY_LIVE_OFF, off).apply();
      next = ProfileStore.liveKey(profiles, key, off);
      if (next.equals(key)) return false;
    }
    kept = next;
    return true;
  }

  /** Its server runs live mode again: from the next start on it is used. */
  synchronized void runsAgain(String key) {
    SharedPreferences prefs = context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE);
    Set<String> off = liveOff(prefs.getAll());
    if (off.remove(key)) prefs.edit().putStringSet(ProfileStore.KEY_LIVE_OFF, off).apply();
  }

  /** The other one of two, when it is signed in; else null. */
  private Profile otherProfile() {
    Map<String, ?> all = context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE).getAll();
    List<Profile> profiles = ProfileStore.decode(all);
    Profile open = openProfile();
    Profile other = open == null ? null : ProfileStore.find(profiles, ProfileStore.otherProfileKey(profiles, open.key()));
    return other == null || !other.hasSession() || other.label == null || other.label.isEmpty() ? null : other;
  }

  String otherLabel() {
    Profile p = otherProfile();
    return p == null ? "" : p.label;
  }

  String otherKey() {
    Profile p = otherProfile();
    return p == null ? "" : p.key();
  }

  /** Its name when there is more than one to tell apart, else "". */
  String openLabel() {
    Map<String, ?> all = context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE).getAll();
    Profile p = openProfile();
    return p == null || p.label == null || ProfileStore.decode(all).size() < 2 ? "" : p.label;
  }

  /**
   * Live voice control (LiveModeService): one JSON POST to the profile that has the
   * phone, whichever one is open in the app (operator, 27 Dec 2026). The answer's
   * text; null when nobody is signed in; any answer but 200 throws.
   */
  String postJson(String path, String json, int readMs) throws Exception {
    return post(openProfile(), path, json, readMs);
  }

  /** The same to the profile the caller names, so that two threads each know who answered. */
  String postJson(String key, String path, String json, int readMs) throws Exception {
    Map<String, ?> all = context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE).getAll();
    return post(ProfileStore.find(ProfileStore.decode(all), key), path, json, readMs);
  }

  /** The same to the other profile's assistant: a request that is not for the one live mode works with. */
  String postOther(String path, String json, int readMs) throws Exception {
    return post(otherProfile(), path, json, readMs);
  }

  /** The open profile is reached at its own address, not through the relay: quick hands needs that. */
  boolean direct() {
    Profile p = openProfile();
    return p != null && p.directOrigin != null && !p.directOrigin.isEmpty()
        && p.directOrigin.equals(p.originFor(p.lastPath));
  }

  /** postJson over a connection that is kept: the answer is read to its end and nothing is disconnected. */
  String postKept(String key, String path, String json, int readMs) throws Exception {
    Map<String, ?> all = context.getSharedPreferences(ProfileStore.PREFS, Context.MODE_PRIVATE).getAll();
    Profile p = ProfileStore.find(ProfileStore.decode(all), key);
    DictationTarget t = p == null ? null : new DictationTarget(p);
    if (t == null || !t.signedIn()) return null;
    if (t.base == null) throw new IllegalStateException("dictation profile has no origin");
    HttpURLConnection conn = (HttpURLConnection) new URL(t.base + path).openConnection();
    conn.setConnectTimeout(8000);
    conn.setReadTimeout(readMs);
    conn.setRequestMethod("POST");
    conn.setRequestProperty("Authorization", "Bearer " + t.token);
    conn.setRequestProperty("Content-Type", "application/json");
    conn.setRequestProperty("Connection", "keep-alive");
    conn.setDoOutput(true);
    byte[] body = json.getBytes(java.nio.charset.StandardCharsets.UTF_8);
    conn.setFixedLengthStreamingMode(body.length);
    java.io.OutputStream out = conn.getOutputStream();
    out.write(body);
    out.close();
    int code = conn.getResponseCode();
    if (code != 200) throw new java.io.IOException("HTTP " + code);
    return readAll(conn.getInputStream());
  }

  private static String post(Profile open, String path, String json, int readMs) throws Exception {
    DictationTarget t = open == null ? null : new DictationTarget(open);
    if (t == null || !t.signedIn()) return null;
    if (t.base == null) throw new IllegalStateException("dictation profile has no origin");
    HttpURLConnection conn = (HttpURLConnection) new URL(t.base + path).openConnection();
    try {
      conn.setConnectTimeout(8000);
      conn.setReadTimeout(readMs);
      conn.setRequestMethod("POST");
      conn.setRequestProperty("Authorization", "Bearer " + t.token);
      conn.setRequestProperty("Content-Type", "application/json");
      conn.setDoOutput(true);
      byte[] body = json.getBytes(java.nio.charset.StandardCharsets.UTF_8);
      conn.setFixedLengthStreamingMode(body.length);
      java.io.OutputStream out = conn.getOutputStream();
      out.write(body);
      out.close();
      int code = conn.getResponseCode();
      if (code != 200) throw new java.io.IOException("HTTP " + code);
      return readAll(conn.getInputStream());
    } finally {
      conn.disconnect();
    }
  }

  /**
   * Multipart POST of one field named "audio" with the Bearer session token.
   * Returns the dictation id, or null when the operator has not signed in
   * (the caller decides how to surface that).
   */
  public String upload(File audioFile, long durationMs, String targetApp) throws Exception {
    DictationTarget t = dictationTarget();
    if (t == null || !t.signedIn()) return null;
    if (t.base == null) throw new IllegalStateException("dictation profile has no origin");
    String token = t.token;
    String base = t.base;

    StringBuilder url = new StringBuilder(base).append("api/v1/dictations");
    if (durationMs > 0) {
      url.append("?duration_ms=").append(durationMs);
    } else {
      url.append("?");
    }
    if (targetApp != null && !targetApp.isEmpty()) {
      try {
        String encoded = java.net.URLEncoder.encode(targetApp, StandardCharsets.UTF_8.name());
        url.append("&target_app=").append(encoded);
      } catch (Exception e) {
        // Never fail upload for encoding issues
      }
    }

    String boundary = "----VoiceInboxDictation" + System.currentTimeMillis();

    HttpURLConnection conn = null;
    try {
      conn = (HttpURLConnection) new URL(url.toString()).openConnection();
      conn.setRequestMethod("POST");
      conn.setConnectTimeout(HTTP_TIMEOUT_MS);
      conn.setReadTimeout(HTTP_TIMEOUT_MS);
      conn.setDoOutput(true);
      conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=" + boundary);
      conn.setRequestProperty("Authorization", "Bearer " + token);
      conn.setFixedLengthStreamingMode((long) multipartLength(audioFile, boundary));

      OutputStream out = conn.getOutputStream();
      writeMultipart(out, audioFile, boundary);
      out.flush();
      out.close();

      int code = conn.getResponseCode();
      String body = readAll(code >= 400 ? conn.getErrorStream() : conn.getInputStream());
      if (code < 200 || code >= 300) {
        throw new IllegalStateException("upload HTTP " + code + ": " + body);
      }
      Matcher m = ID_PATTERN.matcher(body);
      return m.find() ? m.group(1) : null;
    } finally {
      if (conn != null) conn.disconnect();
    }
  }

  /** GET /api/v1/dictations/<id>; null on a non-2xx response. */
  public String getRecord(String id) throws Exception {
    DictationTarget t = dictationTarget();
    if (t == null || !t.signedIn()) return null;
    if (t.base == null) return null;
    String token = t.token;
    String base = t.base;

    HttpURLConnection conn = null;
    try {
      conn = (HttpURLConnection) new URL(base + "api/v1/dictations/" + id).openConnection();
      conn.setRequestMethod("GET");
      conn.setConnectTimeout(HTTP_TIMEOUT_MS);
      conn.setReadTimeout(HTTP_TIMEOUT_MS);
      conn.setRequestProperty("Authorization", "Bearer " + token);
      int code = conn.getResponseCode();
      if (code < 200 || code >= 300) return null;
      return readAll(conn.getInputStream());
    } finally {
      if (conn != null) conn.disconnect();
    }
  }

  /** The record's "state" field, or "" when absent/unparsable. */
  public static String recordState(String record) {
    if (record == null) return "";
    Matcher sm = STATE_PATTERN.matcher(record);
    return sm.find() ? sm.group(1) : "";
  }

  /** Pull "text" out of a done record (null when not done or empty). */
  public static String extractText(String record) {
    if (!"done".equals(recordState(record))) return null;
    Matcher tm = TEXT_PATTERN.matcher(record);
    if (!tm.find()) return null;
    String raw = tm.group(1);
    // Unescape the JSON string's own escapes (quote, backslash, newline, tab, unicode).
    StringBuilder sb = new StringBuilder(raw.length());
    for (int i = 0; i < raw.length(); i++) {
      char c = raw.charAt(i);
      if (c == '\\' && i + 1 < raw.length()) {
        char next = raw.charAt(++i);
        switch (next) {
          case 'n': sb.append('\n'); break;
          case 't': sb.append('\t'); break;
          case 'r': sb.append('\r'); break;
          case 'b': sb.append('\b'); break;
          case 'f': sb.append('\f'); break;
          case 'u':
            if (i + 4 < raw.length()) {
              try {
                sb.append((char) Integer.parseInt(raw.substring(i + 1, i + 5), 16));
                i += 4;
              } catch (NumberFormatException nfe) {
                sb.append('u');
              }
            } else {
              sb.append('u');
            }
            break;
          default: sb.append(next); break; // \" \\ \/
        }
      } else {
        sb.append(c);
      }
    }
    String text = sb.toString().trim();
    return text.isEmpty() ? null : text;
  }

  private long multipartLength(File audioFile, String boundary) throws Exception {
    long size = 0;
    size += ("--" + boundary + "\r\n"
        + "Content-Disposition: form-data; name=\"audio\"; filename=\""
        + audioFile.getName() + "\"\r\n"
        + "Content-Type: audio/mp4\r\n"
        + "\r\n").getBytes(StandardCharsets.UTF_8).length;
    size += audioFile.length();
    size += ("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8).length;
    return size;
  }

  private void writeMultipart(OutputStream out, File audioFile, String boundary)
      throws Exception {
    out.write(("--" + boundary + "\r\n"
        + "Content-Disposition: form-data; name=\"audio\"; filename=\""
        + audioFile.getName() + "\"\r\n"
        + "Content-Type: audio/mp4\r\n"
        + "\r\n").getBytes(StandardCharsets.UTF_8));
    InputStream in = new FileInputStream(audioFile);
    try {
      byte[] buf = new byte[64 * 1024];
      int n;
      while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
    } finally {
      in.close();
    }
    out.write(("\r\n--" + boundary + "--\r\n").getBytes(StandardCharsets.UTF_8));
  }

  private static String readAll(InputStream in) throws Exception {
    if (in == null) return "";
    ByteArrayOutputStream bos = new ByteArrayOutputStream();
    byte[] buf = new byte[8 * 1024];
    int n;
    try {
      while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
    } finally {
      in.close();
    }
    return new String(bos.toByteArray(), StandardCharsets.UTF_8);
  }
}
