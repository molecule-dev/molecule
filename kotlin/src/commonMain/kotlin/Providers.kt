package dev.molecule

import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.mutableStateOf
import kotlinx.coroutines.flow.MutableStateFlow

/** A UI-thread store. Read synchronously in handlers and observe in composition. */
interface MoleculeState<T> {
  var value: T

  @Composable
  fun observe(): T

  fun update(transform: (T) -> T) {
    value = transform(value)
  }

  fun subscribe(listener: (current: T, previous: T) -> Unit): () -> Unit

  fun destroy()
}

interface StateProvider {
  fun <T> createStore(initial: T): MoleculeState<T>
}

private abstract class ObservableStore<T> : MoleculeState<T> {
  private val listeners = mutableSetOf<(T, T) -> Unit>()
  protected abstract var current: T

  override var value: T
    get() = current
    set(next) {
      val previous = current
      if (previous == next) return
      current = next
      listeners.toList().forEach { it(next, previous) }
    }

  override fun subscribe(listener: (T, T) -> Unit): () -> Unit {
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  override fun destroy() = listeners.clear()
}

object FlowStateProvider : StateProvider {
  override fun <T> createStore(initial: T): MoleculeState<T> =
    object : ObservableStore<T>() {
      private val flow = MutableStateFlow(initial)

      override var current: T
        get() = flow.value
        set(next) {
          flow.value = next
        }

      @Composable
      override fun observe(): T = flow.collectAsState().value
    }
}

object ComposeStateProvider : StateProvider {
  override fun <T> createStore(initial: T): MoleculeState<T> =
    object : ObservableStore<T>() {
      private val snapshot = mutableStateOf(initial)

      override var current: T
        get() = snapshot.value
        set(next) {
          snapshot.value = next
        }

      @Composable
      override fun observe(): T = current
    }
}

fun stateFactory(name: String = STATE_PROVIDER): StateProvider =
  when (name) {
    "@molecule/app-state-flow" -> FlowStateProvider
    "@molecule/app-state-compose" -> ComposeStateProvider
    else -> error("Unknown state provider: $name")
  }

fun <T> state(initial: T): MoleculeState<T> = stateFactory().createStore(initial)

interface Storage {
  fun keys(): List<String>

  fun clear() = keys().forEach(::remove)

  fun getMany(keys: List<String>) = keys.associateWith(::get)

  fun setMany(values: Map<String, String>) = values.forEach { (key, value) -> put(key, value) }

  fun removeMany(keys: List<String>) = keys.forEach(::remove)

  fun get(key: String): String?

  fun put(
    key: String,
    value: String,
  )

  fun remove(key: String)
}

class MemoryStorage : Storage {
  private val entries = mutableMapOf<String, String>()

  override fun keys() = entries.keys.toList()

  override fun get(key: String): String? = entries[key]

  override fun put(
    key: String,
    value: String,
  ) {
    entries[key] = value
  }

  override fun remove(key: String) {
    entries.remove(key)
  }
}

fun storage(
  persistent: Storage,
  name: String = STORAGE_PROVIDER,
): Storage =
  when (name) {
    "@molecule/app-storage-preferences" -> persistent
    "@molecule/app-storage-memory" -> MemoryStorage()
    else -> error("Unknown storage provider: $name")
  }

fun isGlass(name: String = THEME_PROVIDER): Boolean =
  when (name) {
    "@molecule/app-theme-material" -> false
    "@molecule/app-theme-glass" -> true
    else -> error("Unknown theme provider: $name")
  }

fun timelineFactory(selection: String = TIMELINE_PROVIDER): TimelineProvider =
  when (selection) {
    "@molecule/app-timeline-default" -> DefaultTimeline()
    "@molecule/app-timeline-insertion-order" -> DefaultTimeline(sortByDate = false)
    else -> error("Unsupported timeline provider: $selection")
  }

fun colorPickerFactory(selection: String = COLOR_PICKER_PROVIDER): ColorPickerProvider =
  when (selection) {
    "@molecule/app-color-picker-default" -> DefaultColorPicker()
    "@molecule/app-color-picker-rgb" -> DefaultColorPicker(ColorFormat.Rgb)
    else -> error("Unsupported color picker provider: $selection")
  }

fun dateRangeFactory(selection: String = DATE_RANGE_PICKER_PROVIDER): DateRangePickerProvider =
  when (selection) {
    "@molecule/app-date-range-picker-default" -> DefaultDateRangePicker()
    "@molecule/app-date-range-picker-single" -> DefaultDateRangePicker(singleDate = true)
    else -> error("Unsupported date range provider: $selection")
  }

fun treeViewFactory(selection: String = TREE_VIEW_PROVIDER): TreeViewProvider =
  when (selection) {
    "@molecule/app-tree-view-default" -> DefaultTreeView()
    "@molecule/app-tree-view-expanded" -> DefaultTreeView(expandAll = true)
    else -> error("Unsupported tree view provider: $selection")
  }

internal fun <T> bundled(
  selection: String,
  expected: String,
  provider: T,
): T {
  require(selection == expected) { "Unsupported provider $selection. This workspace bundles $expected." }
  return provider
}

object LinearStepper : StepperProvider {
  override val name = "linear"

  override fun createStepper(options: StepperOptions) = DefaultStepper.createStepper(options.copy(linear = true))
}

fun stepperFactory(selection: String = STEPPER_PROVIDER): StepperProvider =
  when (selection) {
    "@molecule/app-stepper-default" -> DefaultStepper
    "@molecule/app-stepper-linear" -> LinearStepper
    else -> error("Unknown stepper provider: $selection")
  }

fun notificationFactory(selection: String = NOTIFICATION_CENTER_PROVIDER): NotificationProvider =
  when (selection) {
    "@molecule/app-notification-center-default" -> DefaultNotifications()
    "@molecule/app-notification-center-compact" -> DefaultNotifications(pageSize = 5)
    else -> error("Unknown notification provider: $selection")
  }
