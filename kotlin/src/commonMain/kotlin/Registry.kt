package dev.molecule

fun interface NativeSessionView<T> {
  @androidx.compose.runtime.Composable
  fun View(session: T)
}

private val externalLocation = Regex("""([^\s()]+:\d+(?::\d+)?)\)?$""")
private val internalModule =
  Regex(
    """/infrastructure/bond/|/@molecule/app-bond/|/node_modules/@molecule/|""" +
      """@molecule[_-](?:api|app)-|/packages/(?:api|app)/""",
  )

fun firstCallerOutsideMolecule(stack: String? = Throwable().stackTraceToString()): String? {
  if (stack == null)return null
  for (raw in stack.lineSequence()) {
    val line = raw.trim()
    if (!line.startsWith("at "))continue
    val owner = line.removePrefix("at ").substringBefore('(')
    if (listOf("dev.molecule.", "kotlin.", "java.", "jdk.", "org.junit.", "kotlinx.coroutines.").any { owner.startsWith(it) })continue
    val source = externalLocation.find(line)?.groupValues?.get(1) ?: continue
    val path = source.replace('\\', '/')
    if (internalModule.containsMatchIn(path))continue
    val location = source.removePrefix("file://")
    val mount = location.indexOf("/@fs/")
    return if (mount < 0)location else location.drop(mount + 4)
  }
  return null
}

class Key<T : Any>(
  val category: String,
)

class Registry(
  private val log: (String) -> Unit = { println(it) },
) {
  private val entries = mutableMapOf<Pair<Key<*>, String?>, Any>()
  private var first: String? = null
  private var createdAt: String? = null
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
    if (first == null) {
      first = label
      createdAt = firstCallerOutsideMolecule()
    }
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
      val setup = createdAt?.let { " from $it" }.orEmpty()
      val caller = firstCallerOutsideMolecule()?.let { " Called from $it." }.orEmpty()
      val reason =
        first?.let { "Setup already bonded '$it'$setup. Wire this provider at startup." }
          ?: "Called before setup. Resolve providers after initialization."
      error("No '${label(key, name)}' provider bonded. $reason$caller")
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
    createdAt = null
    trace("reset")
  }
}
