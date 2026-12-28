package com.personalagentos.voiceinbox;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.WindowManager;

/**
 * Has no screen of its own. A microphone service may only start while the app is seen, so after a restart or an
 * update this starts WakeService and goes away. With EXTRA_LIGHT it instead turns the screen on for a hands-free
 * session on a phone that is trusted (unlocked, but dark or showing the keyguard).
 */
public class WakeStartActivity extends Activity {

  static final String EXTRA_LIGHT = "light";
  private static final long LIGHT_MS = 2_000;

  static void open(Context context, boolean light) {
    try {
      context.startActivity(new Intent(context, WakeStartActivity.class)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra(EXTRA_LIGHT, light));
    } catch (RuntimeException e) {
      Log.w("VoiceInbox", "wake: cannot open the start screen: " + e.getClass().getSimpleName());
    }
  }

  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    if (!getIntent().getBooleanExtra(EXTRA_LIGHT, false)) {
      WakeService.start(this);
      finish();
      return;
    }
    if (Build.VERSION.SDK_INT >= 27) {
      setShowWhenLocked(true);
      setTurnScreenOn(true);
    } else {
      getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
    }
    getSystemService(KeyguardManager.class).requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
      @Override
      public void onDismissSucceeded() {
        finish();
      }

      @Override
      public void onDismissCancelled() {
        finish();
      }

      @Override
      public void onDismissError() {
        finish();
      }
    });
    new Handler(Looper.getMainLooper()).postDelayed(new Runnable() {
      @Override
      public void run() {
        finish();
      }
    }, LIGHT_MS);
  }
}
