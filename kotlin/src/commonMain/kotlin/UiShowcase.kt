package dev.molecule

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

/** Visual variation specification for one UI component (`@molecule/app-ui-showcase`). */
data class ComponentShowcaseSpec(
  val name: String,
  val category: String,
  val propMatrix: Map<String, List<Any>> = emptyMap(),
  val defaultProps: Map<String, Any> = emptyMap(),
  val children: String? = null,
  val frameworks: List<String>? = null,
)

private val SHOWCASE_COLORS: List<Any> = listOf("primary", "secondary", "success", "warning", "error", "info")
private val SHOWCASE_SIZES: List<Any> = listOf("xs", "sm", "md", "lg", "xl")
private val SHOWCASE_DOM_FRAMEWORKS: List<String> = listOf("react", "vue", "svelte", "solid", "angular")

/**
 * Generates the Cartesian product of all prop values in [matrix] preserving insertion order.
 * An empty matrix returns `[emptyMap()]`; any axis with an empty value list yields `emptyList()`.
 */
fun generateShowcaseCombinations(matrix: Map<String, List<Any>>): List<Map<String, Any>> {
  if (matrix.isEmpty()) return listOf(emptyMap())
  var combinations: List<Map<String, Any>> = listOf(emptyMap())
  for ((key, values) in matrix) {
    if (values.isEmpty()) return emptyList()
    combinations =
      combinations.flatMap { existing ->
        values.map { value -> existing + (key to value) }
      }
  }
  return combinations
}

