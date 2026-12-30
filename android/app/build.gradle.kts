import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

// The version of VSC, from engine/CMakeLists.txt. 1.5.0 is 10500.
val vsc = Regex("""project\(VSCEngine VERSION (\d+)\.(\d+)\.(\d+)""").find(rootDir.resolve("../engine/CMakeLists.txt").readText())!!.destructured.toList().map { it.toInt() }

// Who signs a release is not in the repository: signing.properties has storeFile, storePassword,
// keyAlias and keyPassword. Without it, a release is signed for testing only.
val signing = rootDir.resolve("signing.properties").takeIf { it.exists() }?.let { f -> Properties().apply { f.inputStream().use(::load) } }

android {
    namespace = "com.felix.vsc.remote"
    compileSdk { version = release(37) { minorApiLevel = 2 } }
    defaultConfig {
        applicationId = "com.felix.vsc.remote"
        minSdk = 26
        targetSdk = 36                              // 37 needs ACCESS_LOCAL_NETWORK, asked for while pairing
        versionCode = vsc[0] * 10000 + vsc[1] * 100 + vsc[2]
        versionName = vsc.joinToString(".")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    signingConfigs {
        if (signing != null) create("release") {
            storeFile = rootDir.resolve(signing.getProperty("storeFile")); storePassword = signing.getProperty("storePassword")
            keyAlias = signing.getProperty("keyAlias"); keyPassword = signing.getProperty("keyPassword")
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = true; isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
    }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    buildFeatures { compose = true }
    dependenciesInfo { includeInApk = false; includeInBundle = false }
    lint {
        warningsAsErrors = true
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "OldTargetApi")
        disable += setOf("UnusedAttribute", "InsecureBaseConfiguration")               // older Androids ignore them; HTTP is meant, see network.xml
    }
}

composeCompiler { includeComposeMappingFile = false }                    // nobody collects crash reports of this app

dependencies {
    implementation(platform("androidx.compose:compose-bom:2026.12.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.13.0")
    implementation("com.google.zxing:core:3.5.3")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation(platform("androidx.compose:compose-bom:2026.12.00"))
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test:runner:1.7.0")
    debugImplementation("androidx.compose.ui:ui-test-manifest")
}
