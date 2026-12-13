package dev.molecule
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.PlainTooltip
import androidx.compose.material3.Text
import androidx.compose.material3.TooltipBox
import androidx.compose.material3.TooltipDefaults
import androidx.compose.material3.rememberTooltipState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics

enum class FloatingSize(
  val scale: Float,
) {
  Small(0.85f),
  Medium(1f),
  Large(1.25f),
}

@Composable
@OptIn(ExperimentalMaterial3Api::class)
fun BoxScope.MoleculeFloatingActionButton(
  label: String,
  icon: ContentSlot,
  onClick: () -> Unit,
  position: Alignment? = Alignment.BottomEnd,
  size: FloatingSize = FloatingSize.Medium,
  showTooltip: Boolean = true,
  hasNotification: Boolean = false,
) {
  val tokens = LocalTokens.current
  val description = t(label, label)
  val placement = if (position == null)Modifier else Modifier.align(position).padding(tokens.gap)
  val button: ContentSlot = {
    Box {
      FloatingActionButton(
        onClick = onClick,
        modifier =
          Modifier.size(tokens.control * size.scale).semantics {
            contentDescription = description
          },
        shape = CircleShape,
      ) { icon() }
      if (hasNotification) {
        val unread = t("notifications.unread", "Unread")
        MoleculeNotificationDot(modifier = Modifier.align(Alignment.TopEnd).semantics { contentDescription = unread })
      }
    }
  }
  Box(placement) {
    if (showTooltip) {
      TooltipBox(
        positionProvider =
          TooltipDefaults.rememberTooltipPositionProvider(
            androidx.compose.material3.TooltipAnchorPosition.Above,
          ),
        tooltip = {
          PlainTooltip { Text(description) }
        },
        state = rememberTooltipState(),
      ) { button() }
    } else {
      button()
    }
  }
}

@Composable
fun BoxScope.MoleculeHelpButton(
  onClick: () -> Unit,
  label: String = t("helpButton.label", "Help"),
  icon: ContentSlot = { Text("?") },
  size: FloatingSize = FloatingSize.Medium,
  position: Alignment? = Alignment.BottomEnd,
  hasNotification: Boolean = false,
) {
  MoleculeFloatingActionButton(label, icon, onClick, position, size, showTooltip = false, hasNotification = hasNotification)
}