/** Full 45-entry showcase catalog matching `@molecule/app-ui-showcase`. */
val SHOWCASE_COMPONENTS: List<ComponentShowcaseSpec> =
  listOf(
    // Actions
    ComponentShowcaseSpec(
      name = "Button",
      category = "Actions",
      propMatrix =
        linkedMapOf(
          "variant" to listOf("solid", "outline", "ghost", "link"),
          "color" to SHOWCASE_COLORS,
          "size" to SHOWCASE_SIZES,
        ),
      children = "Button",
    ),
    // Form Inputs
    ComponentShowcaseSpec(
      name = "Input",
      category = "Form Inputs",
      propMatrix = linkedMapOf("size" to SHOWCASE_SIZES),
      defaultProps = mapOf("placeholder" to "Enter text..."),
    ),
    ComponentShowcaseSpec(
      name = "Input",
      category = "Form Inputs",
      propMatrix = linkedMapOf("error" to listOf("", "This field is required")),
      defaultProps = mapOf("placeholder" to "With error state", "size" to "md", "label" to "Label"),
    ),
    ComponentShowcaseSpec(
      name = "Textarea",
      category = "Form Inputs",
      propMatrix = linkedMapOf("size" to SHOWCASE_SIZES),
      defaultProps = mapOf("placeholder" to "Enter text...", "rows" to 3),
    ),
    ComponentShowcaseSpec(
      name = "Select",
      category = "Form Inputs",
      propMatrix = linkedMapOf("size" to SHOWCASE_SIZES),
      defaultProps = mapOf("placeholder" to "Select..."),
    ),
    ComponentShowcaseSpec(
      name = "Checkbox",
      category = "Form Inputs",
      propMatrix = linkedMapOf("checked" to listOf(false, true), "size" to listOf("sm", "md", "lg")),
      defaultProps = mapOf("label" to "Checkbox label"),
    ),
    ComponentShowcaseSpec(
      name = "RadioGroup",
      category = "Form Inputs",
      propMatrix = linkedMapOf("size" to listOf("sm", "md", "lg"), "direction" to listOf("horizontal", "vertical")),
      defaultProps = mapOf("value" to "a"),
    ),
    ComponentShowcaseSpec(
      name = "Switch",
      category = "Form Inputs",
      propMatrix =
        linkedMapOf(
          "checked" to listOf(false, true),
          "color" to SHOWCASE_COLORS,
          "size" to listOf("sm", "md", "lg"),
        ),
      defaultProps = mapOf("label" to "Toggle"),
    ),
    // Data Display
    ComponentShowcaseSpec(
      name = "Badge",
      category = "Data Display",
      propMatrix =
        linkedMapOf(
          "variant" to listOf("solid", "outline", "subtle"),
          "color" to SHOWCASE_COLORS,
          "size" to SHOWCASE_SIZES,
        ),
      children = "Badge",
    ),
    ComponentShowcaseSpec(
      name = "Avatar",
      category = "Data Display",
      propMatrix = linkedMapOf("size" to SHOWCASE_SIZES),
      defaultProps = mapOf("name" to "John Doe"),
    ),
    ComponentShowcaseSpec(
      name = "Table",
      category = "Data Display",
      propMatrix = linkedMapOf("bordered" to listOf(false, true), "striped" to listOf(false, true)),
      defaultProps = mapOf("rowKey" to "id", "size" to "md"),
    ),
    ComponentShowcaseSpec(
      name = "Tabs",
      category = "Data Display",
      propMatrix =
        linkedMapOf(
          "variant" to listOf("line", "enclosed", "soft-rounded", "solid-rounded"),
          "size" to listOf("sm", "md", "lg"),
        ),
      defaultProps = mapOf("defaultValue" to "tab1"),
    ),
    ComponentShowcaseSpec(
      name = "Accordion",
      category = "Data Display",
      propMatrix = linkedMapOf("multiple" to listOf(false, true)),
      defaultProps = mapOf("defaultValue" to "item1", "collapsible" to true),
    ),
    ComponentShowcaseSpec(
      name = "Pagination",
      category = "Data Display",
      propMatrix = linkedMapOf("size" to listOf("sm", "md", "lg")),
      defaultProps = mapOf("page" to 3, "totalPages" to 10, "showPrevNext" to true, "showFirstLast" to true),
    ),
    // Feedback
    ComponentShowcaseSpec(
      name = "Alert",
      category = "Feedback",
      propMatrix = linkedMapOf("status" to SHOWCASE_COLORS),
      defaultProps = mapOf("title" to "Alert Title"),
      children = "This is an alert message with details.",
    ),
    ComponentShowcaseSpec(
      name = "Spinner",
      category = "Feedback",
      propMatrix = linkedMapOf("size" to SHOWCASE_SIZES, "color" to listOf("primary", "secondary", "success", "error")),
    ),
    ComponentShowcaseSpec(
      name = "Progress",
      category = "Feedback",
      propMatrix = linkedMapOf("color" to SHOWCASE_COLORS, "size" to listOf("sm", "md", "lg")),
      defaultProps = mapOf("value" to 65, "max" to 100),
    ),
    ComponentShowcaseSpec(
      name = "Skeleton",
      category = "Feedback",
      propMatrix = linkedMapOf("animation" to listOf("pulse", "wave", "none")),
      defaultProps = mapOf("width" to 200, "height" to 20),
    ),
    ComponentShowcaseSpec(
      name = "Toast",
      category = "Feedback",
      propMatrix = linkedMapOf("status" to listOf("success", "warning", "error", "info")),
      defaultProps = mapOf("title" to "Toast Title", "description" to "Toast description text."),
    ),
    // Layout
    ComponentShowcaseSpec(
      name = "Card",
      category = "Layout",
      propMatrix = linkedMapOf("variant" to listOf("elevated", "outlined", "filled"), "padding" to listOf("sm", "md", "lg")),
      children = "Card content goes here.",
    ),
    ComponentShowcaseSpec(
      name = "Separator",
      category = "Layout",
      propMatrix = linkedMapOf("orientation" to listOf("horizontal", "vertical")),
    ),
    // Card Sub-Components
    ComponentShowcaseSpec(name = "CardHeader", category = "Layout", children = "Card Header"),
    ComponentShowcaseSpec(name = "CardTitle", category = "Layout", children = "Card Title"),
    ComponentShowcaseSpec(name = "CardDescription", category = "Layout", children = "Card description text."),
    ComponentShowcaseSpec(name = "CardContent", category = "Layout", children = "Card body content."),
    ComponentShowcaseSpec(name = "CardFooter", category = "Layout", children = "Card Footer"),
    // Layout Primitives
    ComponentShowcaseSpec(
      name = "Container",
      category = "Layout",
      propMatrix = linkedMapOf("maxWidth" to listOf("sm", "md", "lg"), "centered" to listOf(false, true)),
      children = "Container content",
    ),
    ComponentShowcaseSpec(
      name = "Flex",
      category = "Layout",
      propMatrix = linkedMapOf("direction" to listOf("row", "column"), "gap" to listOf("sm", "md")),
      children = "Flex content",
    ),
    ComponentShowcaseSpec(
      name = "Grid",
      category = "Layout",
      propMatrix = linkedMapOf("columns" to listOf(2, 3), "gap" to listOf("sm", "md")),
      children = "Grid item",
    ),
    ComponentShowcaseSpec(
      name = "Spacer",
      category = "Layout",
      propMatrix = linkedMapOf("size" to listOf("sm", "md", "lg"), "horizontal" to listOf(false, true)),
    ),
    // Form Primitives
    ComponentShowcaseSpec(
      name = "Label",
      category = "Form Primitives",
      propMatrix = linkedMapOf("required" to listOf(false, true)),
      children = "Field Label",
    ),
    ComponentShowcaseSpec(
      name = "FormField",
      category = "Form Primitives",
      propMatrix = linkedMapOf("required" to listOf(false, true), "error" to listOf("", "This field is required")),
      defaultProps = mapOf("label" to "Email", "hint" to "We never share your email."),
      children = "Field control",
    ),
    ComponentShowcaseSpec(
      name = "FileField",
      category = "Form Primitives",
      propMatrix = linkedMapOf("disabled" to listOf(false, true)),
      children = "Choose file",
    ),
    // Skeleton & Dropdown Parts
    ComponentShowcaseSpec(
      name = "SkeletonCircle",
      category = "Feedback",
      propMatrix = linkedMapOf("size" to listOf(24, 40, 56)),
    ),
    ComponentShowcaseSpec(
      name = "SkeletonText",
      category = "Feedback",
      propMatrix = linkedMapOf("lines" to listOf(2, 3, 4)),
    ),
    ComponentShowcaseSpec(name = "DropdownLabel", category = "Overlay", children = "Section Label"),
    ComponentShowcaseSpec(name = "DropdownSeparator", category = "Overlay"),
    // DOM Kit Components (8 entries)
    ComponentShowcaseSpec(
      name = "EmptyState",
      category = "DOM Kit",
      defaultProps = mapOf("title" to "No items yet", "description" to "Create your first item to get started."),
      frameworks = SHOWCASE_DOM_FRAMEWORKS,
    ),
    ComponentShowcaseSpec(
      name = "FloatingInput",
      category = "DOM Kit",
      propMatrix = linkedMapOf("disabled" to listOf(false, true)),
      defaultProps = mapOf("placeholder" to "Email address", "defaultValue" to "user@example.com"),
      frameworks = SHOWCASE_DOM_FRAMEWORKS,
    ),
    ComponentShowcaseSpec(
      name = "Icon",
      category = "DOM Kit",
      propMatrix = linkedMapOf("name" to listOf("check", "search", "trash", "settings"), "size" to listOf(16, 20, 24)),
      frameworks = SHOWCASE_DOM_FRAMEWORKS,
    ),
    ComponentShowcaseSpec(
      name = "PageHeader",
      category = "DOM Kit",
      defaultProps = mapOf("title" to "Projects", "description" to "Manage your workspace projects."),
      frameworks = SHOWCASE_DOM_FRAMEWORKS,
    ),
    ComponentShowcaseSpec(
      name = "PageShell",
      category = "DOM Kit",
      propMatrix = linkedMapOf("sidebarCollapsed" to listOf(false, true)),
      children = "Main workspace content",
      frameworks = SHOWCASE_DOM_FRAMEWORKS,
    ),
    ComponentShowcaseSpec(
      name = "LoadErrorBanner",
      category = "DOM Kit",
      defaultProps = mapOf("message" to "Could not load records."),
      frameworks = SHOWCASE_DOM_FRAMEWORKS,
    ),
    ComponentShowcaseSpec(
      name = "OptimisticToggleButton",
      category = "DOM Kit",
      propMatrix = linkedMapOf("value" to listOf(false, true), "variant" to listOf("solid", "outline")),
      defaultProps = mapOf("activeLabel" to "Unstar", "inactiveLabel" to "Star"),
      frameworks = SHOWCASE_DOM_FRAMEWORKS,
    ),
    ComponentShowcaseSpec(
      name = "ConfirmButton",
      category = "DOM Kit",
      propMatrix = linkedMapOf("variant" to listOf("solid", "outline"), "color" to listOf("primary", "error")),
      defaultProps = mapOf("label" to "Delete", "confirmLabel" to "Confirm?"),
      frameworks = SHOWCASE_DOM_FRAMEWORKS,
    ),
  )

