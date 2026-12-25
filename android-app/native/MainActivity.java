package com.dg.call;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(DgCallPlugin.class);   // native SIM calling (DgCallPlugin.kt)
        super.onCreate(savedInstanceState);
    }
}
