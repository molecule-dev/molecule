plugins {
  kotlin("multiplatform") version "2.2.21"
  id("org.jetbrains.kotlin.plugin.compose") version "2.2.21"
  id("org.jetbrains.compose") version "1.9.3"
  id("com.android.application") version "8.10.1"
}

kotlin {
  androidTarget {
    compilerOptions.jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  }
  compilerOptions {
    allWarningsAsErrors.set(true)
  }
  sourceSets {
    commonMain {
      kotlin.srcDir("../src/commonMain/kotlin")
      dependencies {
        implementation(compose.material3)
        implementation(compose.components.resources)
        implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
        implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
        implementation("org.jetbrains.kotlinx:kotlinx-datetime:0.7.1")
        implementation("io.github.g0dkar:qrcode-kotlin:4.5.0")
        implementation("io.ktor:ktor-client-core:3.3.2")
        implementation("io.ktor:ktor-client-websockets:3.3.2")
      }
    }
    androidMain.get().kotlin.srcDir("../src/jvmMain/kotlin/crypto")
    androidMain.get().kotlin.srcDir("../src/jvmMain/kotlin/dates")
    androidMain.get().kotlin.srcDir("../src/jvmMain/kotlin/files")
    androidMain.dependencies {
      implementation("com.ibm.icu:icu4j:77.1")
      implementation("androidx.activity:activity-compose:1.10.1")
      implementation("io.ktor:ktor-client-okhttp:3.3.2")
    }
  }
}

compose.resources {
  packageOfResClass = "dev.molecule.resources"
  customDirectory(
    sourceSetName = "commonMain",
    directoryProvider = provider { layout.projectDirectory.dir("../src/commonMain/composeResources") },
  )
}

android {
  namespace = "dev.molecule"
  compileSdk = 35
  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
  defaultConfig {
    applicationId = "dev.molecule.app"
    minSdk = 26
    targetSdk = 35
    versionCode = 1
    versionName = "1.0"
    val api = providers.gradleProperty("apiBase").orElse("https://10.0.2.2:4000/api").get()
    require(api.matches(Regex("https://[a-zA-Z0-9._:/-]+")))
    buildConfigField("String", "API_BASE", "\"$api\"")
  }
  buildFeatures {
    buildConfig = true
    compose = true
  }
  packaging.resources.excludes += "META-INF/INDEX.LIST"
}
