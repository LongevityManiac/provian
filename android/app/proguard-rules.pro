# Add project specific ProGuard rules here.
# By default, the flags in this file are appended to flags specified
# in /usr/local/Cellar/android-sdk/24.3.3/tools/proguard/proguard-android.txt
# You can edit the include path and order by changing the proguardFiles
# directive in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# react-native-reanimated
-keep class com.swmansion.reanimated.** { *; }
-keep class com.facebook.react.turbomodule.** { *; }

# Add any project specific keep options here:

# JNA's desktop AWT window handle is unavailable on Android.
-dontwarn java.awt.Component

# Expo record conversion reflects on Kotlin properties and constructors.
-keep class expo.modules.kotlin.records.** { *; }

# Google Drive backup (ProvianCloudKeychainSyncModule). The Google API client's JSON parser builds
# its model objects by reflection: it reads each field's @Key annotation and generic type and
# instantiates the declared class (FileList.files is a List<File>). Without these rules R8 strips
# the fields Drive's answers fill (File.id, File.name, FileList.files, FileList.nextPageToken),
# drops the generic signatures, and renames the classes, so every Drive read fails with
# "unable to create new instance of class ... because it is abstract".
-keepattributes Signature,InnerClasses,EnclosingMethod,RuntimeVisibleAnnotations,RuntimeVisibleParameterAnnotations,AnnotationDefault
-keep class com.google.api.services.drive.** { *; }
-keep class com.google.api.client.** { *; }
-keep class * extends com.google.api.client.json.GenericJson { *; }
-keep class * extends com.google.api.client.util.GenericData { *; }
-keepclassmembers class * {
    @com.google.api.client.util.Key <fields>;
}
-dontwarn com.google.api.client.**
-dontwarn com.google.api.services.drive.**
-dontwarn org.apache.http.**
-dontwarn javax.annotation.**
