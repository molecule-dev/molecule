@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.molecule
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FormControllerTest {
  @Test fun blurDependenciesFocusErrorsAndFailedSubmissionsStayObservable() =
    runTest {
      var focus = ""
      val form = NativeForms.create(this, FormOptions(mode = FormMode.Blur))
      form.register(FormField("email", rules = FieldRules(required = true, email = true), focus = { focus = "email" }))
      form.register(
        FormField(
          "confirm",
          rules =
            FieldRules(required = true, validate = { value, all ->
              if (value ==
                all["email"]
              ) {
                null
              } else {
                "Mismatch"
              }
            }),
          dependencies = setOf("email"),
        ),
      )
      form.change("email", JsonPrimitive("invalid"))
      assertNull(form.error("email"))
      form.blur("email")
      runCurrent()
      assertEquals("Invalid email address", form.error("email"))
      assertFalse(form.submit { error("invalid form submitted") })
      assertEquals("email", focus)
      form.change("confirm", JsonPrimitive("ok@example.test"))
      runCurrent()
      assertEquals("Mismatch", form.error("confirm"))
      form.change("email", JsonPrimitive("ok@example.test"))
      runCurrent()
      assertTrue(form.state.value.valid)
      assertFailsWith<IllegalStateException> { form.submit { error("offline") } }
      assertEquals(
        "offline",
        form.state.value.submitError
          ?.message,
      )
      assertFalse(form.state.value.submitting)
      assertTrue(form.submit { assertEquals(it["email"], it["confirm"]) })
      assertEquals(3, form.state.value.submitCount)
      form.destroy()
    }

  @Test fun olderAsyncResultsCannotOverwriteMoreRecentValidation() =
    runTest {
      val gate = CompletableDeferred<Unit>()
      val form = FormController(this)
      form.register(
        FormField(
          "name",
          rules =
            FieldRules(validate = { value, _ ->
              if (value == JsonPrimitive("old")) {
                gate.await()
                "Taken"
              } else {
                null
              }
            }),
        ),
      )
      form.setValue("name", JsonPrimitive("old"))
      val first = async { form.validateField("name") }
      runCurrent()
      assertEquals(setOf("name"), form.state.value.validating)
      form.setValue("name", JsonPrimitive("new"))
      assertTrue(form.validateField("name"))
      gate.complete(Unit)
      assertFalse(first.await())
      assertNull(form.error("name"))
    }

  @Test fun incomingChangesKeepDirtyAndOmittedFieldsAndDetachNestedSnapshots() =
    runTest {
      val mutable = mutableMapOf("role" to JsonPrimitive("reader"))
      val initial = JsonObject(mapOf("user" to JsonObject(mutable), "name" to JsonPrimitive("old")))
      val form = FormController(this, FormOptions(initial))
      mutable["role"] = JsonPrimitive("writer")
      assertEquals("reader", (form.value("user") as JsonObject)["role"]?.toString()?.trim('"'))
      form.change("name", JsonPrimitive("draft"))
      form.update(JsonObject(mapOf("name" to JsonPrimitive("server"))), keepDirty = true, keepOmitted = true)
      assertEquals(JsonPrimitive("draft"), form.value("name"))
      assertTrue("user" in form.values())
      assertEquals(setOf("name"), form.state.value.dirty)
      form.reset()
      assertEquals(JsonPrimitive("server"), form.value("name"))
      assertTrue(
        form.state.value.dirty
          .isEmpty(),
      )
    }

  @Test fun validationUsesInterpolatedBoundsAndVisibleFallbacks() =
    runTest {
      val strings = Strings(mapOf("forms.minLength" to "At least {{minLength}}", "forms.required" to " "))
      val fields = JsonObject(emptyMap())
      val rules = FieldRules(required = true, minLength = 3)
      assertEquals("This field is required", rules.error(null, fields, strings))
      assertEquals("At least 3", rules.error(JsonPrimitive("a"), fields, strings))
      assertNull(rules.error(JsonPrimitive("abc"), fields, strings))
    }
}
