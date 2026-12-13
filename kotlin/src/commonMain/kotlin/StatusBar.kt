package dev.molecule

enum class StatusBarStyle(
  val wire: String,
) {
  Dark("dark"),
  Light("light"),
  Default("default"),
}

enum class StatusBarAnimation(
  val wire: String,
) {
  None("none"),
  Fade("fade"),
  Slide("slide"),
}

data class StatusBarConfig(
  val backgroundColor: String? = null,
  val style: StatusBarStyle? = null,
  val visible: Boolean? = null,
  val overlaysWebView: Boolean? = null,
)

data class StatusBarState(
  val visible: Boolean,
  val backgroundColor: String,
  val style: StatusBarStyle,
  val overlaysWebView: Boolean,
  val height: Int,
)

data class StatusBarCapabilities(
  val supported: Boolean,
  val canSetBackgroundColor: Boolean,
  val canSetStyle: Boolean,
  val canSetVisibility: Boolean,
  val canSetOverlay: Boolean,
  val supportsAnimation: Boolean,
)

interface StatusBarProvider {
  suspend fun setBackgroundColor(color: String)

  suspend fun setStyle(style: StatusBarStyle)

  suspend fun show(animation: StatusBarAnimation? = null)

  suspend fun hide(animation: StatusBarAnimation? = null)

  suspend fun setOverlaysWebView(overlay: Boolean)

  suspend fun getState(): StatusBarState

  suspend fun getHeight(): Int

  suspend fun configure(config: StatusBarConfig)

  suspend fun getCapabilities(): StatusBarCapabilities
}

val statusBarKey = Key<StatusBarProvider>("status-bar")

enum class StatusBarPresetName {
  Light,
  Dark,
  Transparent,
  Hidden,
}

object StatusBarPresets {
  val light =
    StatusBarConfig(
      backgroundColor = "#ffffff",
      style = StatusBarStyle.Dark,
      visible = true,
      overlaysWebView = false,
    )

  val dark =
    StatusBarConfig(
      backgroundColor = "#000000",
      style = StatusBarStyle.Light,
      visible = true,
      overlaysWebView = false,
    )

  val transparent =
    StatusBarConfig(
      backgroundColor = "#00000000",
      style = StatusBarStyle.Light,
      visible = true,
      overlaysWebView = true,
    )

  val hidden =
    StatusBarConfig(
      visible = false,
    )

  fun byName(preset: StatusBarPresetName): StatusBarConfig =
    when (preset) {
      StatusBarPresetName.Light -> light
      StatusBarPresetName.Dark -> dark
      StatusBarPresetName.Transparent -> transparent
      StatusBarPresetName.Hidden -> hidden
    }
}

suspend fun applyStatusBarPreset(
  provider: StatusBarProvider,
  preset: StatusBarPresetName,
) {
  provider.configure(StatusBarPresets.byName(preset))
}

suspend fun setLightStatusBarTheme(
  provider: StatusBarProvider,
  backgroundColor: String = "#ffffff",
) {
  provider.configure(
    StatusBarConfig(
      backgroundColor = backgroundColor,
      style = StatusBarStyle.Dark,
    ),
  )
}

suspend fun setDarkStatusBarTheme(
  provider: StatusBarProvider,
  backgroundColor: String = "#000000",
) {
  provider.configure(
    StatusBarConfig(
      backgroundColor = backgroundColor,
      style = StatusBarStyle.Light,
    ),
  )
}

fun isLightHexColor(color: String): Boolean {
  val hex = color.removePrefix("#")
  if (hex.length < 6) return false
  val r = hex.substring(0, 2).toIntOrNull(16) ?: return false
  val g = hex.substring(2, 4).toIntOrNull(16) ?: return false
  val b = hex.substring(4, 6).toIntOrNull(16) ?: return false
  val luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0
  return luminance > 0.5
}

suspend fun matchStatusBarColor(
  provider: StatusBarProvider,
  color: String,
) {
  val style = if (isLightHexColor(color)) StatusBarStyle.Dark else StatusBarStyle.Light
  provider.configure(
    StatusBarConfig(
      backgroundColor = color,
      style = style,
    ),
  )
}

const val SAFE_AREA_INSET_TOP = "env(safe-area-inset-top, 0px)"
