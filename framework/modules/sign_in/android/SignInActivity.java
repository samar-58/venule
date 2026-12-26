package dev.venule.services;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import dev.venule.VenuleActivity;

/**
 * Where the browser goes when a sign-in is done. It shows nothing: it hands the address over and brings the app back, which
 * closes the browser's tab on top of it. The app's other links never come here, and this one never reaches
 * {@code watch_links}. Any app can send something here, so nothing in it is believed yet.
 */
public final class SignInActivity extends Activity {
    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        Intent intent = getIntent();
        if (saved == null && Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null) {
            SignIn.answered(intent.getData().toString());
        }
        startActivity(new Intent(this, VenuleActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP));
        finish();
    }
}
