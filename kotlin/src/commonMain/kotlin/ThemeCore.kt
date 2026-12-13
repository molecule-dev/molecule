package dev.molecule

enum class ThemeMode { Light, Dark }

data class ThemeColors(
  val background: String,
  val backgroundSecondary: String,
  val backgroundTertiary: String,
  val surface: String,
  val surfaceSecondary: String,
  val surfaceTertiary: String,
  val text: String,
  val textSecondary: String,
  val textTertiary: String,
  val textInverse: String,
  val primary: String,
  val primaryLight: String,
  val primaryDark: String,
  val secondary: String,
  val secondaryLight: String,
  val secondaryDark: String,
  val border: String,
  val borderSecondary: String,
  val borderFocus: String,
  val success: String,
  val successLight: String,
  val warning: String,
  val warningLight: String,
  val error: String,
  val errorLight: String,
  val info: String,
  val infoLight: String,
  val overlay: String,
  val shadow: String,
)

data class ThemeBreakpoints(
  val mobileS: String = "320px",
  val mobileM: String = "375px",
  val mobileL: String = "425px",
  val tablet: String = "768px",
  val laptop: String = "1024px",
  val laptopL: String = "1440px",
  val desktop: String = "2560px",
)

data class ThemeSpacing(
  val xs: String = "4px",
  val sm: String = "8px",
  val md: String = "16px",
  val lg: String = "24px",
  val xl: String = "32px",
  val xxl: String = "48px",
  val xxxl: String = "64px",
)

data class ThemeFontFamily(
  val sans: String = "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
  val serif: String = "Georgia, Cambria, 'Times New Roman', Times, serif",
  val mono: String = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
)

data class ThemeFontSize(
  val xs: String = "0.75rem",
  val sm: String = "0.875rem",
  val base: String = "1rem",
  val lg: String = "1.125rem",
  val xl: String = "1.25rem",
  val xxl: String = "1.5rem",
  val xxxl: String = "1.875rem",
  val xxxxl: String = "2.25rem",
  val xxxxxl: String = "3rem",
)

data class ThemeFontWeight(
  val light: Int = 300,
  val normal: Int = 400,
  val medium: Int = 500,
  val semibold: Int = 600,
  val bold: Int = 700,
)

data class ThemeLineHeight(
  val tight: Double = 1.25,
  val normal: Double = 1.5,
  val relaxed: Double = 1.75,
)

data class ThemeTypography(
  val fontFamily: ThemeFontFamily = ThemeFontFamily(),
  val fontSize: ThemeFontSize = ThemeFontSize(),
  val fontWeight: ThemeFontWeight = ThemeFontWeight(),
  val lineHeight: ThemeLineHeight = ThemeLineHeight(),
)

data class ThemeBorderRadius(
  val none: String = "0px",
  val sm: String = "4px",
  val md: String = "8px",
  val lg: String = "12px",
  val xl: String = "16px",
  val full: String = "9999px",
)

data class ThemeShadows(
  val none: String = "none",
  val sm: String = "0 1px 2px 0 rgba(0, 0, 0, 0.05)",
  val md: String = "0 4px 6px -1px rgba(0, 0, 0, 0.1)",
  val lg: String = "0 10px 15px -3px rgba(0, 0, 0, 0.1)",
  val xl: String = "0 20px 25px -5px rgba(0, 0, 0, 0.1)",
)

data class ThemeTransitions(
  val fast: String = "150ms ease",
  val normal: String = "250ms ease",
  val slow: String = "350ms ease",
)

data class ThemeZIndex(
  val base: Int = 0,
  val dropdown: Int = 1000,
  val sticky: Int = 1020,
  val fixed: Int = 1030,
  val modalBackdrop: Int = 1040,
  val modal: Int = 1050,
  val popover: Int = 1060,
  val tooltip: Int = 1070,
  val toast: Int = 1080,
)

data class AppTheme(
  val name: String,
  val mode: ThemeMode,
  val colors: ThemeColors,
  val breakpoints: ThemeBreakpoints = defaultBreakpoints,
  val spacing: ThemeSpacing = defaultSpacing,
  val typography: ThemeTypography = defaultTypography,
  val borderRadius: ThemeBorderRadius = defaultBorderRadius,
  val shadows: ThemeShadows = defaultShadows,
  val transitions: ThemeTransitions = defaultTransitions,
  val zIndex: ThemeZIndex = defaultZIndex,
)

val defaultBreakpoints = ThemeBreakpoints()
val defaultSpacing = ThemeSpacing()
val defaultTypography = ThemeTypography()
val defaultBorderRadius = ThemeBorderRadius()
val defaultShadows = ThemeShadows()
val defaultTransitions = ThemeTransitions()
val defaultZIndex = ThemeZIndex()

val lightColors =
  ThemeColors(
    background = "#ffffff",
    backgroundSecondary = "#f9fafb",
    backgroundTertiary = "#f3f4f6",
    surface = "#ffffff",
    surfaceSecondary = "#f9fafb",
    surfaceTertiary = "#f3f4f6",
    text = "#111827",
    textSecondary = "#4b5563",
    textTertiary = "#9ca3af",
    textInverse = "#ffffff",
    primary = "#4f46e5",
    primaryLight = "#eef2ff",
    primaryDark = "#3730a3",
    secondary = "#0f766e",
    secondaryLight = "#f0fdfa",
    secondaryDark = "#115e59",
    border = "#e5e7eb",
    borderSecondary = "#d1d5db",
    borderFocus = "#4f46e5",
    success = "#16a34a",
    successLight = "#dcfce7",
    warning = "#d97706",
    warningLight = "#fef3c7",
    error = "#dc2626",
    errorLight = "#fee2e2",
    info = "#2563eb",
    infoLight = "#dbeafe",
    overlay = "rgba(0, 0, 0, 0.5)",
    shadow = "rgba(0, 0, 0, 0.1)",
  )

