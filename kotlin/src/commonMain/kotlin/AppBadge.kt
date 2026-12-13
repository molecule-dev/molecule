package dev.molecule
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

enum class BadgePermission { Granted, Denied, Prompt, Unsupported }

data class BadgeCapabilities(
  val supported: Boolean,
  val requiresPermission: Boolean,
  val maxCount: Int? = null,
  val supportsText: Boolean = false,
  val canClear: Boolean = supported,
)

data class BadgeState(
  val count: Int,
  val supported: Boolean,
  val permissionGranted: Boolean,
)

interface BadgeProvider {
  val capabilities: BadgeCapabilities
  val count: Int

  suspend fun permission(): BadgePermission

  suspend fun requestPermission(): BadgePermission

  suspend fun set(count: Int)

  suspend fun increment(amount: Int = 1): Int

  suspend fun decrement(amount: Int = 1): Int

  suspend fun clear() = set(0)

  suspend fun state() = BadgeState(count, capabilities.supported, permission() == BadgePermission.Granted)
}

val badgeKey = Key<BadgeProvider>("badge")

class AppBadge(
  override val capabilities: BadgeCapabilities,
  private val status: suspend () -> BadgePermission = { BadgePermission.Granted },
  private val request: suspend () -> BadgePermission = status,
  private val applyCount: suspend (Int) -> Unit,
) : BadgeProvider {
  private val mutex = Mutex()
  override var count: Int = 0
    private set

  init {
    require((capabilities.maxCount ?: 0) >= 0)
  }

  override suspend fun permission() = if (capabilities.supported)status() else BadgePermission.Unsupported

  override suspend fun requestPermission() = if (capabilities.supported)request() else BadgePermission.Unsupported

  private suspend fun change(compute: (Long) -> Long): Int =
    mutex.withLock {
      check(capabilities.supported)
      val next = compute(count.toLong()).coerceIn(0L, (capabilities.maxCount ?: Int.MAX_VALUE).toLong()).toInt()
      check(next != 0 || capabilities.canClear)
      applyCount(next)
      count = next
      next
    }

  override suspend fun set(count: Int) {
    change { count.toLong() }
  }

  override suspend fun increment(amount: Int) = change { it + amount }

  override suspend fun decrement(amount: Int) = change { it - amount }
}

suspend fun BadgeProvider.setWithPermission(count: Int): Boolean {
  return try {
    val status = permission()
    if (status != BadgePermission.Granted &&
      (status != BadgePermission.Prompt || requestPermission() != BadgePermission.Granted)
    ) {
      return false
    }
    set(count)
    true
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (_: Exception) {
    false
  }
}

fun BadgeProvider.syncBadge(
  scope: CoroutineScope,
  intervalMs: Long = 5000,
  read: suspend () -> Int,
): kotlinx.coroutines.Job {
  require(intervalMs > 0)
  return scope.launch {
    while (isActive) {
      try {
        val next = read()
        currentCoroutineContext().ensureActive()
        set(next)
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        // A transient read or OS failure does not stop future refreshes.
      }
      delay(intervalMs)
    }
  }
}
