# Keep JNI entry points, static callbacks, Expo module, and foreground service
# from being stripped or obfuscated by R8/ProGuard in release builds.
-keep class expo.modules.audiophilecore.NativeAudioCore { *; }
-keep class expo.modules.audiophilecore.AudiophileCoreModule { *; }
-keep class expo.modules.audiophilecore.AudiophilePlaybackService { *; }
-keep class expo.modules.audiophilecore.HardwareVolumeController { *; }

-keepclasseswithmembernames class * {
    native <methods>;
}
