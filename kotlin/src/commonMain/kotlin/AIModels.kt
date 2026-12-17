package dev.molecule

import io.ktor.http.encodeURLParameter
import kotlinx.datetime.TimeZone
import kotlinx.datetime.toLocalDateTime
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.time.Clock
import kotlin.time.ExperimentalTime

enum class AIProviderId(
  val wire: String,
  val brandColor: String,
) {
  Anthropic("anthropic", "#d97706"),
  OpenAI("openai", "#10b981"),
  Google("google", "#3b82f6"),
  XAI("xai", "#ef4444"),
  DeepSeek("deepseek", "#4d6bfe"),
  Meta("meta", "#6366f1"),
  Moonshot("moonshot", "#8b5cf6"),
  MiniMax("minimax", "#ec4899"),
  Alibaba("alibaba", "#f97316"),
  Zhipu("zhipu", "#14b8a6"),
  Mistral("mistral", "#fa520f"),
  Custom("custom", "#64748b"),
  ;

  companion object {
    fun fromWire(value: String): AIProviderId = entries.firstOrNull { it.wire == value } ?: Custom
  }
}

val PROVIDER_BRAND_COLORS: Map<AIProviderId, String> = AIProviderId.entries.associateWith { it.brandColor }

data class RegionModelPricing(
  val inputPricePerMTok: Double,
  val outputPricePerMTok: Double,
  val cacheReadPricePerMTok: Double? = null,
  val cacheWritePricePerMTok: Double? = null,
)

data class PeakPricingWindow(
  val startMinuteUtc: Int,
  val endMinuteUtc: Int,
  val daysOfWeekUtc: List<Int>? = null,
)

data class PeakPricingConfig(
  val windows: List<PeakPricingWindow>,
  val multiplier: Double,
  val excludedDatesUtc: List<String>? = null,
)

data class FastPricingConfig(
  val inputPricePerMTok: Double,
  val outputPricePerMTok: Double,
  val cacheReadPricePerMTok: Double,
  val cacheWritePricePerMTok: Double,
)

data class AppModelDefinition(
  val id: String,
  val provider: AIProviderId,
  val label: String,
  val description: String,
  val contextWindow: Int,
  val maxOutputTokens: Int,
  val supportsThinking: Boolean = false,
  val thinkingBudgetTokens: Int = 0,
  val thinkingConfigurable: Boolean = false,
  val supportedEffortLevels: List<String>? = null,
  val defaultEffortLevel: String? = null,
  val effortBudgetTokens: Map<String, Int>? = null,
  val supportsVision: Boolean = false,
  val supportsPromptCaching: Boolean = false,
  val supportsTools: Boolean = false,
  val webSearchToolType: String? = null,
  val codeExecutionToolType: String? = null,
  val webFetchToolType: String? = null,
  val freeTier: Boolean = false,
  val freeTierRegions: List<String>? = null,
  val regions: List<String>? = null,
  val regionPricing: Map<String, RegionModelPricing>? = null,
  val inputPricePerMTok: Double = 0.0,
  val outputPricePerMTok: Double = 0.0,
  val cacheReadPricePerMTok: Double = 0.0,
  val cacheWritePricePerMTok: Double = 0.0,
  val peakPricing: PeakPricingConfig? = null,
  val fastPricing: FastPricingConfig? = null,
  val knowledgeCutoff: String = "",
  val deprecatedAt: String? = null,
  val disabled: Boolean = false,
  val supersededBy: String? = null,
)

data class AppModeModelDefaults(
  val plan: String,
  val execute: String,
  val commit: String,
  val compact: String,
)

data class AIModelCatalog(
  val models: List<AppModelDefinition>,
  val defaults: AppModeModelDefaults? = null,
)

data class EffortOption(
  val value: String,
)

private val legacyAbstractLevels = listOf("S", "M", "L", "XL")

private val effortNameRank =
  mapOf(
    "none" to 0,
    "minimal" to 1,
    "low" to 2,
    "medium" to 3,
    "high" to 4,
    "xhigh" to 5,
    "max" to 6,
  )

fun effortOptionsForModel(model: AppModelDefinition?): List<EffortOption> = model?.supportedEffortLevels.orEmpty().map { EffortOption(it) }

fun defaultEffortForModel(model: AppModelDefinition?): String? {
  val levels = model?.supportedEffortLevels?.takeIf { it.isNotEmpty() } ?: return null
  return model.defaultEffortLevel ?: levels[(levels.size - 1) / 2]
}

