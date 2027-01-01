# Keep WebView JS interface & JNI native methods
-keepclassmembers class com.foomini.android.FoominiBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepclassmembers class com.foomini.android.audio.UsbExclusiveDacManager {
    native <methods>;
}
