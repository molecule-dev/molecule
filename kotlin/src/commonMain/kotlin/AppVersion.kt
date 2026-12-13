@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlin.time.Clock
import kotlin.time.Instant

/** Default interval between periodic version checks (5 minutes). */
const val DEFAULT_VERSION_CHECK_INTERVAL_MS: Long = 300_000L

/** Default URL queried for deployed build version info. */
const val DEFAULT_VERSION_URL: String = "/version.json"

/** Filename of build-emitted release notes. */
const val RELEASE_NOTES_FILENAME: String = "release-notes.json"

/** HTML `<meta>` tag name carrying the running build's commit time. */
const val BUILD_TIME_META_NAME: String = "molecule-build-time"

// ============================================================================
// SemVer 2.0.0 Parsing, Comparison, Bumping, and Range Evaluation
// ============================================================================

/** SemVer bump increment kind. */
enum class SemVerBump {
  Major,
  Minor,
  Patch,
  Prerelease,
}

/** Semantic Version 2.0.0 value (`major.minor.patch[-prerelease][+build]`). */
data class SemVer(
  val major: Int,
  val minor: Int,
  val patch: Int,
  val prerelease: List<String> = emptyList(),
  val buildMetadata: List<String> = emptyList(),
) : Comparable<SemVer> {
  init {
    require(major >= 0 && minor >= 0 && patch >= 0) {
      "SemVer numeric components must be non-negative: $major.$minor.$patch"
    }
  }

  /** Formats this version back to canonical SemVer 2.0.0 string form. */
  fun format(): String =
    buildString {
      append(major)
        .append('.')
        .append(minor)
        .append('.')
        .append(patch)
      if (prerelease.isNotEmpty()) {
        append('-').append(prerelease.joinToString("."))
      }
      if (buildMetadata.isNotEmpty()) {
        append('+').append(buildMetadata.joinToString("."))
      }
    }

  override fun toString(): String = format()

  /** SemVer 2.0.0 Section 11 precedence (build metadata is ignored). */
  override fun compareTo(other: SemVer): Int {
    if (major != other.major) return major.compareTo(other.major)
    if (minor != other.minor) return minor.compareTo(other.minor)
    if (patch != other.patch) return patch.compareTo(other.patch)
    val aPre = prerelease
    val bPre = other.prerelease
    if (aPre.isEmpty() && bPre.isEmpty()) return 0
    if (aPre.isEmpty()) return 1
    if (bPre.isEmpty()) return -1
    val len = minOf(aPre.size, bPre.size)
    for (i in 0 until len) {
      val cmp = comparePrereleaseIdentifier(aPre[i], bPre[i])
      if (cmp != 0) return cmp
    }
    return aPre.size.compareTo(bPre.size)
  }

  /** Returns a bumped version according to [kind] (clears build metadata). */
  fun bump(
    kind: SemVerBump,
    prereleaseId: String = "alpha",
  ): SemVer =
    when (kind) {
      SemVerBump.Major ->
        if (minor == 0 && patch == 0 && prerelease.isNotEmpty()) {
          SemVer(major, 0, 0)
        } else {
          SemVer(major + 1, 0, 0)
        }
      SemVerBump.Minor ->
        if (patch == 0 && prerelease.isNotEmpty()) {
          SemVer(major, minor, 0)
        } else {
          SemVer(major, minor + 1, 0)
        }
      SemVerBump.Patch ->
        if (prerelease.isNotEmpty()) {
          SemVer(major, minor, patch)
        } else {
          SemVer(major, minor, patch + 1)
        }
      SemVerBump.Prerelease -> {
        if (prerelease.isEmpty()) {
          SemVer(major, minor, patch + 1, listOf(prereleaseId, "0"))
        } else {
          val lastIdx = prerelease.indexOfLast { it.all { ch -> ch.isDigit() } }
          if (lastIdx >= 0 && lastIdx == prerelease.lastIndex) {
            val nextNum = (prerelease[lastIdx].toLongOrNull() ?: 0L) + 1L
            val nextPre = prerelease.dropLast(1) + nextNum.toString()
            SemVer(major, minor, patch, nextPre)
          } else {
            SemVer(major, minor, patch, prerelease + "0")
          }
        }
      }
    }
}

private val SEMVER_REGEX =
  Regex(
    """^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)""" +
      """(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?""" +
      """(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$""",
  )

private fun comparePrereleaseIdentifier(
  a: String,
  b: String,
): Int {
  val aNum = a.toLongOrNull()
  val bNum = b.toLongOrNull()
  return when {
    aNum != null && bNum != null -> aNum.compareTo(bNum)
    aNum != null -> -1
    bNum != null -> 1
    else -> a.compareTo(b)
  }
}