/** Named section rendered inside [MoleculeUiShowcase]. */
data class ShowcaseSection(
  val id: String,
  val title: String,
  val description: String = "",
  val componentNames: List<String> = emptyList(),
  val content: (@Composable () -> Unit)? = null,
)

/** Default gallery sections displayed by [MoleculeUiShowcase]. */
fun defaultShowcaseSections(): List<ShowcaseSection> =
  listOf(
    ShowcaseSection("buttons", "Buttons", "Primary, outlined, text, and disabled actions", listOf("Button", "ConfirmButton")),
    ShowcaseSection("inputs", "Inputs", "Text input controls and validation feedback", listOf("Input", "Textarea", "FormField")),
    ShowcaseSection("cards", "Cards", "Elevated and outlined content containers", listOf("Card", "CardHeader", "CardContent")),
    ShowcaseSection("badges", "Badges", "Semantic status badges and pills", listOf("Badge")),
    ShowcaseSection("alerts", "Alerts", "Informational, success, warning, and error banners", listOf("Alert", "Toast")),
    ShowcaseSection("progress", "Progress", "Linear progress indicators", listOf("Progress", "Spinner")),
    ShowcaseSection("toggles", "Toggles", "Switch and checkbox boolean controls", listOf("Switch", "Checkbox")),
    ShowcaseSection("theme", "Theme Preview", "Active palette tokens and light/dark mode preview", listOf("Container")),
  )

