package dev.molecule

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

class Key<T : Any>(
  val category: String,
)

class Registry {
  private val entries = mutableMapOf<Pair<Key<*>, String>, Any>()

  fun <T : Any> bond(
    key: Key<T>,
    provider: T,
    name: String = "",
  ) {
    entries[key to name] = provider
  }

  fun <T : Any> setProvider(
    key: Key<T>,
    provider: T,
  ) = bond(key, provider)

  @Suppress("UNCHECKED_CAST")
  fun <T : Any> getProvider(
    key: Key<T>,
    name: String = "",
  ): T = (entries[key to name] ?: error("Missing provider ${key.category}/$name")) as T
}

object Services {
  val storage = Key<Storage>("storage")
  val state = Key<StateProvider>("state")
  val auth = Key<AuthClient>("auth")
  val http = Key<Transport>("http")
  val theme = Key<Boolean>("glass")
}

fun registry(
  persistent: Storage,
  transport: Transport,
  cookies: Boolean,
) = Registry().apply {
  bond(Services.storage, storage(persistent))
  bond(Services.state, stateFactory())
  bond(Services.http, transport)
  bond(Services.auth, AuthClient(getProvider(Services.http), cookies))
  bond(Services.theme, isGlass())
}

class Router(
  initial: String,
  private val navigate: (String) -> Unit,
) {
  private val current = MutableStateFlow(initial)
  val route: StateFlow<String> = current

  fun open(
    path: String,
    signedIn: Boolean,
  ) {
    val safe =
      when {
        signedIn -> "/settings"
        path in setOf("/signup", "/forgot-password", "/reset-password") -> path
        else -> "/login"
      }
    current.value = safe
    navigate(safe)
  }
}
