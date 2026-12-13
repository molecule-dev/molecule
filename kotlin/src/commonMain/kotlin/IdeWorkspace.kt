package dev.molecule

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp

data class IdeActivityBarItem(
  val id: String,
  val label: String,
  val badgeCount: Int = 0,
  val collapsible: Boolean = true,
  val icon: ContentSlot? = null,
)

data class IdeStatusBarItem(
  val id: String,
  val label: String,
  val tone: Tone = Tone.Neutral,
  val onClick: (() -> Unit)? = null,
)

@Composable
fun MoleculeIdeActivityBar(
  items: List<IdeActivityBarItem>,
  activePanelId: String?,
  onSelectPanel: (String) -> Unit,
  modifier: Modifier = Modifier,
  collapsedPanels: Set<String> = emptySet(),
  onTogglePanel: ((String) -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap / 2
  val barLabel = t("ide.activityBar.label", "Activity bar")
  Surface(
    modifier = modifier.fillMaxHeight().semantics { contentDescription = barLabel },
    color = MaterialTheme.colorScheme.surfaceVariant,
  ) {
    Column(
      modifier = Modifier.padding(gap),
      verticalArrangement = Arrangement.spacedBy(gap),
      horizontalAlignment = Alignment.CenterHorizontally,
    ) {
      items.forEach { item ->
        val isCollapsed = item.id in collapsedPanels
        val isActive = item.id == activePanelId && !isCollapsed
        val toggleState = if (isCollapsed) t("ide.panel.collapsed", "Collapsed") else t("ide.panel.open", "Open")
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
          FilterChip(
            selected = isActive,
            onClick = {
              if (isCollapsed && onTogglePanel != null) {
                onTogglePanel(item.id)
              }
              onSelectPanel(item.id)
            },
            label = {
              Row(
                horizontalArrangement = Arrangement.spacedBy(gap / 2),
                verticalAlignment = Alignment.CenterVertically,
              ) {
                item.icon?.invoke()
                Text(item.label, style = MaterialTheme.typography.labelMedium)
                if (item.badgeCount > 0) {
                  MoleculeStatusBadge(
                    label = item.badgeCount.toString(),
                    kind = Tone.Primary,
                  )
                }
              }
            },
            modifier =
              Modifier.semantics {
                contentDescription = item.label
                selected = isActive
                stateDescription = toggleState
              },
          )
          if (item.collapsible && onTogglePanel != null) {
            val toggleLabel =
              if (isCollapsed) {
                t("ide.panel.show", "Show")
              } else {
                t("ide.panel.hide", "Hide")
              }
            TextButton(
              onClick = { onTogglePanel(item.id) },
              modifier = Modifier.semantics { contentDescription = "$toggleLabel ${item.label}" },
            ) {
              Text(toggleLabel, style = MaterialTheme.typography.labelSmall)
            }
          }
        }
      }
    }
  }
}

@Composable
fun MoleculeIdePanelTabs(
  tabs: List<IdeTab>,
  activeTabId: String?,
  onSelectTab: (String) -> Unit,
  modifier: Modifier = Modifier,
  onCloseTab: ((String) -> Unit)? = null,
  onTogglePin: ((String) -> Unit)? = null,
) {
  val gap = LocalTokens.current.gap / 2
  val ordered = remember(tabs) { tabs.filter { it.isPinned } + tabs.filterNot { it.isPinned } }
  val tabsLabel = t("ide.tabs.label", "Editor tabs")
  Surface(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = tabsLabel },
    color = MaterialTheme.colorScheme.surface,
  ) {
    Row(
      modifier = Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = gap, vertical = gap / 2),
      horizontalArrangement = Arrangement.spacedBy(gap),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      ordered.forEach { tab ->
        val isActive = tab.id == activeTabId
        val displayTitle =
          buildString {
            if (tab.isPinned) append("• ")
            if (tab.isDirty) append("*")
            append(tab.title)
          }
        Surface(
          color =
            if (isActive) {
              MaterialTheme.colorScheme.primaryContainer
            } else {
              MaterialTheme.colorScheme.surfaceVariant
            },
          shape = MaterialTheme.shapes.small,
        ) {
          Row(
            modifier = Modifier.padding(horizontal = gap, vertical = gap / 2),
            horizontalArrangement = Arrangement.spacedBy(gap / 2),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Text(
              text = displayTitle,
              style = MaterialTheme.typography.labelMedium,
              color =
                if (isActive) {
                  MaterialTheme.colorScheme.onPrimaryContainer
                } else {
                  MaterialTheme.colorScheme.onSurfaceVariant
                },
              modifier =
                Modifier
                  .clickable(role = Role.Tab) { onSelectTab(tab.id) }
                  .semantics {
                    selected = isActive
                    contentDescription = tab.title
                  },
            )
            if (onTogglePin != null) {
              val pinText = if (tab.isPinned) t("ide.tab.unpin", "Unpin") else t("ide.tab.pin", "Pin")
              Text(
                text = pinText,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.primary,
                modifier =
                  Modifier
                    .clickable(role = Role.Button) { onTogglePin(tab.id) }
                    .semantics { contentDescription = "$pinText ${tab.title}" },
              )
            }
            if (onCloseTab != null && !tab.isPinned) {
              val closeDesc = t("ide.tab.close", "Close {{title}}", mapOf("title" to tab.title))
              Text(
                text = "×",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier =
                  Modifier
                    .clickable(role = Role.Button) { onCloseTab(tab.id) }
                    .semantics { contentDescription = closeDesc },
              )
            }
          }
        }
      }
    }
  }
}

