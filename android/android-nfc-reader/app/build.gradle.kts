plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.diemdanh.nfcreader"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.diemdanh.nfcreader"
        minSdk = 24
        targetSdk = 34
        versionCode = 1
        versionName = "1.0"

        // Token chia sẻ với NFC bridge (đặt NFC_BRIDGE_TOKEN ở server).
        // Truyền khi build: gradlew assembleDebug -PnfcBridgeToken=... 
        // hoặc đặt biến môi trường NFC_BRIDGE_TOKEN.
        val nfcBridgeToken = (project.findProperty("nfcBridgeToken") as String?)
            ?: System.getenv("NFC_BRIDGE_TOKEN")
            ?: ""
        val escapedToken = nfcBridgeToken.replace("\\", "\\\\").replace("\"", "\\\"")
        buildConfigField("String", "NFC_BRIDGE_TOKEN", "\"$escapedToken\"")
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
}