/** Parses a strict SemVer 2.0.0 string (accepting an optional leading `v`/`V`). */
fun parseSemVer(raw: String): SemVer? {
  val match = SEMVER_REGEX.matchEntire(raw.trim()) ?: return null
  val major = match.groupValues[1].toIntOrNull() ?: return null
  val minor = match.groupValues[2].toIntOrNull() ?: return null
  val patch = match.groupValues[3].toIntOrNull() ?: return null
  val preRaw = match.groupValues[4]
  val buildRaw = match.groupValues[5]
  return SemVer(
    major = major,
    minor = minor,
    patch = patch,
    prerelease = if (preRaw.isEmpty()) emptyList() else preRaw.split('.'),
    buildMetadata = if (buildRaw.isEmpty()) emptyList() else buildRaw.split('.'),
  )
}

/** Parses a SemVer string or throws [IllegalArgumentException]. */
fun requireSemVer(raw: String): SemVer = parseSemVer(raw) ?: throw IllegalArgumentException("Invalid SemVer string: \"$raw\"")

/** Compares two SemVer strings according to SemVer 2.0.0 precedence. */
fun compareSemVer(
  a: String,
  b: String,
): Int = requireSemVer(a).compareTo(requireSemVer(b))

private enum class ComparatorOp { Eq, Gt, Gte, Lt, Lte }

private data class SemVerComparator(
  val op: ComparatorOp,
  val target: SemVer,
) {
  fun matches(version: SemVer): Boolean {
    val cmp = version.compareTo(target)
    return when (op) {
      ComparatorOp.Eq -> cmp == 0
      ComparatorOp.Gt -> cmp > 0
      ComparatorOp.Gte -> cmp >= 0
      ComparatorOp.Lt -> cmp < 0
      ComparatorOp.Lte -> cmp <= 0
    }
  }
}

private data class PartialSemVer(
  val major: Int?,
  val minor: Int?,
  val patch: Int?,
  val prerelease: List<String> = emptyList(),
)

private fun parsePartialSemVer(raw: String): PartialSemVer? {
  val cleaned = raw.trim().removePrefix("v").removePrefix("V")
  if (cleaned.isEmpty()) return null
  if (cleaned == "*" || cleaned.equals("x", ignoreCase = true)) {
    return PartialSemVer(null, null, null)
  }
  val withoutBuild = cleaned.substringBefore('+')
  val dashIdx = withoutBuild.indexOf('-')
  val corePart = if (dashIdx >= 0) withoutBuild.substring(0, dashIdx) else withoutBuild
  val prePart = if (dashIdx >= 0) withoutBuild.substring(dashIdx + 1) else ""
  val segments = corePart.split('.')
  if (segments.size > 3) return null

  fun parseSeg(seg: String?): Int? {
    if (seg == null || seg == "*" || seg.equals("x", ignoreCase = true)) return null
    if (seg.length > 1 && seg.startsWith('0')) return -1
    return seg.toIntOrNull()?.takeIf { it >= 0 } ?: -1
  }

  val maj = parseSeg(segments.getOrNull(0))
  val min = parseSeg(segments.getOrNull(1))
  val pat = parseSeg(segments.getOrNull(2))
  if (maj == -1 || min == -1 || pat == -1) return null
  val pre = if (prePart.isEmpty()) emptyList() else prePart.split('.')
  if (pre.any { it.isEmpty() }) return null
  return PartialSemVer(maj, min, pat, pre)
}

