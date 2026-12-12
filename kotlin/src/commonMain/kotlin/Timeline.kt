package dev.molecule

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color

data class TimelineItem(
  val id: String,
  val epochMillis: Long,
  val title: String,
  val description: String? = null,
  val icon: String? = null,
  val color: Color? = null,
  val metadata: Map<String, Any?> = emptyMap(),
)

data class TimelineOptions(
  val items: List<TimelineItem>,
  val alternate: Boolean = false,
  val onItemClick: ((TimelineItem) -> Unit)? = null,
)

interface TimelineInstance {
  var items: List<TimelineItem>

  fun addItem(item: TimelineItem)

  fun removeItem(id: String): Boolean

  fun destroy()
}

interface TimelineProvider {
  val name: String

  fun createTimeline(options: TimelineOptions): TimelineInstance
}

val timelineKey = Key<TimelineProvider>("timeline")

class DefaultTimeline(
  private val sortByDate: Boolean = true,
) : TimelineProvider {
  override val name = "default"

  private fun order(items: List<TimelineItem>) = if (sortByDate) items.sortedBy { it.epochMillis } else items.toList()

  override fun createTimeline(options: TimelineOptions): TimelineInstance =
    object : TimelineInstance {
      private var entries by mutableStateOf(order(options.items))
      override var items: List<TimelineItem>
        get() = entries.toList()
        set(value) {
          entries = order(value)
        }

      override fun addItem(item: TimelineItem) {
        items = entries + item
      }

      override fun removeItem(id: String): Boolean {
        val index = entries.indexOfFirst { it.id == id }
        if (index < 0) return false
        entries = entries.filterIndexed { i, _ -> i != index }
        return true
      }

      override fun destroy() {
        entries = emptyList()
      }
    }
}

@Composable
fun MoleculeTimeline(
  instance: TimelineInstance,
  options: TimelineOptions,
  formatDate: (Long) -> String,
) {
  Column {
    instance.items.forEachIndexed { index, item ->
      val action = options.onItemClick
      val modifier = Modifier.fillMaxWidth()
      Column(
        if (action == null) modifier else modifier.clickable { action(item) },
        horizontalAlignment = if (options.alternate && index % 2 != 0) Alignment.End else Alignment.Start,
      ) {
        Text(formatDate(item.epochMillis), style = MaterialTheme.typography.labelSmall)
        Text(listOfNotNull(item.icon, item.title).joinToString(" "), color = item.color ?: MaterialTheme.colorScheme.onSurface)
        item.description?.let { Text(it) }
      }
    }
  }
}
