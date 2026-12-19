package com.personalagentos.voiceinbox;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Bundle;

/**
 * Switches live voice control on or off and goes away: what the app icon's
 * long-press shortcut and the notification's button open. It has no screen of its
 * own; an app in front may start a microphone service, a shortcut alone may not.
 */
public class LiveModeActivity extends Activity {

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
    LiveModeService.toggle(this);
    finish();
  }
}
