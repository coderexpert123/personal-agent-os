package com.personalagentos.voiceinbox;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.util.Log;

/** Whether the phone is connected to a car (Android Auto or Android Automotive), as the car app library asks it. */
final class CarLink {

  private static final Uri STATE = Uri.parse("content://androidx.car.app.connection");
  private static final String COLUMN = "CarConnectionState";
  private static final String UPDATED = "androidx.car.app.connection.action.CAR_CONNECTION_UPDATED";
  private static final long CACHE_MS = 3_000;

  private static volatile boolean connected;
  private static volatile long readAt = -CACHE_MS;
  private static boolean listening;

  private CarLink() {}

  static boolean connected(Context context) {
    listen(context.getApplicationContext());
    long now = SystemClock.elapsedRealtime();
    if (now - readAt < CACHE_MS) return connected;
    boolean in = false;
    try (Cursor cursor = context.getContentResolver().query(STATE, new String[]{COLUMN}, null, null, null)) {
      int column = cursor == null ? -1 : cursor.getColumnIndex(COLUMN);
      if (column >= 0 && cursor.moveToNext()) {
        int state = cursor.getInt(column);
        in = state == 1 || state == 2;
      }
    } catch (Exception e) {
      in = false;
    }
    connected = in;
    readAt = now;
    return in;
  }

  /** A change is read at once, not after the cache has run out. */
  private static synchronized void listen(Context app) {
    if (listening) return;
    listening = true;
    BroadcastReceiver changed = new BroadcastReceiver() {
      @Override
      public void onReceive(Context context, Intent intent) {
        readAt = -CACHE_MS;
      }
    };
    try {
      if (Build.VERSION.SDK_INT >= 33) app.registerReceiver(changed, new IntentFilter(UPDATED), Context.RECEIVER_EXPORTED);
      else app.registerReceiver(changed, new IntentFilter(UPDATED));
    } catch (RuntimeException e) {
      Log.w("VoiceInbox", "wake: no car updates: " + e.getClass().getSimpleName());
    }
  }
}