@Composable
fun MoleculeIdeResizeHandle(
  panelId: String,
  currentSizePercent: Double,
  onResizeStep: (Double) -> Unit,
  modifier: Modifier = Modifier,
  direction: IdeSplitDirection = IdeSplitDirection.Horizontal,
  stepPercent: Double = 5.0,
) {
  val handleLabel = t("ide.resize.handle", "Resize {{panel}}", mapOf("panel" to panelId))
  val pctText = "${currentSizePercent.toInt()}%"
  val contentModifier =
    modifier
      .semantics {
        contentDescription = handleLabel
        stateDescription = pctText
      }.clickable(role = Role.Button) { onResizeStep(stepPercent) }
  if (direction == IdeSplitDirection.Horizontal) {
    Box(
      modifier = contentModifier.fillMaxHeight().width(8.dp).background(MaterialTheme.colorScheme.outlineVariant),
      contentAlignment = Alignment.Center,
    ) {
      VerticalDivider()
    }
  } else {
    Box(
      modifier = contentModifier.fillMaxWidth().padding(vertical = 2.dp),
      contentAlignment = Alignment.Center,
    ) {
      HorizontalDivider()
    }
  }
}

@Composable
fun MoleculeIdeStatusBar(
  modifier: Modifier = Modifier,
  leadingItems: List<IdeStatusBarItem> = emptyList(),
  trailingItems: List<IdeStatusBarItem> = emptyList(),
  activePanel: String? = null,
  layoutSummary: String? = null,
) {
  val gap = LocalTokens.current.gap / 2
  val barLabel = t("ide.statusBar.label", "IDE status bar")
  Surface(
    modifier = modifier.fillMaxWidth().semantics { contentDescription = barLabel },
    color = MaterialTheme.colorScheme.surfaceVariant,
  ) {
    Row(
      modifier = Modifier.fillMaxWidth().padding(horizontal = gap * 2, vertical = gap),
      horizontalArrangement = Arrangement.SpaceBetween,
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Row(
        horizontalArrangement = Arrangement.spacedBy(gap),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        if (activePanel != null) {
          MoleculeStatusPill(
            label = t("ide.statusBar.activePanel", "Panel: {{panel}}", mapOf("panel" to activePanel)),
            kind = Tone.Primary,
          )
        }
        leadingItems.forEach { item ->
          IdeStatusBarChip(item)
        }
      }
      Row(
        horizontalArrangement = Arrangement.spacedBy(gap),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        if (layoutSummary != null) {
          Text(layoutSummary, style = MaterialTheme.typography.labelSmall)
        }
        trailingItems.forEach { item ->
          IdeStatusBarChip(item)
        }
      }
    }
  }
}

@Composable
private fun IdeStatusBarChip(item: IdeStatusBarItem) {
  val clickModifier =
    item.onClick?.let { click ->
      Modifier.clickable(role = Role.Button) { click() }
    } ?: Modifier
  Box(clickModifier) {
    MoleculeStatusPill(label = item.label, kind = item.tone, dot = item.tone != Tone.Neutral)
  }
}

@Composable
fun MoleculeIdeDeviceFrameSelector(
  selected: DeviceFrame,
  orientation: PreviewOrientation,
  onSelectDevice: (DeviceFrame) -> Unit,
  onToggleOrientation: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap / 2
  Row(
    modifier = modifier.horizontalScroll(rememberScrollState()),
    horizontalArrangement = Arrangement.spacedBy(gap),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    DEVICE_FRAMES.forEach { frame ->
      val meta = DEVICE_META.getValue(frame)
      val label = t(meta.labelKey, meta.label)
      FilterChip(
        selected = frame == selected,
        onClick = { onSelectDevice(frame) },
        label = { Text(label) },
      )
    }
    if (isDeviceRotatable(selected)) {
      val rotateLabel =
        if (orientation == PreviewOrientation.Portrait) {
          t("ide.device.rotateLandscape", "Landscape")
        } else {
          t("ide.device.rotatePortrait", "Portrait")
        }
      TextButton(onClick = onToggleOrientation) {
        Text(rotateLabel)
      }
    }
  }
}

