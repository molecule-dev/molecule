package dev.molecule
import io.ktor.client.HttpClient
import io.ktor.client.request.get
import io.ktor.client.request.headers
import io.ktor.client.request.parameter
import io.ktor.client.statement.bodyAsText
import io.ktor.http.isSuccess
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.double
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

enum class ServiceStatus { Operational, Degraded, Down, Unknown }

enum class IncidentSeverity { Minor, Major, Critical }

enum class IncidentStatus { Investigating, Identified, Monitoring, Resolved }

enum class UptimePeriod(
  val key: String,
) {
  Hour("1h"),
  Day("24h"),
  Week("7d"),
  Month("30d"),
  Quarter("90d"),
}

data class StatusService(
  val id: String,
  val name: String,
  val url: String,
  val status: ServiceStatus,
  val groupName: String? = null,
  val latencyMs: Double? = null,
  val lastCheckedAt: String? = null,
)

data class StatusIncident(
  val id: String,
  val serviceId: String,
  val title: String,
  val severity: IncidentSeverity,
  val status: IncidentStatus,
  val startedAt: String,
  val createdAt: String,
  val updatedAt: String,
  val description: String? = null,
  val serviceName: String? = null,
  val resolvedAt: String? = null,
)

data class UptimeWindow(
  val window: UptimePeriod,
  val uptimePct: Double,
  val totalChecks: Int,
  val upChecks: Int,
  val avgLatencyMs: Double,
)

data class ServiceUptime(
  val serviceId: String,
  val serviceName: String,
  val windows: List<UptimeWindow>,
)

data class SystemStatus(
  val status: ServiceStatus,
  val services: List<StatusService>,
  val activeIncidents: List<StatusIncident>,
  val lastUpdated: String,
)

data class StatusDashboardConfig(
  val apiBaseUrl: String? = null,
  val pollIntervalMs: Long = 30000,
  val headers: Map<String, String> = emptyMap(),
  val siteName: String? = null,
) {
  init {
    require(pollIntervalMs > 0)
  }
}

data class StatusDashboardState(
  val systemStatus: SystemStatus? = null,
  val incidents: List<StatusIncident> = emptyList(),
  val uptimeData: List<ServiceUptime> = emptyList(),
  val isLoading: Boolean = false,
  val error: String? = null,
  val lastFetched: String? = null,
)

interface StatusDashboardProvider {
  suspend fun fetchStatus(config: StatusDashboardConfig): SystemStatus

  suspend fun fetchIncidents(
    config: StatusDashboardConfig,
    status: IncidentStatus? = null,
    limit: Int? = null,
  ): List<StatusIncident>

  suspend fun fetchUptime(
    config: StatusDashboardConfig,
    serviceId: String? = null,
  ): List<ServiceUptime>

  fun startPolling(
    scope: CoroutineScope,
    config: StatusDashboardConfig,
    onUpdate: (SystemStatus) -> Unit,
  ): () -> Unit

  fun stopPolling()
}

val statusDashboardKey = Key<StatusDashboardProvider>("status-dashboard")

private fun JsonObject.textField(key: String) = requireNotNull(getValue(key).jsonPrimitive.contentOrNull)

private fun JsonObject.optionalField(key: String) = (get(key) as? JsonPrimitive)?.contentOrNull

private inline fun <reified T : Enum<T>> JsonObject.enumField(key: String): T {
  val name = textField(key)
  return enumValues<T>().first { it.name.equals(name, true) }
}

private fun JsonObject.incident() =
  StatusIncident(
    textField("id"),
    textField("serviceId"),
    textField("title"),
    enumField("severity"),
    enumField("status"),
    textField("startedAt"),
    textField("createdAt"),
    textField("updatedAt"),
    optionalField("description"),
    optionalField("serviceName"),
    optionalField("resolvedAt"),
  )

private fun JsonObject.service() =
  StatusService(
    textField("id"),
    textField("name"),
    textField("url"),
    enumField("status"),
    optionalField("groupName"),
    get("latencyMs")?.jsonPrimitive?.doubleOrNull,
    optionalField("lastCheckedAt"),
  )