private fun expandComparatorToken(token: String): List<SemVerComparator>? {
  val t = token.trim()
  if (t.isEmpty() || t == "*" || t.equals("x", ignoreCase = true)) return emptyList()
  return when {
    t.startsWith(">=") -> {
      val p = parsePartialSemVer(t.removePrefix(">=")) ?: return null
      if (p.major ==
        null
      ) {
        emptyList()
      } else {
        listOf(SemVerComparator(ComparatorOp.Gte, SemVer(p.major, p.minor ?: 0, p.patch ?: 0, p.prerelease)))
      }
    }
    t.startsWith("<=") -> {
      val p = parsePartialSemVer(t.removePrefix("<=")) ?: return null
      when {
        p.major == null -> emptyList()
        p.minor == null -> listOf(SemVerComparator(ComparatorOp.Lt, SemVer(p.major + 1, 0, 0)))
        p.patch == null -> listOf(SemVerComparator(ComparatorOp.Lt, SemVer(p.major, p.minor + 1, 0)))
        else -> listOf(SemVerComparator(ComparatorOp.Lte, SemVer(p.major, p.minor, p.patch, p.prerelease)))
      }
    }
    t.startsWith(">") -> {
      val p = parsePartialSemVer(t.removePrefix(">")) ?: return null
      when {
        p.major == null -> return null
        p.minor == null -> listOf(SemVerComparator(ComparatorOp.Gte, SemVer(p.major + 1, 0, 0)))
        p.patch == null -> listOf(SemVerComparator(ComparatorOp.Gte, SemVer(p.major, p.minor + 1, 0)))
        else -> listOf(SemVerComparator(ComparatorOp.Gt, SemVer(p.major, p.minor, p.patch, p.prerelease)))
      }
    }
    t.startsWith("<") -> {
      val p = parsePartialSemVer(t.removePrefix("<")) ?: return null
      if (p.major == null) {
        null
      } else {
        listOf(SemVerComparator(ComparatorOp.Lt, SemVer(p.major, p.minor ?: 0, p.patch ?: 0, p.prerelease)))
      }
    }
    t.startsWith("^") -> {
      val p = parsePartialSemVer(t.removePrefix("^")) ?: return null
      val maj = p.major ?: return emptyList()
      val min = p.minor
      val pat = p.patch
      val lower = SemVer(maj, min ?: 0, pat ?: 0, p.prerelease)
      val upper =
        when {
          maj > 0 -> SemVer(maj + 1, 0, 0)
          min == null -> SemVer(1, 0, 0)
          min > 0 -> SemVer(0, min + 1, 0)
          pat == null -> SemVer(0, 1, 0)
          else -> SemVer(0, 0, pat + 1)
        }
      listOf(SemVerComparator(ComparatorOp.Gte, lower), SemVerComparator(ComparatorOp.Lt, upper))
    }
    t.startsWith("~") -> {
      val p = parsePartialSemVer(t.removePrefix("~")) ?: return null
      val maj = p.major ?: return emptyList()
      val min = p.minor
      val lower = SemVer(maj, min ?: 0, p.patch ?: 0, p.prerelease)
      val upper = if (min == null) SemVer(maj + 1, 0, 0) else SemVer(maj, min + 1, 0)
      listOf(SemVerComparator(ComparatorOp.Gte, lower), SemVerComparator(ComparatorOp.Lt, upper))
    }
    else -> {
      val clean = t.removePrefix("=")
      val p = parsePartialSemVer(clean) ?: return null
      when {
        p.major == null -> emptyList()
        p.minor == null ->
          listOf(
            SemVerComparator(ComparatorOp.Gte, SemVer(p.major, 0, 0)),
            SemVerComparator(ComparatorOp.Lt, SemVer(p.major + 1, 0, 0)),
          )
        p.patch == null ->
          listOf(
            SemVerComparator(ComparatorOp.Gte, SemVer(p.major, p.minor, 0)),
            SemVerComparator(ComparatorOp.Lt, SemVer(p.major, p.minor + 1, 0)),
          )
        else -> listOf(SemVerComparator(ComparatorOp.Eq, SemVer(p.major, p.minor, p.patch, p.prerelease)))
      }
    }
  }
}

private val HYPHEN_RANGE_REGEX = Regex("""^(\S+)\s+-\s+(\S+)$""")

private fun parseComparatorSet(clause: String): List<SemVerComparator>? {
  val trimmed = clause.trim()
  if (trimmed.isEmpty() || trimmed == "*" || trimmed.equals("x", ignoreCase = true)) return emptyList()
  val hyphen = HYPHEN_RANGE_REGEX.matchEntire(trimmed)
  if (hyphen != null) {
    val low = parsePartialSemVer(hyphen.groupValues[1]) ?: return null
    val high = parsePartialSemVer(hyphen.groupValues[2]) ?: return null
    val comparators = mutableListOf<SemVerComparator>()
    if (low.major != null) {
      comparators.add(SemVerComparator(ComparatorOp.Gte, SemVer(low.major, low.minor ?: 0, low.patch ?: 0, low.prerelease)))
    }
    when {
      high.major == null -> Unit
      high.minor == null -> comparators.add(SemVerComparator(ComparatorOp.Lt, SemVer(high.major + 1, 0, 0)))
      high.patch == null -> comparators.add(SemVerComparator(ComparatorOp.Lt, SemVer(high.major, high.minor + 1, 0)))
      else -> comparators.add(SemVerComparator(ComparatorOp.Lte, SemVer(high.major, high.minor, high.patch, high.prerelease)))
    }
    return comparators
  }
  val tokens =
    trimmed
      .replace(Regex("""([<>]=?|=|~|\^)\s+"""), "$1")
      .split(Regex("""\s+"""))
      .filter { it.isNotEmpty() }
  val all = mutableListOf<SemVerComparator>()
  for (tok in tokens) {
    val expanded = expandComparatorToken(tok) ?: return null
    all.addAll(expanded)
  }
  return all
}

