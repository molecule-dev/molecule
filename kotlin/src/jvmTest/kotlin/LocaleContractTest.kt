package dev.molecule

import dev.molecule.resources.Res
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertTrue

@RunWith(Parameterized::class)
class LocaleContractTest(
  private val module: String,
) {
  companion object {
    private val source = File("src/commonMain/composeResources/files/locales")
    private val packs by lazy {
      source.listFiles()!!.associate { file ->
        val expected = Json.parseToJsonElement(file.readText()).jsonObject
        val packaged = runBlocking { Res.readBytes("files/locales/" + file.name) }
        assertEquals(file.readText(), packaged.decodeToString(), file.name)
        file.nameWithoutExtension to expected
      }
    }

    @JvmStatic
    @Parameterized.Parameters(name = "{0}")
    fun modules() = packs.getValue("en").keys.toList()
  }

  @Test
  fun rendersPackagedTranslations() {
    val supported = packs.filterValues { it.containsKey(module) }
    assertEquals(if (module == "@molecule/app-locales-legal-default") 74 else 79, supported.size)
    for ((language, pack) in supported) {
      val entries = pack.getValue(module).jsonObject
      assertTrue(entries.isNotEmpty())
      val translations = Strings(entries.mapValues { it.value.jsonPrimitive.content })
      entries.forEach { (key, value) ->
        val original = value.jsonPrimitive.content
        assertEquals(original, translations.t(key), "$language $key")
        Regex("\\{\\{(.*?)}}").find(original)?.let { match ->
          val rendered = translations.t(key, values = mapOf(match.groupValues[1] to "sample"))
          assertEquals(original.replace(match.value, "sample"), rendered)
        }
      }
      assertEquals("fallback", translations.t("__absent__", "fallback"))
    }
  }
}
