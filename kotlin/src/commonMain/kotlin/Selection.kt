package dev.molecule
import androidx.compose.runtime.Composable

private fun sameValue(
  a: Any?,
  b: Any?,
): Boolean =
  when (a) {
    null -> b == null
    is Double -> b is Double && a.toBits() == b.toBits()
    is Float -> b is Float && a.toBits() == b.toBits()
    is Number, is Boolean, is Char, is String -> a == b
    else -> a === b
  }

fun shallowEqual(
  first: Map<*, *>,
  second: Map<*, *>,
): Boolean =
  first === second || (first.size == second.size && first.all { (key, value) -> second.containsKey(key) && sameValue(value, second[key]) })

fun <K, V> produce(
  value: Map<K, V>,
  recipe: MutableMap<K, V>.() -> Unit,
): Map<K, V> = value.toMutableMap().apply(recipe).toMap()

fun <K, V> MoleculeState<Map<K, V>>.setState(partial: Map<K, V>) = update { it + partial }

fun <K, V> MoleculeState<Map<K, V>>.setState(patch: (Map<K, V>) -> Map<K, V>) = update { it + patch(it) }

data class StoreConfig<T>(
  val initialState: T,
  val name: String? = null,
  val middleware: List<StoreMiddleware<T>> = emptyList(),
)

class ConfiguredStore<T> internal constructor(
  val name: String?,
  private val inner: MoleculeState<T>,
) : MoleculeState<T> by inner {
  @Composable override fun observe() = inner.observe()
}

fun <T> StateProvider.configuredStore(config: StoreConfig<T>): ConfiguredStore<T> =
  ConfiguredStore(config.name, store(config.initialState, *config.middleware.toTypedArray()))

fun <T, S> MoleculeState<T>.subscribeTo(
  selector: (T) -> S,
  equals: (S, S) -> Boolean = { a, b -> a == b },
  listener: (S, S) -> Unit,
): () -> Unit {
  var previous = selector(value)
  return subscribe { current, _ ->
    val selected = selector(current)
    if (!equals(previous, selected)) {
      val before = previous
      previous = selected
      listener(selected, before)
    }
  }
}