/** Registry managing showcase sections and component variation specs (`@molecule/app-ui-showcase`). */
class ShowcaseRegistry(
  initialSections: List<ShowcaseSection> = defaultShowcaseSections(),
  initialSpecs: List<ComponentShowcaseSpec> = SHOWCASE_COMPONENTS,
) {
  private val sectionList = initialSections.toMutableList()
  private val specList = initialSpecs.toMutableList()

  fun sections(): List<ShowcaseSection> = sectionList.toList()

  fun section(id: String): ShowcaseSection? = sectionList.firstOrNull { it.id == id }

  fun registerSection(section: ShowcaseSection) {
    val existingIdx = sectionList.indexOfFirst { it.id == section.id }
    if (existingIdx >= 0) {
      sectionList[existingIdx] = section
    } else {
      sectionList.add(section)
    }
  }

  fun specs(): List<ComponentShowcaseSpec> = specList.toList()

  fun registerSpec(spec: ComponentShowcaseSpec) {
    specList.add(spec)
  }

  fun specsForFramework(framework: String): List<ComponentShowcaseSpec> =
    specList.filter { spec -> spec.frameworks == null || framework in spec.frameworks }

  fun filterSections(query: String): List<ShowcaseSection> {
    val q = query.trim().lowercase()
    if (q.isEmpty()) return sections()
    return sectionList.filter { sec ->
      sec.id.lowercase().contains(q) ||
        sec.title.lowercase().contains(q) ||
        sec.description.lowercase().contains(q) ||
        sec.componentNames.any { it.lowercase().contains(q) }
    }
  }

  fun totalVariantCount(): Int = specList.sumOf { generateShowcaseCombinations(it.propMatrix).size }
}

