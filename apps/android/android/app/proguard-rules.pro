# ClipForge Studio — R8 / ProGuard rules.
#
# The release build runs `minifyEnabled true` + `shrinkResources true`, so the
# Capacitor bridge has to survive shrinking: the plugin classes are looked up
# reflectively from JavaScript, and nothing in the call graph mentions them.

# --- Capacitor -------------------------------------------------------------
-keep class com.getcapacitor.** { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod public *;
    @com.getcapacitor.PluginReturnValue public *;
}
-keep public class * extends com.getcapacitor.Plugin
-keep class com.getcapacitor.js.** { *; }
-dontwarn com.getcapacitor.**

# --- Capacitor bridge activity --------------------------------------------
# MainActivity is referenced from AndroidManifest.xml only.
-keep class app.clipforge.studio.MainActivity { *; }

# --- Cordova plugins ------------------------------------------------------
-keep class org.apache.cordova.** { *; }
-dontwarn org.apache.cordova.**

# --- WebView --------------------------------------------------------------
# The dashboard is a WebView app; keep the JavaScript interface intact.
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# --- Keep line numbers for readable crash reports -------------------------
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