@Composable
fun MoleculeIdeWorkspace(
  provider: IdeProvider,
  panelContent: @Composable (IdePanel) -> Unit,
  modifier: Modifier = Modifier,
  activityItems: List<IdeActivityBarItem> = emptyList(),
  statusLeading: List<IdeStatusBarItem> = emptyList(),
  statusTrailing: List<IdeStatusBarItem> = emptyList(),
  onTabSelect: ((String) -> Unit)? = null,
  onTabClose: ((String) -> Unit)? = null,
  onTabTogglePin: ((String) -> Unit)? = null,
  showActivityBar: Boolean = true,
  showTabs: Boolean = true,
  showStatusBar: Boolean = true,
) {
  var ideState by remember(provider) { mutableStateOf(provider.getState()) }
  DisposableEffect(provider) {
    ideState = provider.getState()
    val unsubscribe = provider.subscribe { next -> ideState = next }
    onDispose { unsubscribe() }
  }

  val resolvedActivity =
    if (activityItems.isNotEmpty()) {
      activityItems
    } else {
      ideState.layout.panels
        .filter { it.visible }
        .map { panel ->
          IdeActivityBarItem(
            id = panel.id,
            label = panel.title,
            collapsible = panel.collapsible,
          )
        }
    }

  val visiblePanels =
    ideState.layout.panels.filter { panel ->
      panel.visible && panel.id !in ideState.collapsedPanels
    }
  val horizontalPanels = visiblePanels.filter { it.position != IdePanelPosition.Bottom }
  val bottomPanels = visiblePanels.filter { it.position == IdePanelPosition.Bottom }
  val gap = LocalTokens.current.gap / 2

  Column(modifier = modifier.fillMaxSize()) {
    Row(modifier = Modifier.fillMaxWidth().weight(1f)) {
      if (showActivityBar && resolvedActivity.isNotEmpty()) {
        MoleculeIdeActivityBar(
          items = resolvedActivity,
          activePanelId = ideState.activePanel,
          collapsedPanels = ideState.collapsedPanels,
          onSelectPanel = { id -> provider.setActivePanel(id) },
          onTogglePanel = { id -> provider.togglePanel(id) },
        )
        VerticalDivider()
      }
      Column(modifier = Modifier.weight(1f).fillMaxHeight()) {
        if (showTabs && ideState.tabs.isNotEmpty()) {
          MoleculeIdePanelTabs(
            tabs = ideState.tabs,
            activeTabId = ideState.activeTabId,
            onSelectTab = { id ->
              if (onTabSelect != null) onTabSelect(id) else provider.setActiveTab(id)
            },
            onCloseTab = { id ->
              if (onTabClose != null) onTabClose(id) else provider.closeTab(id)
            },
            onTogglePin = { id ->
              if (onTabTogglePin != null) {
                onTabTogglePin(id)
              } else {
                val current = ideState.tabs.firstOrNull { it.id == id }
                if (current != null) provider.pinTab(id, !current.isPinned)
              }
            },
          )
          HorizontalDivider()
        }
        Row(modifier = Modifier.fillMaxWidth().weight(1f)) {
          horizontalPanels.forEachIndexed { index, panel ->
            val sizePercent = livePanelSize(ideState.layout, horizontalPanels, index)
            val panelWeight = sizePercent.toFloat().coerceIn(MIN_PANEL_PERCENT.toFloat(), MAX_PANEL_PERCENT.toFloat())
            Surface(
              modifier = Modifier.weight(panelWeight).fillMaxHeight(),
              color = MaterialTheme.colorScheme.background,
            ) {
              Column(modifier = Modifier.fillMaxSize().padding(gap)) {
                Text(
                  text = panel.title,
                  style = MaterialTheme.typography.titleSmall,
                  modifier = Modifier.semantics { heading() },
                )
                Box(modifier = Modifier.fillMaxWidth().weight(1f)) {
                  panelContent(panel)
                }
              }
            }
            if (index < horizontalPanels.lastIndex && panel.resizable) {
              MoleculeIdeResizeHandle(
                panelId = panel.id,
                currentSizePercent = sizePercent,
                onResizeStep = { stepPercent ->
                  val nextSize = clampPanelSize(sizePercent, stepPercent, 100.0)
                  provider.resizePanel(panel.id, nextSize)
                },
              )
            }
          }
        }
        if (bottomPanels.isNotEmpty()) {
          HorizontalDivider()
          Row(modifier = Modifier.fillMaxWidth().padding(gap), horizontalArrangement = Arrangement.spacedBy(gap)) {
            bottomPanels.forEach { panel ->
              Column(modifier = Modifier.weight(1f)) {
                Text(
                  text = panel.title,
                  style = MaterialTheme.typography.titleSmall,
                  modifier = Modifier.semantics { heading() },
                )
                panelContent(panel)
              }
            }
          }
        }
      }
    }
    if (showStatusBar) {
      HorizontalDivider()
      val summary =
        t(
          "ide.statusBar.panelsVisible",
          "{{visible}}/{{total}} panels",
          mapOf(
            "visible" to visiblePanels.size.toString(),
            "total" to
              ideState.layout.panels
                .count { it.visible }
                .toString(),
          ),
        )
      MoleculeIdeStatusBar(
        leadingItems = statusLeading,
        trailingItems = statusTrailing,
        activePanel = ideState.activePanel,
        layoutSummary = summary,
      )
    }
  }
}