fun nativeEffortName(
  model: AppModelDefinition?,
  value: String?,
): String? {
  val levels = model?.supportedEffortLevels?.takeIf { it.isNotEmpty() } ?: return null
  val fallback = model.defaultEffortLevel ?: levels[(levels.size - 1) / 2]
  if (value.isNullOrEmpty()) return fallback
  if (value in levels) return value
  if ("off" in levels) return fallback
  val legacyIdx = legacyAbstractLevels.indexOf(value)
  if (legacyIdx != -1) {
    val pos = ((legacyIdx.toDouble() / (legacyAbstractLevels.size - 1)) * (levels.size - 1)).roundToInt()
    return levels[pos]
  }
  val wantRank = effortNameRank[value]
  if (wantRank != null) {
    var nearest: String? = null
    var best = Int.MAX_VALUE
    for (level in levels) {
      val rank = effortNameRank[level] ?: continue
      val dist = abs(rank - wantRank)
      if (dist < best) {
        best = dist
        nearest = level
      }
    }
    if (nearest != null) return nearest
  }
  return fallback
}

fun formatTokenCount(tokens: Double): String {
  if (!tokens.isFinite()) return "0"
  if (tokens >= 1_000_000.0) {
    val m = tokens / 1_000_000.0
    if (floor(m) == m) return "${m.toLong()}M"
    val tenths = (m * 10.0).roundToInt()
    return if (tenths % 10 == 0) "${tenths / 10}M" else "${tenths / 10}.${tenths % 10}M"
  }
  if (tokens >= 1_000.0) {
    val k = tokens / 1_000.0
    return "${if (floor(k) == k) k.toLong() else k.roundToInt().toLong()}K"
  }
  return if (floor(tokens) == tokens) tokens.toLong().toString() else tokens.toString()
}

fun formatTokenCount(tokens: Int): String = formatTokenCount(tokens.toDouble())

fun isSelectableModel(model: AppModelDefinition): Boolean = !model.disabled && model.supersededBy == null

fun pickFreeTierModel(models: List<AppModelDefinition>): AppModelDefinition? = models.firstOrNull { it.freeTier && isSelectableModel(it) }

@OptIn(ExperimentalTime::class)
fun todayUtcDate(): String {
  val date =
    Clock.System
      .now()
      .toLocalDateTime(TimeZone.UTC)
      .date
  return date.toString()
}

fun isDeprecatedModel(
  model: AppModelDefinition,
  now: String = todayUtcDate(),
): Boolean = model.deprecatedAt != null && model.deprecatedAt <= now

data class ModelDeprecationPartition(
  val current: List<AppModelDefinition>,
  val deprecated: List<AppModelDefinition>,
)

fun partitionByDeprecation(
  models: List<AppModelDefinition>,
  now: String = todayUtcDate(),
): ModelDeprecationPartition {
  val current = mutableListOf<AppModelDefinition>()
  val deprecated = mutableListOf<AppModelDefinition>()
  for (model in models) {
    if (!isSelectableModel(model)) continue
    if (isDeprecatedModel(model, now)) deprecated.add(model) else current.add(model)
  }
  return ModelDeprecationPartition(current, deprecated)
}

