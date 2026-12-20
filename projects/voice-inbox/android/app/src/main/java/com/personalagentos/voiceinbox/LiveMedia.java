package com.personalagentos.voiceinbox;

import android.content.ComponentName;
import android.content.Context;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaController;
import android.media.session.MediaSessionManager;
import android.media.session.PlaybackState;
import android.os.SystemClock;
import android.service.notification.NotificationListenerService;
import android.util.Log;
import java.util.List;

/**
 * Moves what plays, and the phone's sound, without a press (19 Dec 2026: "go to 1:30" became drags on a small
 * player's bar, which failed). A position is set through the playing app's own media controls, the ones the pull-down
 * panel shows; Android gives those only to an app with notification access, which is why this listener exists. It
 * reads no notification. The sound is the phone's media volume.
 */
public class LiveMedia extends NotificationListenerService {
  private static final String TAG = "LiveMedia";

  /** Notification access is on for this app. */
  static boolean allowed(Context context) {
    android.app.NotificationManager n = context.getSystemService(android.app.NotificationManager.class);
    return n != null && n.isNotificationListenerAccessGranted(new ComponentName(context, LiveMedia.class));
  }

  /** The app that plays, else the one that played last; null when none can be reached. */
  private static MediaController player(Context context) {
    if (!allowed(context)) return null;
    try {
      MediaSessionManager sessions = context.getSystemService(MediaSessionManager.class);
      List<MediaController> all = sessions.getActiveSessions(new ComponentName(context, LiveMedia.class));
      for (MediaController c : all) {
        PlaybackState s = c.getPlaybackState();
        if (s != null && s.getState() == PlaybackState.STATE_PLAYING) return c;
      }
      return all.isEmpty() ? null : all.get(0);
    } catch (SecurityException e) {
      Log.w(TAG, "no access to media sessions", e);
      return null;
    }
  }

  /**
   * to: a point in ms, or -1. by: ms forward (minus is back), used when to is -1 and share is -1. share: 0..1 of the
   * length, or -1. Returns "done", "no-access", "no-player" or "no-seek" (the app takes no position).
   */
  static String seek(Context context, long to, long by, double share) {
    if (!allowed(context)) return "no-access";
    MediaController c = player(context);
    if (c == null) return "no-player";
    PlaybackState s = c.getPlaybackState();
    if (s == null || (s.getActions() & PlaybackState.ACTION_SEEK_TO) == 0) return "no-seek";
    long length = -1;
    MediaMetadata meta = c.getMetadata();
    if (meta != null) length = meta.getLong(MediaMetadata.METADATA_KEY_DURATION);
    long now = s.getPosition();
    if (s.getState() == PlaybackState.STATE_PLAYING && s.getLastPositionUpdateTime() > 0) {
      now += (long) ((SystemClock.elapsedRealtime() - s.getLastPositionUpdateTime()) * s.getPlaybackSpeed());
    }
    long target = to >= 0 ? to : share >= 0 ? (length > 0 ? (long) (length * share) : -1) : now + by;
    if (target < 0 && share >= 0) return "no-seek";
    target = Math.max(0, length > 0 ? Math.min(target, length - 1000) : target);
    c.getTransportControls().seekTo(target);
    Log.i(TAG, "seek " + c.getPackageName() + " from " + now + " to " + target + " of " + length);
    return "done";
  }

  /**
   * to: 0..1 of the loudest, or -1. by: steps up (minus is down). mute: 1 mutes, 0 unmutes, -1 neither. times: a factor
   * of the level now ("half of what it is"), or -1; it moves at least one step that way.
   */
  static void volume(Context context, double to, int by, int mute, double times) {
    AudioManager audio = context.getSystemService(AudioManager.class);
    int stream = AudioManager.STREAM_MUSIC;
    if (mute >= 0) {
      audio.adjustStreamVolume(stream, mute == 1 ? AudioManager.ADJUST_MUTE : AudioManager.ADJUST_UNMUTE, AudioManager.FLAG_SHOW_UI);
      return;
    }
    if (times >= 0) {
      int max = audio.getStreamMaxVolume(stream), now = audio.getStreamVolume(stream);
      int target = (int) Math.round(now * times);
      if (target == now && times != 1) target = now + (times < 1 ? -1 : 1);
      audio.setStreamVolume(stream, Math.max(0, Math.min(max, target)), AudioManager.FLAG_SHOW_UI);
      Log.i(TAG, "volume from " + now + " times " + times + " to " + target + " of " + max);
      return;
    }
    if (to >= 0) {
      int max = audio.getStreamMaxVolume(stream);
      audio.setStreamVolume(stream, (int) Math.round(Math.max(0, Math.min(1, to)) * max), AudioManager.FLAG_SHOW_UI);
      return;
    }
    for (int i = 0; i < Math.abs(by); i++) {
      audio.adjustStreamVolume(stream, by > 0 ? AudioManager.ADJUST_RAISE : AudioManager.ADJUST_LOWER, i == Math.abs(by) - 1 ? AudioManager.FLAG_SHOW_UI : 0);
    }
  }
}
