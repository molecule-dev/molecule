import org.jetbrains.kotlin.gradle.ExperimentalWasmDsl

plugins {
  kotlin("multiplatform") version "2.2.21"
  id("org.jetbrains.kotlin.plugin.compose") version "2.2.21"
  id("org.jetbrains.compose") version "1.9.3"
}

kotlin {
  jvmToolchain(21)
  jvm()
  @OptIn(ExperimentalWasmDsl::class)
  wasmJs {
    // Keep private declaration identifiers independent of the scaffold checkout path.
    compilerOptions {
      freeCompilerArgs.add("-Xklib-relative-path-base=${project.projectDir.absolutePath}")
    }
    browser {
      commonWebpackConfig {
        outputFileName = "molecule.js"
      }
    }
    binaries.executable()
  }
  compilerOptions {
    allWarningsAsErrors.set(true)
  }
  sourceSets {
    commonMain.dependencies {
      implementation(compose.material3)
      implementation(compose.components.resources)
      implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
      implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
      implementation("org.jetbrains.kotlinx:kotlinx-datetime:0.7.1")
      implementation("io.github.g0dkar:qrcode-kotlin:4.5.0")
      implementation("io.ktor:ktor-client-core:3.3.2")
      implementation("io.ktor:ktor-client-websockets:3.3.2")
    }
    jvmMain.dependencies {
      implementation("com.ibm.icu:icu4j:77.1")
      implementation(compose.desktop.currentOs)
      implementation("org.xerial:sqlite-jdbc:3.50.3.0")
      implementation("io.ktor:ktor-client-cio:3.3.2")
    }
    wasmJsMain.dependencies {
      implementation("io.ktor:ktor-client-js:3.3.2")
    }
    commonTest.dependencies {
      implementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.10.2")
      implementation(kotlin("test"))
    }
    jvmTest.dependencies {
      implementation("com.google.zxing:core:3.5.3")
      implementation(compose.desktop.uiTestJUnit4)
      implementation("org.java-websocket:Java-WebSocket:1.6.0")
    }
  }
}

compose.desktop {
  application {
    mainClass = "dev.molecule.DesktopKt"
  }
}

compose.resources {
  packageOfResClass = "dev.molecule.resources"
}

tasks.named("check") {
  dependsOn("compileKotlinWasmJs")
}