fun parseAIModelCatalog(payload: JsonObject): AIModelCatalog {
  val models = payload["models"]?.jsonArray?.map { parseAppModelDefinition(it.jsonObject) }.orEmpty()
  val defaultsObj = payload["defaults"]?.jsonObject
  val defaults =
    defaultsObj?.let {
      AppModeModelDefaults(
        plan = it["plan"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        execute = it["execute"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        commit = it["commit"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        compact = it["compact"]?.jsonPrimitive?.contentOrNull.orEmpty(),
      )
    }
  return AIModelCatalog(models, defaults)
}

private fun JsonArray.stringList(): List<String> = mapNotNull { it.jsonPrimitive.contentOrNull }

private fun parseAppModelDefinition(obj: JsonObject): AppModelDefinition {
  val regionPricingObj = obj["regionPricing"]?.jsonObject
  val regionPricing =
    regionPricingObj?.entries?.associate { (region, el) ->
      val rp = el.jsonObject
      region to
        RegionModelPricing(
          inputPricePerMTok = rp["inputPricePerMTok"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
          outputPricePerMTok = rp["outputPricePerMTok"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
          cacheReadPricePerMTok = rp["cacheReadPricePerMTok"]?.jsonPrimitive?.doubleOrNull,
          cacheWritePricePerMTok = rp["cacheWritePricePerMTok"]?.jsonPrimitive?.doubleOrNull,
        )
    }
  val peakObj = obj["peakPricing"]?.jsonObject
  val peakPricing =
    peakObj?.let { p ->
      PeakPricingConfig(
        windows =
          p["windows"]
            ?.jsonArray
            ?.map { wEl ->
              val w = wEl.jsonObject
              PeakPricingWindow(
                startMinuteUtc = w["startMinuteUtc"]?.jsonPrimitive?.intOrNull ?: 0,
                endMinuteUtc = w["endMinuteUtc"]?.jsonPrimitive?.intOrNull ?: 0,
                daysOfWeekUtc = w["daysOfWeekUtc"]?.jsonArray?.mapNotNull { it.jsonPrimitive.intOrNull },
              )
            }.orEmpty(),
        multiplier = p["multiplier"]?.jsonPrimitive?.doubleOrNull ?: 1.0,
        excludedDatesUtc = p["excludedDatesUtc"]?.jsonArray?.stringList(),
      )
    }
  val fastObj = obj["fastPricing"]?.jsonObject
  val fastPricing =
    fastObj?.let { f ->
      FastPricingConfig(
        inputPricePerMTok = f["inputPricePerMTok"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
        outputPricePerMTok = f["outputPricePerMTok"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
        cacheReadPricePerMTok = f["cacheReadPricePerMTok"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
        cacheWritePricePerMTok = f["cacheWritePricePerMTok"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
      )
    }
  return AppModelDefinition(
    id = obj["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
    provider = AIProviderId.fromWire(obj["provider"]?.jsonPrimitive?.contentOrNull.orEmpty()),
    label = obj["label"]?.jsonPrimitive?.contentOrNull.orEmpty(),
    description = obj["description"]?.jsonPrimitive?.contentOrNull.orEmpty(),
    contextWindow = obj["contextWindow"]?.jsonPrimitive?.intOrNull ?: 0,
    maxOutputTokens = obj["maxOutputTokens"]?.jsonPrimitive?.intOrNull ?: 0,
    supportsThinking = obj["supportsThinking"]?.jsonPrimitive?.booleanOrNull ?: false,
    thinkingBudgetTokens = obj["thinkingBudgetTokens"]?.jsonPrimitive?.intOrNull ?: 0,
    thinkingConfigurable = obj["thinkingConfigurable"]?.jsonPrimitive?.booleanOrNull ?: false,
    supportedEffortLevels = obj["supportedEffortLevels"]?.jsonArray?.stringList(),
    defaultEffortLevel = obj["defaultEffortLevel"]?.jsonPrimitive?.contentOrNull,
    effortBudgetTokens =
      obj["effortBudgetTokens"]
        ?.jsonObject
        ?.entries
        ?.mapNotNull { (k, v) ->
          v.jsonPrimitive.intOrNull?.let { k to it }
        }?.toMap(),
    supportsVision = obj["supportsVision"]?.jsonPrimitive?.booleanOrNull ?: false,
    supportsPromptCaching = obj["supportsPromptCaching"]?.jsonPrimitive?.booleanOrNull ?: false,
    supportsTools = obj["supportsTools"]?.jsonPrimitive?.booleanOrNull ?: false,
    webSearchToolType = obj["webSearchToolType"]?.jsonPrimitive?.contentOrNull,
    codeExecutionToolType = obj["codeExecutionToolType"]?.jsonPrimitive?.contentOrNull,
    webFetchToolType = obj["webFetchToolType"]?.jsonPrimitive?.contentOrNull,
    freeTier = obj["freeTier"]?.jsonPrimitive?.booleanOrNull ?: false,
    freeTierRegions = obj["freeTierRegions"]?.jsonArray?.stringList(),
    regions = obj["regions"]?.jsonArray?.stringList(),
    regionPricing = regionPricing,
    inputPricePerMTok = obj["inputPricePerMTok"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
    outputPricePerMTok = obj["outputPricePerMTok"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
    cacheReadPricePerMTok = obj["cacheReadPricePerMTok"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
    cacheWritePricePerMTok = obj["cacheWritePricePerMTok"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
    peakPricing = peakPricing,
    fastPricing = fastPricing,
    knowledgeCutoff = obj["knowledgeCutoff"]?.jsonPrimitive?.contentOrNull.orEmpty(),
    deprecatedAt = obj["deprecatedAt"]?.jsonPrimitive?.contentOrNull,
    disabled = obj["disabled"]?.jsonPrimitive?.booleanOrNull ?: false,
    supersededBy = obj["supersededBy"]?.jsonPrimitive?.contentOrNull,
  )
}

suspend fun loadAIModelCatalog(
  transport: Transport,
  path: String = "ai/models",
  projectId: String? = null,
  token: String? = null,
): AIModelCatalog {
  val cleanPath = path.trimStart('/')
  val url = if (projectId != null) "$cleanPath?projectId=${projectId.encodeURLParameter()}" else cleanPath
  val reply = transport.send("GET", url, null, token)
  return parseAIModelCatalog(reply.data)
}

suspend fun loadAIModels(
  transport: Transport,
  path: String = "ai/models",
  projectId: String? = null,
  token: String? = null,
): List<AppModelDefinition> = loadAIModelCatalog(transport, path, projectId, token).models