/**
 * Interactive Compose component gallery (`@molecule/app-ui-showcase`) displaying buttons, inputs,
 * cards, badges, alerts, progress indicators, toggles, and a live theme preview.
 */
@Composable
fun MoleculeUiShowcase(
  registry: ShowcaseRegistry = remember { ShowcaseRegistry() },
  initialSectionId: String? = null,
  darkMode: Boolean = false,
  onDarkModeChange: ((Boolean) -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  val sections = remember(registry) { registry.sections() }
  var selectedSectionId by remember(initialSectionId) { mutableStateOf(initialSectionId) }
  var buttonClicks by remember { mutableIntStateOf(0) }
  var sampleInput by remember { mutableStateOf("") }
  var progressValue by remember { mutableFloatStateOf(65f) }
  var switchChecked by remember { mutableStateOf(true) }
  var checkboxChecked by remember { mutableStateOf(false) }
  var localDarkPreview by remember(darkMode) { mutableStateOf(darkMode) }

  val tokens = LocalTokens.current
  val gap = tokens.gap
  val visibleSections =
    if (selectedSectionId == null) {
      sections
    } else {
      sections.filter { it.id == selectedSectionId }
    }

  Column(
    modifier = modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(gap),
    verticalArrangement = Arrangement.spacedBy(gap),
  ) {
    Text(
      text = t("uiShowcase.title", "Molecule UI Showcase"),
      style = MaterialTheme.typography.headlineSmall,
      modifier = Modifier.semantics { heading() },
    )

    Row(
      modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
      horizontalArrangement = Arrangement.spacedBy(gap / 2),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      FilterChip(
        selected = selectedSectionId == null,
        onClick = { selectedSectionId = null },
        label = { Text(t("uiShowcase.allSections", "All")) },
      )
      for (sec in sections) {
        FilterChip(
          selected = selectedSectionId == sec.id,
          onClick = { selectedSectionId = if (selectedSectionId == sec.id) null else sec.id },
          label = { Text(sec.title) },
        )
      }
    }

    for (sec in visibleSections) {
      MoleculeCard {
        Text(
          text = sec.title,
          style = MaterialTheme.typography.titleLarge,
          modifier = Modifier.semantics { heading() },
        )
        if (sec.description.isNotEmpty()) {
          Text(sec.description, style = MaterialTheme.typography.bodySmall)
        }
        HorizontalDivider()
        if (sec.content != null) {
          sec.content.invoke()
        } else {
          when (sec.id) {
            "buttons" -> {
              FlowRow(
                horizontalArrangement = Arrangement.spacedBy(gap / 2),
                verticalArrangement = Arrangement.spacedBy(gap / 2),
              ) {
                Button(onClick = { buttonClicks++ }) { Text("Primary Button") }
                OutlinedButton(onClick = { buttonClicks++ }) { Text("Outlined Button") }
                TextButton(onClick = { buttonClicks++ }) { Text("Text Button") }
                Button(onClick = {}, enabled = false) { Text("Disabled Button") }
              }
              Text("Button clicks: $buttonClicks", style = MaterialTheme.typography.labelMedium)
            }
            "inputs" -> {
              val isError = sampleInput.length in 1..2
              OutlinedTextField(
                value = sampleInput,
                onValueChange = { sampleInput = it },
                label = { Text("Sample Input") },
                placeholder = { Text("Enter text...") },
                isError = isError,
                singleLine = true,
                modifier = Modifier.fillMaxWidth().semantics { contentDescription = "Showcase Sample Input" },
              )
              if (isError) {
                Text("Enter at least 3 characters", color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.labelSmall)
              } else if (sampleInput.isNotEmpty()) {
                Text("Input value: $sampleInput", style = MaterialTheme.typography.labelMedium)
              }
            }
            "cards" -> {
              Surface(tonalElevation = 2.dp, shape = MaterialTheme.shapes.medium) {
                Column(Modifier.fillMaxWidth().padding(gap), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
                  Text("Elevated Card Title", style = MaterialTheme.typography.titleMedium)
                  Text("Card content goes here.", style = MaterialTheme.typography.bodyMedium)
                }
              }
            }
            "badges" -> {
              FlowRow(
                horizontalArrangement = Arrangement.spacedBy(gap / 2),
                verticalArrangement = Arrangement.spacedBy(gap / 2),
              ) {
                MoleculeStatusBadge("Primary", Tone.Primary)
                MoleculeStatusBadge("Success", Tone.Success)
                MoleculeStatusBadge("Warning", Tone.Warning)
                MoleculeStatusBadge("Error", Tone.Error)
                MoleculeStatusBadge("Info", Tone.Info)
                MoleculeStatusPill("Neutral", Tone.Neutral)
              }
            }
            "alerts" -> {
              Column(verticalArrangement = Arrangement.spacedBy(gap / 2)) {
                MoleculeAnnouncementBar(
                  message = "Informational alert message",
                  announcementKind = AnnouncementKind.Info,
                  dismissible = false,
                )
                MoleculeAnnouncementBar(
                  message = "Operation completed successfully",
                  announcementKind = AnnouncementKind.Success,
                  dismissible = false,
                )
                MoleculeAnnouncementBar(
                  message = "Action requires attention",
                  announcementKind = AnnouncementKind.Warning,
                  dismissible = false,
                )
                MoleculeAnnouncementBar(
                  message = "Unable to save changes",
                  announcementKind = AnnouncementKind.Error,
                  dismissible = false,
                )
              }
            }
            "progress" -> {
              MoleculeProgressBar(
                value = progressValue,
                max = 100f,
                label = "Upload Progress",
                valueLabel = "${progressValue.toInt()}%",
              )
              Row(horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
                TextButton(onClick = { progressValue = (progressValue + 10f).coerceAtMost(100f) }) {
                  Text("Increase Progress")
                }
                TextButton(onClick = { progressValue = 0f }) {
                  Text("Reset Progress")
                }
              }
            }
            "toggles" -> {
              Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
                Switch(
                  checked = switchChecked,
                  onCheckedChange = { switchChecked = it },
                  modifier = Modifier.semantics { contentDescription = "Notifications Toggle" },
                )
                Text(if (switchChecked) "Notifications: On" else "Notifications: Off")
              }
              Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
                Checkbox(
                  checked = checkboxChecked,
                  onCheckedChange = { checkboxChecked = it },
                  modifier = Modifier.semantics { contentDescription = "Accept Terms Checkbox" },
                )
                Text(if (checkboxChecked) "Terms accepted" else "Accept terms")
              }
            }
            "theme" -> {
              val previewMode = if (localDarkPreview) "Dark" else "Light"
              Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
              ) {
                Text("Theme Mode: $previewMode", style = MaterialTheme.typography.titleSmall)
                Switch(
                  checked = localDarkPreview,
                  onCheckedChange = { next ->
                    localDarkPreview = next
                    onDarkModeChange?.invoke(next)
                  },
                  modifier = Modifier.semantics { contentDescription = "Toggle Dark Theme Preview" },
                )
              }
              FlowRow(
                horizontalArrangement = Arrangement.spacedBy(gap / 2),
                verticalArrangement = Arrangement.spacedBy(gap / 2),
              ) {
                for (swatch in listOf("primary", "secondary", "success", "warning", "error", "info")) {
                  Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(gap / 4)) {
                    Box(Modifier.size(16.dp).background(tokens.color(swatch), MaterialTheme.shapes.extraSmall))
                    Text(swatch, style = MaterialTheme.typography.labelSmall)
                  }
                }
              }
            }
            else -> {
              Text(sec.componentNames.joinToString(", "))
            }
          }
        }
      }
    }
  }
}
