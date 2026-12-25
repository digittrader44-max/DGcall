"""Adds the DG calling plugin to the Android project that `npx cap add android` generates:
Kotlin support, the plugin + MainActivity, and the phone permissions. Fails loudly if the template changed."""
import pathlib, re, shutil, sys

A = pathlib.Path("android")
NATIVE = pathlib.Path("native")


def edit(path, fn):
    p = A / path
    s = p.read_text()
    t = fn(s)
    if t == s:
        sys.exit(f"patch.py: nothing changed in {path}")
    p.write_text(t)
    print(f"patched {path}")


# Kotlin: the Gradle plugin on the build classpath, applied to the app with the same JVM target as Capacitor's Java (21)
KOTLIN = "2.0.21"
edit("build.gradle", lambda s: re.sub(r"(\n(\s*)classpath ['\"]com\.android\.tools\.build:gradle:[^'\"]+['\"])",
                                      lambda m: f"{m.group(1)}\n{m.group(2)}classpath 'org.jetbrains.kotlin:kotlin-gradle-plugin:{KOTLIN}'", s, count=1))
edit("app/build.gradle", lambda s: s.replace("apply plugin: 'com.android.application'",
                                             "apply plugin: 'com.android.application'\napply plugin: 'kotlin-android'", 1)
     + "\nandroid {\n    kotlinOptions {\n        jvmTarget = '21'\n    }\n}\n")

# the plugin and the activity that registers it
pkg = A / "app/src/main/java/com/dg/call"
if not (pkg / "MainActivity.java").exists():
    sys.exit("patch.py: MainActivity.java not where expected (appId com.dg.call)")
shutil.copy(NATIVE / "DgCallPlugin.kt", pkg / "DgCallPlugin.kt")
shutil.copy(NATIVE / "MainActivity.java", pkg / "MainActivity.java")
print("copied DgCallPlugin.kt + MainActivity.java")

# permissions: place calls, read the call state / SIM list, read the call log (answered or not)
PERMS = """    <uses-permission android:name="android.permission.CALL_PHONE" />
    <uses-permission android:name="android.permission.READ_PHONE_STATE" />
    <uses-permission android:name="android.permission.READ_CALL_LOG" />
    <uses-feature android:name="android.hardware.telephony" android:required="false" />
</manifest>"""
edit("app/src/main/AndroidManifest.xml", lambda s: s.replace("</manifest>", PERMS, 1))
