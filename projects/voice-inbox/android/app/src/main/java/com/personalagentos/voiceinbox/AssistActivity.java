package com.personalagentos.voiceinbox;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Bundle;

/**
 * What the phone's assistant gesture opens when Voice Inbox is chosen as the default digital assistant (30 Dec 2026).
 * Android lists an app there when it has an exported activity for ACTION_ASSIST. It has no screen of its own: it starts
 * the same hands-free talk as "Hey buddy" and goes away. A microphone service may only start while the app is seen.
 */
public class AssistActivity extends Activity {

  private static final int ASK_MIC = 1;

  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    if (state != null) return;
    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, ASK_MIC);
      return;
    }
    go();
  }

  @Override
  public void onRequestPermissionsResult(int code, String[] names, int[] results) {
    go();
  }

  private void go() {
    WakeService.assist(this);
    finish();
  }
}