package dev.molecule
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.Dp

data class ListingSelection(
  val pressed: Boolean,
  val count: Int,
)

data class ListingToggle(
  val value: ListingSelection,
  val activeLabel: String,
  val inactiveLabel: String,
  val onError: (Exception) -> Unit = {},
  val commit: suspend (Boolean) -> ListingSelection,
)

@Composable
fun MoleculeOptimisticToggleButton(toggle: ListingToggle) {
  val scope = rememberCoroutineScope()
  val latest by rememberUpdatedState(toggle)
  val model =
    remember(scope) {
      OptimisticValue(toggle.value, scope, onError = { error, _ -> latest.onError(error) }) { next, _, _ -> latest.commit(next.pressed) }
    }
  LaunchedEffect(toggle.value) { model.sync(toggle.value) }
  val snapshot by model.state.collectAsState()
  val current = snapshot.value
  val pending = t("common.saving", "Saving")
  FilterChip(
    current.pressed,
    {
      model.update { value -> ListingSelection(!value.pressed, (value.count + if (value.pressed) -1 else 1).coerceAtLeast(0)) }
    },
    { Text((if (current.pressed) toggle.activeLabel else toggle.inactiveLabel) + " " + current.count) },
    modifier = Modifier.semantics { if (snapshot.pending) stateDescription = pending },
  )
}

@Composable
fun MoleculeListingCard(
  toggle: ListingToggle? = null,
  onClick: (() -> Unit)? = null,
  content: ContentSlot,
) {
  val open = if (onClick == null) Modifier else Modifier.clickable(role = Role.Button, onClick = onClick)
  Card(open.fillMaxWidth()) {
    content()
    if (toggle != null) MoleculeListingCardActions { MoleculeOptimisticToggleButton(toggle) }
  }
}

@Composable
fun MoleculeListingCardActions(
  stacked: Boolean = false,
  content: ContentSlot,
) {
  val gap = LocalTokens.current.gap / 2
  if (stacked) {
    Column(Modifier.padding(gap), verticalArrangement = Arrangement.spacedBy(gap)) { content() }
  } else {
    Row(Modifier.padding(gap), horizontalArrangement = Arrangement.spacedBy(gap)) { content() }
  }
}

@Composable
fun MoleculeListingCardBody(
  title: String,
  subtitle: ContentSlot? = null,
  price: ContentSlot? = null,
  meta: ContentSlot? = null,
) {
  val gap = LocalTokens.current.gap
  Column(Modifier.padding(gap), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
    Text(title, style = MaterialTheme.typography.titleMedium)
    subtitle?.invoke()
    price?.invoke()
    meta?.invoke()
  }
}

enum class ListingAspect(
  val ratio: Float,
) {
  Square(1f),
  Standard(4f / 3f),
  Wide(16f / 9f),
  Photo(3f / 2f),
}

@Composable
fun MoleculeListingCardMedia(
  painter: Painter? = null,
  alt: String? = null,
  aspect: ListingAspect = ListingAspect.Standard,
  overlay: ContentSlot? = null,
  content: ContentSlot? = null,
) {
  Box(Modifier.fillMaxWidth().aspectRatio(aspect.ratio)) {
    if (content != null) {
      content()
    } else if (painter != null) {
      Image(painter, alt, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
    }
    overlay?.invoke()
  }
}

@Composable
fun MoleculeListingGrid(
  cards: List<ContentSlot>,
  columns: Int = 3,
  gap: Dp = LocalTokens.current.gap,
) {
  require(columns in 1..6)
  Column(verticalArrangement = Arrangement.spacedBy(gap)) {
    for (group in cards.chunked(columns)) {
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap)) {
        group.forEach { item -> Column(Modifier.weight(1f)) { item() } }
        repeat(columns - group.size) { Spacer(Modifier.weight(1f)) }
      }
    }
  }
}