/** Evaluates whether [version] satisfies a SemVer range expression (`^`, `~`, `>=`, `-`, `||`, `*`, `x`). */
fun satisfiesSemVerRange(
  version: SemVer,
  range: String,
): Boolean {
  val clauses = range.split("||")
  for (clause in clauses) {
    val comparators = parseComparatorSet(clause) ?: continue
    if (!comparators.all { it.matches(version) }) continue
    if (version.prerelease.isNotEmpty()) {
      val allowedPrerelease =
        comparators.any { comp ->
          comp.target.prerelease.isNotEmpty() &&
            comp.target.major == version.major &&
            comp.target.minor == version.minor &&
            comp.target.patch == version.patch
        }
      if (!allowedPrerelease) continue
    }
    return true
  }
  return false
}

/** Overload accepting raw SemVer string and range expression. */
fun satisfiesSemVerRange(
  version: String,
  range: String,
): Boolean {
  val parsed = parseSemVer(version) ?: return false
  return satisfiesSemVerRange(parsed, range)
}

// ============================================================================
// Forced Update / Minimum Supported Version Evaluation
// ============================================================================

/** Classification of how a running app version compares to a release policy. */
enum class UpdatePolicyStatus(
  val wire: String,
) {
  UpToDate("up-to-date"),
  UpdateRecommended("update-recommended"),
  UpdateRequired("update-required"),
}

/** Remote version policy describing latest, recommended, and minimum supported versions. */
data class VersionPolicy(
  val latestVersion: String,
  val minSupportedVersion: String? = null,
  val recommendedVersion: String? = null,
  val forceUpdate: Boolean = false,
  val releaseNotesUrl: String? = null,
)

/** Outcome of evaluating a running app version against a [VersionPolicy]. */
data class VersionPolicyEvaluation(
  val status: UpdatePolicyStatus,
  val isUpdateAvailable: Boolean,
  val isForcedUpdate: Boolean,
  val currentVersion: String,
  val targetVersion: String,
  val minSupportedVersion: String? = null,
)

/** Evaluates whether the running [currentVersion] is up-to-date, recommended to update, or forced to update. */
fun evaluateVersionPolicy(
  currentVersion: String,
  policy: VersionPolicy,
): VersionPolicyEvaluation {
  val current = requireSemVer(currentVersion)
  val latest = requireSemVer(policy.latestVersion)
  val minSupported = policy.minSupportedVersion?.let { requireSemVer(it) }
  val recommended = policy.recommendedVersion?.let { requireSemVer(it) } ?: latest

  val belowMin = minSupported != null && current < minSupported
  val forcedByFlag = policy.forceUpdate && current < latest
  if (belowMin || forcedByFlag) {
    return VersionPolicyEvaluation(
      status = UpdatePolicyStatus.UpdateRequired,
      isUpdateAvailable = true,
      isForcedUpdate = true,
      currentVersion = current.format(),
      targetVersion = latest.format(),
      minSupportedVersion = minSupported?.format(),
    )
  }
  if (current < recommended || current < latest) {
    return VersionPolicyEvaluation(
      status = UpdatePolicyStatus.UpdateRecommended,
      isUpdateAvailable = true,
      isForcedUpdate = false,
      currentVersion = current.format(),
      targetVersion = latest.format(),
      minSupportedVersion = minSupported?.format(),
    )
  }
  return VersionPolicyEvaluation(
    status = UpdatePolicyStatus.UpToDate,
    isUpdateAvailable = false,
    isForcedUpdate = false,
    currentVersion = current.format(),
    targetVersion = latest.format(),
    minSupportedVersion = minSupported?.format(),
  )
}

// ============================================================================
// Core Version Provider, Update Checker, and Service Worker Update Lifecycle
// ============================================================================

/** Static build metadata (`@molecule/app-version`). */
data class VersionInfo(
  val buildId: String,
  val version: String,
  val buildTime: String? = null,
  val commitHash: String? = null,
  val branch: String? = null,
  val minSupportedVersion: String? = null,
  val forceUpdate: Boolean = false,
)

/** Reactive version state (`@molecule/app-version`). */
data class VersionState(
  val buildId: String = "",
  val version: String = "",
  val buildTime: String? = null,
  val commitHash: String? = null,
  val branch: String? = null,
  val newBuildId: String? = null,
  val newVersion: String? = null,
  val isUpdateAvailable: Boolean = false,
  val isForcedUpdate: Boolean = false,
  val isServiceWorkerWaiting: Boolean = false,
  val lastChecked: Instant? = null,
  val isChecking: Boolean = false,
)

