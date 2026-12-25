plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

kotlin {
    jvmToolchain(21)
}

android {
    namespace = "com.localhub.app"
    compileSdk {
        version = release(37) {
            minorApiLevel = 1
        }
    }
    buildToolsVersion = "37.0.0"

    defaultConfig {
        applicationId = "com.localhub.app"
        minSdk = 30
        targetSdk = 37
        versionCode = 127
        versionName = "0.28.25"
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            // 分支測試版：gradlew assembleDebug -PtestLabel=<名稱>；versionCode 保持和正式版相同，才能來回切換
            providers.gradleProperty("testLabel").orNull?.let { versionNameSuffix = "-test.$it" }
        }
        release {
            optimization {
                enable = true
            }
        }
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }
}

dependencies {
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.material3)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.activity.compose)
    implementation(libs.lifecycle.viewmodel.compose)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.code.scanner)

    testImplementation(libs.junit)
    testImplementation(libs.org.json)
}
