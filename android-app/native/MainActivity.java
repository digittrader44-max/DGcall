package com.dg.call;

import android.os.Bundle;
import android.util.Log;
import com.getcapacitor.BridgeActivity;
import java.io.File;
import java.io.FileWriter;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // if the app ever crashes, keep the cause so the page can show it (and send it) on the next start
        final Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
        final File errFile = new File(getFilesDir(), DgCallPlugin.ERR_FILE);
        Thread.setDefaultUncaughtExceptionHandler((thread, ex) -> {
            try (FileWriter w = new FileWriter(errFile, true)) {
                w.write("[CRASH " + thread.getName() + "] " + Log.getStackTraceString(ex) + "\n");
            } catch (Throwable ignored) {
            }
            if (prev != null) prev.uncaughtException(thread, ex);
        });
        registerPlugin(DgCallPlugin.class);   // native SIM calling (DgCallPlugin.kt)
        super.onCreate(savedInstanceState);
    }
}