/** Version lifecycle events (`@molecule/app-version`). */
enum class VersionEvent(
  val wire: String,
) {
  UpdateAvailable("update-available"),
  ServiceWorkerWaiting("service-worker-waiting"),
  ServiceWorkerActivated("service-worker-activated"),
  CheckStart("check-start"),
  CheckComplete("check-complete"),
  CheckError("check-error"),
}

/** Service worker lifecycle transition states. */
enum class ServiceWorkerUpdateState(
  val wire: String,
) {
  Installing("installing"),
  Installed("installed"),
  Waiting("waiting"),
  Activating("activating"),
  Activated("activated"),
  Redundant("redundant"),
}

/** Service worker update event emitted during installation/activation. */
data class ServiceWorkerUpdateEvent(
  val state: ServiceWorkerUpdateState,
  val scriptUrl: String? = null,
  val hasController: Boolean = false,
  val timestamp: Instant = Clock.System.now(),
)

/** Options for periodic update checks. */
data class UpdateCheckOptions(
  val versionUrl: String = DEFAULT_VERSION_URL,
  val intervalMs: Long = DEFAULT_VERSION_CHECK_INTERVAL_MS,
  val immediate: Boolean = true,
)

/** Service worker lifecycle controller exposed by [VersionProvider]. */
interface VersionServiceWorkerController {
  suspend fun register(scriptUrl: String = "/service-worker.js"): Boolean

  suspend fun unregister(): Boolean

  suspend fun update()

  fun skipWaiting()

  fun isWaiting(): Boolean

  fun postMessage(message: Map<String, String>)

  fun getPostedMessages(): List<Map<String, String>>

  fun dispatchUpdateEvent(event: ServiceWorkerUpdateEvent)
}

/** Version provider contract (`@molecule/app-version`). */
interface VersionProvider {
  fun getState(): VersionState

  fun setCurrentVersion(info: VersionInfo)

  suspend fun checkForUpdates(): Boolean

  fun startPeriodicChecks(
    scope: CoroutineScope,
    options: UpdateCheckOptions = UpdateCheckOptions(),
  )

  fun stopPeriodicChecks()

  fun getServiceWorker(): VersionServiceWorkerController

  fun applyUpdate(force: Boolean = false)

  fun dismissUpdate()

  fun on(
    event: VersionEvent,
    handler: (Any?) -> Unit,
  ): () -> Unit

  fun off(
    event: VersionEvent,
    handler: (Any?) -> Unit,
  )

  fun destroy()
}

/** Registry bond key for `@molecule/app-version`. */
val versionKey = Key<VersionProvider>("version")

/** Default multiplatform service worker update controller used by [WebVersionProvider]. */
class WebVersionServiceWorkerController(
  private val onWaiting: (ServiceWorkerUpdateEvent) -> Unit,
  private val onActivated: (ServiceWorkerUpdateEvent) -> Unit,
) : VersionServiceWorkerController {
  private var registeredUrl: String? = null
  private var waiting: Boolean = false
  private var updateChecks: Int = 0
  private val postedMessages = mutableListOf<Map<String, String>>()

  fun isRegistered(): Boolean = registeredUrl != null

  fun updateCheckCount(): Int = updateChecks

  override suspend fun register(scriptUrl: String): Boolean {
    registeredUrl = scriptUrl
    return true
  }

  override suspend fun unregister(): Boolean {
    val wasRegistered = registeredUrl != null
    registeredUrl = null
    waiting = false
    return wasRegistered
  }

  override suspend fun update() {
    if (registeredUrl != null) {
      updateChecks++
    }
  }

  override fun skipWaiting() {
    postMessage(mapOf("type" to "SKIP_WAITING"))
  }

  override fun isWaiting(): Boolean = waiting

  override fun postMessage(message: Map<String, String>) {
    postedMessages.add(message)
  }

  override fun getPostedMessages(): List<Map<String, String>> = postedMessages.toList()

  override fun dispatchUpdateEvent(event: ServiceWorkerUpdateEvent) {
    when (event.state) {
      ServiceWorkerUpdateState.Installed -> {
        if (event.hasController) {
          waiting = true
          onWaiting(event)
        }
      }
      ServiceWorkerUpdateState.Waiting -> {
        waiting = true
        onWaiting(event)
      }
      ServiceWorkerUpdateState.Activated -> {
        waiting = false
        onActivated(event)
      }
      ServiceWorkerUpdateState.Redundant -> {
        waiting = false
      }
      else -> Unit
    }
  }
}