private fun JsonObject.uptime() =
  ServiceUptime(
    textField("serviceId"),
    textField("serviceName"),
    getValue("windows").jsonArray.map { value ->
      val window = value.jsonObject
      UptimeWindow(
        UptimePeriod.entries.first {
          it.key == window.textField("window")
        },
        window
          .getValue(
            "uptimePct",
          ).jsonPrimitive.double,
        window
          .getValue(
            "totalChecks",
          ).jsonPrimitive.int,
        window.getValue("upChecks").jsonPrimitive.int,
        window.getValue("avgLatencyMs").jsonPrimitive.double,
      )
    },
  )

/** Start and stop polling from the same UI dispatcher as the owning scope. */
class HttpStatusDashboard(
  private val client: HttpClient,
  private val baseUrl: String,
  private val headers: Map<String, String> = emptyMap(),
  private val strings: Strings = Strings(emptyMap()),
) : StatusDashboardProvider {
  private val jobs = MutableStateFlow(emptySet<Job>())

  private suspend fun read(
    config: StatusDashboardConfig,
    suffix: String = "",
    params: Map<String, String> = emptyMap(),
  ): JsonObject {
    val base = (config.apiBaseUrl ?: baseUrl).trimEnd('/')
    val response =
      client.get("$base/status$suffix") {
        headers { for ((key, value) in this@HttpStatusDashboard.headers + config.headers)set(key, value) }
        for ((key, value) in params)parameter(key, value)
      }
    if (!response.status.isSuccess()) {
      if (suffix.isNotEmpty()) return JsonObject(emptyMap())
      error(
        strings.t(
          "statusDashboard.error.fetchFailed",
          "Failed to fetch status: HTTP {{status}}",
          mapOf("status" to response.status.value.toString()),
        ),
      )
    }
    return Json.parseToJsonElement(response.bodyAsText()).jsonObject
  }

  override suspend fun fetchStatus(config: StatusDashboardConfig): SystemStatus {
    val body = read(config)
    return SystemStatus(
      body.enumField("status"),
      body.getValue("services").jsonArray.map {
        it.jsonObject.service()
      },
      body.getValue("activeIncidents").jsonArray.map { it.jsonObject.incident() },
      body.textField("lastUpdated"),
    )
  }

  override suspend fun fetchIncidents(
    config: StatusDashboardConfig,
    status: IncidentStatus?,
    limit: Int?,
  ): List<StatusIncident> {
    val params =
      buildMap {
        if (status != null) put("status", status.name.lowercase())
        if (limit != null && limit != 0) put("limit", limit.toString())
      }
    return read(config, "/incidents", params)["incidents"]?.jsonArray?.map { it.jsonObject.incident() }.orEmpty()
  }

  override suspend fun fetchUptime(
    config: StatusDashboardConfig,
    serviceId: String?,
  ): List<ServiceUptime> {
    val params = if (serviceId.isNullOrEmpty()) emptyMap() else mapOf("serviceId" to serviceId)
    return read(config, "/uptime", params)["uptime"]?.jsonArray?.map { it.jsonObject.uptime() }.orEmpty()
  }

  override fun startPolling(
    scope: CoroutineScope,
    config: StatusDashboardConfig,
    onUpdate: (SystemStatus) -> Unit,
  ): () -> Unit {
    val job =
      scope.launch(start = CoroutineStart.LAZY) {
        while (isActive) {
          val snapshot =
            try {
              fetchStatus(config)
            } catch (cancelled: CancellationException) {
              throw cancelled
            } catch (_: Exception) {
              null
            }
          currentCoroutineContext().ensureActive()
          if (snapshot != null) onUpdate(snapshot)
          delay(config.pollIntervalMs)
        }
      }
    jobs.update { it + job }
    job.invokeOnCompletion { jobs.update { it - job } }
    job.start()
    return { job.cancel() }
  }

  override fun stopPolling() {
    jobs.value.forEach { it.cancel() }
  }
}
