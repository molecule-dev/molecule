package dev.molecule

class Key<T : Any>(
  val category: String,
)

class Registry(
  private val log: (String) -> Unit = { println(it) },
) {
  private val entries = mutableMapOf<Pair<Key<*>, String?>, Any>()
  private var first: String? = null
  private var strict = false
  private var verbose = false

  fun configure(
    strict: Boolean = this.strict,
    verbose: Boolean = this.verbose,
  ) {
    this.strict = strict
    this.verbose = verbose
  }

  private fun label(
    key: Key<*>,
    name: String?,
  ) = if (name == null) key.category else "${key.category}:$name"

  private fun trace(message: String) {
    if (verbose) log("[app-bond] $message")
  }

  fun <T : Any> bond(
    key: Key<T>,
    provider: T?,
    name: String? = null,
  ) {
    if (provider == null) {
      require(name == null) { "Use unbond to remove a named provider" }
      unbond(key)
      return
    }
    val slot = key to name
    val label = label(key, name)
    check(!strict || slot !in entries) { "Provider '$label' is already bonded. Unbond first or disable strict mode." }
    if (first == null) first = label
    val previous = entries.put(slot, provider)
    trace(if (previous == null) "bonded '$label'" else "re-bonded '$label' (replaced)")
  }

  fun <T : Any> setProvider(
    key: Key<T>,
    provider: T?,
  ) = bond(key, provider)

  @Suppress("UNCHECKED_CAST")
  fun <T : Any> get(
    key: Key<T>,
    name: String? = null,
  ): T? = entries[key to name] as T?

  fun <T : Any> getProvider(
    key: Key<T>,
    name: String? = null,
  ): T =
    get(key, name) ?: run {
      val reason =
        first?.let { "Setup already bonded '$it'. Wire this provider at startup." }
          ?: "Called before setup. Resolve providers after initialization."
      error("No '${label(key, name)}' provider bonded. $reason")
    }

  fun <T : Any> getAll(key: Key<T>): Map<String, T> =
    entries.keys
      .filter { it.first === key }
      .mapNotNull { it.second }
      .associateWith { getProvider(key, it) }

  fun isBonded(
    key: Key<*>,
    name: String? = null,
  ) = entries.containsKey(key to name)

  fun unbond(
    key: Key<*>,
    name: String? = null,
  ): Boolean {
    val removed = entries.remove(key to name) != null
    trace("unbond '${label(key, name)}' removed=$removed")
    return removed
  }

  fun unbondAll(key: Key<*>) {
    entries.keys.removeAll { it.first === key }
    trace("cleared '${key.category}'")
  }

  fun reset() {
    entries.clear()
    first = null
    trace("reset")
  }
}