/**
 * Default [VersionProvider] implementation (`@molecule/app-version`).
 * Supports version polling, silent initial hydration, forced-update evaluation,
 * and service-worker-waiting -> activation reload handoff.
 */
class WebVersionProvider(
  private val fetcher: suspend (String) -> VersionInfo,
  private val onReload: () -> Unit = {},
  private val clock: () -> Instant = { Clock.System.now() },
) : VersionProvider {
  private var state: VersionState = VersionState()
  private val listeners = linkedMapOf<VersionEvent, MutableList<(Any?) -> Unit>>()
  private var pollJob: Job? = null
  private var activeVersionUrl: String = DEFAULT_VERSION_URL
  private var reloadPendingOnActivation: Boolean = false
  private var reloaded: Boolean = false

  private val serviceWorker =
    WebVersionServiceWorkerController(
      onWaiting = { event ->
        state = state.copy(isServiceWorkerWaiting = true)
        emit(VersionEvent.ServiceWorkerWaiting, event)
      },
      onActivated = { event ->
        state = state.copy(isServiceWorkerWaiting = false)
        emit(VersionEvent.ServiceWorkerActivated, event)
        if (reloadPendingOnActivation && !reloaded) {
          reloaded = true
          reloadPendingOnActivation = false
          onReload()
        }
      },
    )

  private fun emit(
    event: VersionEvent,
    data: Any?,
  ) {
    listeners[event]?.toList()?.forEach { it(data) }
  }

  override fun getState(): VersionState = state

  override fun setCurrentVersion(info: VersionInfo) {
    state =
      state.copy(
        buildId = info.buildId,
        version = info.version,
        buildTime = info.buildTime,
        commitHash = info.commitHash,
        branch = info.branch,
      )
  }

  override suspend fun checkForUpdates(): Boolean {
    emit(VersionEvent.CheckStart, Unit)
    state = state.copy(isChecking = true)
    return try {
      val newInfo = fetcher(activeVersionUrl)
      val previous = state
      state = state.copy(lastChecked = clock(), isChecking = false)

      val buildChanged = previous.buildId.isNotEmpty() && newInfo.buildId.isNotEmpty() && newInfo.buildId != previous.buildId
      val versionChanged = previous.version.isNotEmpty() && newInfo.version.isNotEmpty() && newInfo.version != previous.version
      val hasUpdate = buildChanged || versionChanged

      val forced =
        if (previous.version.isNotEmpty() && newInfo.version.isNotEmpty() && parseSemVer(previous.version) != null &&
          parseSemVer(newInfo.version) != null
        ) {
          val policyEval =
            evaluateVersionPolicy(
              currentVersion = previous.version,
              policy =
                VersionPolicy(
                  latestVersion = newInfo.version,
                  minSupportedVersion = newInfo.minSupportedVersion,
                  forceUpdate = newInfo.forceUpdate,
                ),
            )
          policyEval.isForcedUpdate
        } else {
          newInfo.forceUpdate && hasUpdate
        }

      if (hasUpdate || forced) {
        state =
          state.copy(
            newBuildId = newInfo.buildId,
            newVersion = newInfo.version,
            isUpdateAvailable = true,
            isForcedUpdate = forced,
          )
        emit(VersionEvent.UpdateAvailable, previous to newInfo)
        return true
      }

      if (previous.buildId.isEmpty() && newInfo.buildId.isNotEmpty()) {
        state = state.copy(buildId = newInfo.buildId)
      }
      if (previous.version.isEmpty() && newInfo.version.isNotEmpty()) {
        state = state.copy(version = newInfo.version)
      }
      emit(VersionEvent.CheckComplete, false)
      false
    } catch (cancelled: CancellationException) {
      state = state.copy(isChecking = false)
      throw cancelled
    } catch (err: Exception) {
      state = state.copy(isChecking = false)
      emit(VersionEvent.CheckError, err)
      false
    }
  }

  override fun startPeriodicChecks(
    scope: CoroutineScope,
    options: UpdateCheckOptions,
  ) {
    stopPeriodicChecks()
    activeVersionUrl = options.versionUrl
    val interval = options.intervalMs.coerceAtLeast(1L)
    pollJob =
      scope.launch {
        if (options.immediate) {
          checkForUpdates()
        }
        while (isActive) {
          delay(interval)
          checkForUpdates()
        }
      }
  }

  override fun stopPeriodicChecks() {
    pollJob?.cancel()
    pollJob = null
  }

  override fun getServiceWorker(): VersionServiceWorkerController = serviceWorker

  override fun applyUpdate(force: Boolean) {
    if (state.isServiceWorkerWaiting) {
      reloadPendingOnActivation = true
      reloaded = false
      serviceWorker.skipWaiting()
      return
    }
    if (force || state.isUpdateAvailable) {
      onReload()
    }
  }

  override fun dismissUpdate() {
    if (state.isForcedUpdate) return
    state = state.copy(isUpdateAvailable = false)
  }

  override fun on(
    event: VersionEvent,
    handler: (Any?) -> Unit,
  ): () -> Unit {
    val list = listeners.getOrPut(event) { mutableListOf() }
    if (handler !in list) list.add(handler)
    return { off(event, handler) }
  }

  override fun off(
    event: VersionEvent,
    handler: (Any?) -> Unit,
  ) {
    listeners[event]?.remove(handler)
  }

  override fun destroy() {
    stopPeriodicChecks()
    listeners.clear()
  }
}