val darkColors =
  ThemeColors(
    background = "#0f172a",
    backgroundSecondary = "#1e293b",
    backgroundTertiary = "#334155",
    surface = "#1e293b",
    surfaceSecondary = "#334155",
    surfaceTertiary = "#475569",
    text = "#f8fafc",
    textSecondary = "#cbd5e1",
    textTertiary = "#94a3b8",
    textInverse = "#0f172a",
    primary = "#818cf8",
    primaryLight = "#312e81",
    primaryDark = "#6366f1",
    secondary = "#2dd4bf",
    secondaryLight = "#134e4a",
    secondaryDark = "#14b8a6",
    border = "#334155",
    borderSecondary = "#475569",
    borderFocus = "#818cf8",
    success = "#22c55e",
    successLight = "#14532d",
    warning = "#f59e0b",
    warningLight = "#78350f",
    error = "#ef4444",
    errorLight = "#7f1d1d",
    info = "#3b82f6",
    infoLight = "#1e3a8a",
    overlay = "rgba(0, 0, 0, 0.7)",
    shadow = "rgba(0, 0, 0, 0.4)",
  )

val lightTheme = AppTheme(name = "light", mode = ThemeMode.Light, colors = lightColors)
val darkTheme = AppTheme(name = "dark", mode = ThemeMode.Dark, colors = darkColors)

fun createLightTheme(
  name: String = lightTheme.name,
  colors: ThemeColors = lightTheme.colors,
  breakpoints: ThemeBreakpoints = lightTheme.breakpoints,
  spacing: ThemeSpacing = lightTheme.spacing,
  typography: ThemeTypography = lightTheme.typography,
  borderRadius: ThemeBorderRadius = lightTheme.borderRadius,
  shadows: ThemeShadows = lightTheme.shadows,
  transitions: ThemeTransitions = lightTheme.transitions,
  zIndex: ThemeZIndex = lightTheme.zIndex,
): AppTheme =
  AppTheme(
    name = name,
    mode = ThemeMode.Light,
    colors = colors,
    breakpoints = breakpoints,
    spacing = spacing,
    typography = typography,
    borderRadius = borderRadius,
    shadows = shadows,
    transitions = transitions,
    zIndex = zIndex,
  )

fun createDarkTheme(
  name: String = darkTheme.name,
  colors: ThemeColors = darkTheme.colors,
  breakpoints: ThemeBreakpoints = darkTheme.breakpoints,
  spacing: ThemeSpacing = darkTheme.spacing,
  typography: ThemeTypography = darkTheme.typography,
  borderRadius: ThemeBorderRadius = darkTheme.borderRadius,
  shadows: ThemeShadows = darkTheme.shadows,
  transitions: ThemeTransitions = darkTheme.transitions,
  zIndex: ThemeZIndex = darkTheme.zIndex,
): AppTheme =
  AppTheme(
    name = name,
    mode = ThemeMode.Dark,
    colors = colors,
    breakpoints = breakpoints,
    spacing = spacing,
    typography = typography,
    borderRadius = borderRadius,
    shadows = shadows,
    transitions = transitions,
    zIndex = zIndex,
  )

interface ThemeProvider {
  fun getTheme(): AppTheme

  fun setTheme(theme: AppTheme)

  fun setTheme(name: String)

  fun toggleMode()

  fun subscribe(listener: (AppTheme) -> Unit): () -> Unit

  fun getThemes(): List<AppTheme> = emptyList()

  fun getServerTheme(): AppTheme? = null
}

class InMemoryThemeProvider(
  initialThemes: List<AppTheme> = listOf(lightTheme, darkTheme),
  initialTheme: AppTheme = initialThemes.first(),
  private val serverTheme: AppTheme? = null,
) : ThemeProvider {
  private val themes = linkedMapOf<String, AppTheme>()
  private var current: AppTheme = initialTheme
  private val listeners = mutableListOf<(AppTheme) -> Unit>()

  init {
    for (t in initialThemes) themes[t.name] = t
    if (initialTheme.name !in themes) themes[initialTheme.name] = initialTheme
  }

  override fun getTheme(): AppTheme = current

  override fun setTheme(theme: AppTheme) {
    themes[theme.name] = theme
    current = theme
    listeners.toList().forEach { it(current) }
  }

  override fun setTheme(name: String) {
    val found = themes[name] ?: throw IllegalArgumentException("Unknown theme '$name'")
    setTheme(found)
  }

  override fun toggleMode() {
    val targetMode = if (current.mode == ThemeMode.Light) ThemeMode.Dark else ThemeMode.Light
    val next = themes.values.firstOrNull { it.mode == targetMode } ?: if (targetMode == ThemeMode.Dark) darkTheme else lightTheme
    setTheme(next)
  }

  override fun subscribe(listener: (AppTheme) -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  override fun getThemes(): List<AppTheme> = themes.values.toList()

  override fun getServerTheme(): AppTheme? = serverTheme
}

val themeProviderKey = Key<ThemeProvider>("theme-provider")

fun Registry.setThemeProvider(provider: ThemeProvider) = bond(themeProviderKey, provider)

fun Registry.getThemeProvider(): ThemeProvider? = get(themeProviderKey)

fun Registry.hasThemeProvider(): Boolean = isBonded(themeProviderKey)
