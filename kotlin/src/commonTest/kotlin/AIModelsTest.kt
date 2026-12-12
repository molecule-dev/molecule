package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AIModelsTest {
  @Test
  fun effortResolutionHandlesNativeLegacyOffAndBudgetModels() {
    val nativeModel =
      AppModelDefinition(
        id = "model-native",
        provider = AIProviderId.OpenAI,
        label = "Native",
        description = "Native effort",
        contextWindow = 200_000,
        maxOutputTokens = 16_000,
        supportedEffortLevels = listOf("low", "high", "xhigh", "max"),
        defaultEffortLevel = "high",
      )
    assertEquals(listOf("low", "high", "xhigh", "max"), effortOptionsForModel(nativeModel).map { it.value })
    assertEquals("high", defaultEffortForModel(nativeModel))
    assertEquals("xhigh", nativeEffortName(nativeModel, "xhigh"))
    assertEquals("low", nativeEffortName(nativeModel, "S"))
    assertEquals("max", nativeEffortName(nativeModel, "XL"))
    assertEquals("low", nativeEffortName(nativeModel, "minimal"))
    assertEquals("low", nativeEffortName(nativeModel, "medium"))
    assertEquals("high", nativeEffortName(nativeModel, "unknown"))

    val optionalModel =
      nativeModel.copy(
        id = "model-optional",
        supportedEffortLevels = listOf("off", "low", "high", "max"),
        defaultEffortLevel = "low",
      )
    assertEquals("off", nativeEffortName(optionalModel, "off"))
    assertEquals("low", nativeEffortName(optionalModel, "S"))
    assertEquals("low", nativeEffortName(optionalModel, "medium"))

    val fixedModel = nativeModel.copy(id = "model-fixed", supportedEffortLevels = null, defaultEffortLevel = null)
    assertEquals(emptyList(), effortOptionsForModel(fixedModel))
    assertNull(defaultEffortForModel(fixedModel))
    assertNull(nativeEffortName(fixedModel, "high"))
  }

  @Test
  fun formatTokenCountAndBrandColorsAndPartitioningMatchContract() =
    runTest {
      assertEquals("0", formatTokenCount(Double.NaN))
      assertEquals("512", formatTokenCount(512))
      assertEquals("200K", formatTokenCount(200_000))
      assertEquals("1M", formatTokenCount(1_000_000))
      assertEquals("1.5M", formatTokenCount(1_500_000))
      assertEquals(AIProviderId.entries.size, PROVIDER_BRAND_COLORS.size)
      assertEquals("#3b82f6", PROVIDER_BRAND_COLORS[AIProviderId.Google])

      var requestedPath = ""
      val transport =
        Transport { method, path, _, _ ->
          assertEquals("GET", method)
          requestedPath = path
          val body =
            Json
              .parseToJsonElement(
                """
                {
                  "models": [
                    {
                      "id": "m-current-free",
                      "provider": "google",
                      "label": "Current Free",
                      "description": "Free tier",
                      "contextWindow": 1000000,
                      "maxOutputTokens": 64000,
                      "freeTier": true,
                      "knowledgeCutoff": "2026-01-01"
                    },
                    {
                      "id": "m-deprecated",
                      "provider": "openai",
                      "label": "Old",
                      "description": "Legacy",
                      "contextWindow": 128000,
                      "maxOutputTokens": 16000,
                      "deprecatedAt": "2025-12-01"
                    },
                    {
                      "id": "m-future-dep",
                      "provider": "deepseek",
                      "label": "Future Dep",
                      "description": "Still current",
                      "contextWindow": 128000,
                      "maxOutputTokens": 16000,
                      "deprecatedAt": "2027-01-01"
                    },
                    {
                      "id": "m-disabled",
                      "provider": "custom",
                      "label": "Disabled",
                      "description": "Off",
                      "contextWindow": 64000,
                      "maxOutputTokens": 8000,
                      "freeTier": true,
                      "disabled": true
                    },
                    {
                      "id": "m-superseded",
                      "provider": "alibaba",
                      "label": "Superseded",
                      "description": "Replaced",
                      "contextWindow": 64000,
                      "maxOutputTokens": 8000,
                      "freeTier": true,
                      "supersededBy": "m-current-free"
                    }
                  ],
                  "defaults": {
                    "plan": "m-current-free",
                    "execute": "m-future-dep",
                    "commit": "m-current-free",
                    "compact": "m-current-free"
                  }
                }
                """.trimIndent(),
              ).jsonObject
          Reply(body)
        }

      val catalog = loadAIModelCatalog(transport, "/ai/models", "proj 1/a")
      assertEquals("ai/models?projectId=proj%201%2Fa", requestedPath)
      assertEquals("m-current-free", catalog.defaults?.plan)
      assertEquals("m-current-free", pickFreeTierModel(catalog.models)?.id)
      val split = partitionByDeprecation(catalog.models, "2026-06-01")
      assertEquals(listOf("m-current-free", "m-future-dep"), split.current.map { it.id })
      assertEquals(listOf("m-deprecated"), split.deprecated.map { it.id })
      assertTrue(isDeprecatedModel(catalog.models[1], "2026-06-01"))
      assertFalse(isDeprecatedModel(catalog.models[2], "2026-06-01"))
    }
}