// ============================================================================
// Release Notes Parsing, Summarization, and SW Template Generation
// ============================================================================

/** Release note change classification (`@molecule/app-version`). */
enum class ReleaseNoteType(
  val wire: String,
) {
  Feat("feat"),
  Fix("fix"),
  Perf("perf"),
  Other("other"),
}

/** One entry in `release-notes.json`. */
data class ReleaseNoteEntry(
  val type: ReleaseNoteType,
  val time: String,
  val text: String? = null,
)

/** Shape of `release-notes.json`. */
data class ReleaseNotes(
  val builtAt: String? = null,
  val entries: List<ReleaseNoteEntry> = emptyList(),
)

/** Full and compact one-line update summaries for the update banner. */
data class UpdateSummary(
  val text: String,
  val compact: String,
)

private val INTERNAL_COMMIT_TYPES = setOf("test", "tests", "ci", "docs", "style", "build")
private val RELEASE_NOTE_TRAILER_REGEX =
  Regex("""^release-note:\s*(.+)$""", setOf(RegexOption.IGNORE_CASE, RegexOption.MULTILINE))
private val CONVENTIONAL_COMMIT_REGEX = Regex("""^(\w+)(?:\([^)]*\))?!?:\s*(.+)$""")

private fun sentenceCaseReleaseNote(text: String): String {
  val trimmed = text.trimEnd('.').trim()
  if (trimmed.isEmpty()) return ""
  return trimmed.first().uppercaseChar() + trimmed.drop(1)
}

/** Converts a conventional commit into a [ReleaseNoteEntry], or `null` for internal/hidden commits. */
fun commitToReleaseNote(
  time: String,
  subject: String,
  body: String = "",
): ReleaseNoteEntry? {
  val trailer =
    RELEASE_NOTE_TRAILER_REGEX
      .find(body)
      ?.groupValues
      ?.get(1)
      ?.trim()
  if (trailer != null && trailer.equals("none", ignoreCase = true)) return null

  val match = CONVENTIONAL_COMMIT_REGEX.matchEntire(subject.trim())
  val kind = match?.groupValues?.get(1)?.lowercase()
  if (kind != null && kind in INTERNAL_COMMIT_TYPES) return null

  val type =
    when (kind) {
      "feat" -> ReleaseNoteType.Feat
      "fix" -> ReleaseNoteType.Fix
      "perf" -> ReleaseNoteType.Perf
      else -> ReleaseNoteType.Other
    }
  val description = trailer ?: if (type == ReleaseNoteType.Other) null else match?.groupValues?.get(2)?.trim()
  val text = description?.let { sentenceCaseReleaseNote(it) }?.takeIf { it.isNotEmpty() }
  return ReleaseNoteEntry(type = type, time = time, text = text)
}

private fun joinConjunctionList(
  parts: List<String>,
  compact: Boolean,
): String {
  val line =
    when {
      parts.isEmpty() -> ""
      parts.size == 1 -> parts[0]
      compact -> parts.joinToString(", ")
      parts.size == 2 -> "${parts[0]} and ${parts[1]}"
      else -> parts.dropLast(1).joinToString(", ") + ", and " + parts.last()
    }
  if (line.isEmpty()) return ""
  return line.first().uppercaseChar() + line.drop(1)
}

/** Summarizes release notes newer than [since] into one concise banner line. */
fun summarizeReleaseNotes(
  notes: ReleaseNotes,
  since: String?,
  compact: Boolean = false,
  translate: ((key: String, fallback: String) -> String)? = null,
): String? {
  val sinceInstant = if (since.isNullOrBlank()) null else runCatching { Instant.parse(since) }.getOrNull()
  if (sinceInstant == null) return null

  val changes =
    notes.entries.filter { entry ->
      val t = runCatching { Instant.parse(entry.time) }.getOrNull()
      t != null && t > sinceInstant
    }
  val features = changes.count { it.type == ReleaseNoteType.Feat }
  val fixes = changes.count { it.type == ReleaseNoteType.Fix }
  val perf = changes.count { it.type == ReleaseNoteType.Perf }
  val notable = features + fixes + perf

  fun tr(
    key: String,
    fallback: String,
  ): String = translate?.invoke(key, fallback) ?: fallback

  if (notable == 0) {
    return if (changes.isNotEmpty()) tr("version.summary.minor", "Minor improvements") else null
  }
  if (notable == 1) {
    val specific = changes.firstOrNull { it.type != ReleaseNoteType.Other }?.text
    val maxLen = if (compact) 40 else 80
    if (specific != null && specific.length <= maxLen) return specific
  }

  val parts = mutableListOf<String>()
  if (features > 0) {
    parts.add(
      when {
        compact && features == 1 -> tr("version.summary.featuresShort_one", "$features feature")
        compact -> tr("version.summary.featuresShort", "$features features")
        features == 1 -> tr("version.summary.features_one", "$features new feature")
        else -> tr("version.summary.features", "$features new features")
      },
    )
  }
  if (fixes > 0) {
    parts.add(
      when {
        compact && fixes == 1 -> tr("version.summary.fixesShort_one", "$fixes fix")
        compact -> tr("version.summary.fixesShort", "$fixes fixes")
        fixes == 1 -> tr("version.summary.fixes_one", "$fixes bug fixed")
        else -> tr("version.summary.fixes", "$fixes bugs fixed")
      },
    )
  }
  if (perf > 0) {
    parts.add(
      if (compact) {
        tr("version.summary.performanceShort", "faster")
      } else {
        tr("version.summary.performance", "performance improvements")
      },
    )
  }
  return joinConjunctionList(parts, compact)
}

/** Options for [generateServiceWorkerTemplate]. */
data class ServiceWorkerTemplateOptions(
  val pushNotifications: Boolean = false,
  val maxImageCacheEntries: Int = 50,
  val imageCacheExtensions: List<String> = emptyList(),
)

/** Generates the Workbox service worker source template (`@molecule/app-version`). */
fun generateServiceWorkerTemplate(options: ServiceWorkerTemplateOptions = ServiceWorkerTemplateOptions()): String {
  val allImageExts = listOf("png") + options.imageCacheExtensions
  val imageMatch =
    if (allImageExts.size == 1) {
      "url.pathname.endsWith('.${allImageExts[0]}')"
    } else {
      "(/\\.(${allImageExts.joinToString("|")})$/).test(url.pathname)"
    }
  val pushBlock =
    if (options.pushNotifications) {
      """
      |
      |self.addEventListener('push', (event) => {
      |  const data = event.data?.json()
      |  if (data?.title) event.waitUntil(self.registration.showNotification(data.title, data))
      |})
      |self.onnotificationclick = (event) => {
      |  event.notification.close()
      |  event.waitUntil(self.clients.openWindow('/'))
      |}
      """.trimMargin()
    } else {
      ""
    }
  val focusCase =
    if (options.pushNotifications) {
      "\n    case 'WINDOW_FOCUSED':\n      return event.waitUntil(self.registration.getNotifications().then((ns) => ns.forEach((n) => n.close())))"
    } else {
      ""
    }
  return """
    |import { clientsClaim } from 'workbox-core'
    |import { ExpirationPlugin } from 'workbox-expiration'
    |import { precacheAndRoute, createHandlerBoundToURL } from 'workbox-precaching'
    |import { registerRoute } from 'workbox-routing'
    |import { StaleWhileRevalidate } from 'workbox-strategies'
    |
    |clientsClaim()
    |precacheAndRoute(self.__WB_MANIFEST)
    |registerRoute(({ request, url }) => request.mode === 'navigate' && !url.pathname.startsWith('/_'), createHandlerBoundToURL('/index.html'))
    |registerRoute(({ url }) => url.origin === self.location.origin && $imageMatch, new StaleWhileRevalidate({ cacheName: 'images', plugins: [new ExpirationPlugin({ maxEntries: ${options.maxImageCacheEntries} })] }))$pushBlock
    |
    |self.addEventListener('message', (event) => {
    |  switch (event.data?.type) {
    |    case 'SKIP_WAITING':
    |      return event.waitUntil(self.skipWaiting())$focusCase
    |    default:
    |      return
    |  }
    |})
    """.trimMargin()
}
