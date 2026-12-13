package dev.molecule
import io.ktor.http.Url
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull

private fun snapshot(value: JsonObject) = Json.parseToJsonElement(value.toString()) as JsonObject

enum class FormMode { Submit, Change, Blur, All }

data class FieldRules(
  val required: Boolean = false,
  val min: Double? = null,
  val max: Double? = null,
  val minLength: Int? = null,
  val maxLength: Int? = null,
  val pattern: Regex? = null,
  val email: Boolean = false,
  val url: Boolean = false,
  val messages: Map<String, String> = emptyMap(),
  val validate: suspend (JsonElement?, JsonObject) -> String? = { _, _ -> null },
) {
  suspend fun error(
    value: JsonElement?,
    values: JsonObject,
    strings: Strings,
  ): String? {
    fun message(
      key: String,
      fallback: String,
    ) = messages[key]?.takeIf { it.isNotBlank() } ?: strings
      .t(
        "forms.$key",
        fallback,
        mapOf(
          "min" to min.toString().removeSuffix(".0"),
          "max" to max.toString().removeSuffix(".0"),
          "minLength" to minLength.toString(),
          "maxLength" to maxLength.toString(),
        ),
      ).ifBlank { fallback }
    val text = (value as? JsonPrimitive)?.content
    val empty = value == null || value === JsonNull || text == ""
    if (required && (empty || value is JsonArray && value.isEmpty())) return message("required", "This field is required")
    if (empty) return null
    val numeric = (value as? JsonPrimitive)?.doubleOrNull
    if (numeric != null && min != null && numeric < min) return message("min", "Minimum value is $min")
    if (numeric != null && max != null && numeric > max) return message("max", "Maximum value is $max")
    val length = if (value is JsonArray) value.size else text?.length
    if (length != null && minLength != null && length < minLength) return message("minLength", "Minimum length is $minLength")
    if (length != null && maxLength != null && length > maxLength) return message("maxLength", "Maximum length is $maxLength")
    if (text != null) {
      if (pattern != null && !pattern.containsMatchIn(text)) return message("invalidFormat", "Invalid format")
      if (email && !Regex("""^[^\s@]+@[^\s@]+\.[^\s@]+$""").matches(text))return message("invalidEmail", "Invalid email address")
      if (url &&
        !runCatching { text.contains("://") && Url(text).host.isNotEmpty() && text.none { it.isWhitespace() } }.getOrDefault(false)
      ) {
        return message("invalidUrl", "Invalid URL")
      }
    }
    return validate(value, values)?.ifBlank { message("invalidValue", "Invalid value") }
  }
}

data class FormField(
  val name: String,
  val default: JsonElement? = null,
  val rules: FieldRules = FieldRules(),
  val transform: (JsonElement) -> JsonElement = { it },
  val dependencies: Set<String> = emptySet(),
  val focus: () -> Unit = {},
)

data class FormSnapshot(
  val values: JsonObject,
  val errors: Map<String, String> = emptyMap(),
  val dirty: Set<String> = emptySet(),
  val touched: Set<String> = emptySet(),
  val validating: Set<String> = emptySet(),
  val submitting: Boolean = false,
  val submitError: Throwable? = null,
  val submitCount: Int = 0,
) {
  val valid get() = errors.isEmpty() && validating.isEmpty()
}

data class FormOptions(
  val defaults: JsonObject = JsonObject(emptyMap()),
  val mode: FormMode = FormMode.Submit,
  val revalidate: FormMode = FormMode.Change,
  val focusError: Boolean = true,
  val strings: Strings = Strings(emptyMap()),
  val validate: suspend (JsonObject) -> Map<String, String> = { emptyMap() },
)

fun interface FormProvider {
  fun create(
    scope: CoroutineScope,
    options: FormOptions,
  ): FormController
}

object NativeForms : FormProvider {
  override fun create(
    scope: CoroutineScope,
    options: FormOptions,
  ) = FormController(scope, options)
}

val formKey = Key<FormProvider>("forms")

/** Registered fields and validation jobs share the caller's UI dispatcher. */
class FormController(
  private val scope: CoroutineScope,
  private val options: FormOptions = FormOptions(),
) {
  private var baseline = snapshot(options.defaults)
  private val current = MutableStateFlow(FormSnapshot(snapshot(baseline)))
  val state: StateFlow<FormSnapshot> = current.asStateFlow()
  private val fields = linkedMapOf<String, FormField>()
  private val jobs = mutableMapOf<String, Job>()
  private val listeners = mutableSetOf<(FormSnapshot) -> Unit>()
  private val tickets = mutableMapOf<String, Long>()
  private var revision = 0L
  private var disposed = false
  private val form get() = current.value

  fun values() = snapshot(form.values)

  fun value(name: String) = values()[name]

  fun error(name: String) = form.errors[name]

  fun focus(name: String) {
    fields[name]?.focus?.invoke()
  }

  private fun publish(next: FormSnapshot) {
    if (disposed) return
    current.value = next
    for (listener in listeners.toList())listener(next.copy(values = snapshot(next.values)))
  }

  fun subscribe(listener: (FormSnapshot) -> Unit): () -> Unit {
    check(!disposed)
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  fun register(field: FormField) {
    check(!disposed)
    fields[field.name] = field
    if (field.default != null && field.name !in form.values) {
      baseline = snapshot(JsonObject(baseline + (field.name to field.default)))
      setValue(field.name, field.default, false)
    }
  }

  fun unregister(name: String) {
    fields.remove(name)
    jobs.remove(name)?.cancel()
    revision++
    publish(form.copy(errors = form.errors - name, touched = form.touched - name, validating = form.validating - name))
  }

  private fun due(event: FormMode): Boolean {
    val mode = if (form.submitCount > 0) options.revalidate else options.mode
    return mode == event || mode == FormMode.All
  }

  fun change(
    name: String,
    value: JsonElement,
  ) = setValue(name, fields[name]?.transform?.invoke(value) ?: value, due(FormMode.Change))

  fun blur(name: String) {
    publish(form.copy(touched = form.touched + name))
    if (due(FormMode.Blur)) schedule(name)
  }

  fun setValue(
    name: String,
    value: JsonElement,
    validate: Boolean = false,
    shouldDirty: Boolean = true,
    shouldTouch: Boolean = false,
  ) {
    setValues(mapOf(name to value), validate, shouldDirty = shouldDirty, shouldTouch = shouldTouch)
  }

  fun setValues(
    values: Map<String, JsonElement>,
    validate: Boolean = false,
    shouldDirty: Boolean = true,
    shouldTouch: Boolean = false,
  ) {
    check(!disposed)
    revision++
    val next = snapshot(JsonObject(form.values + values))
    val dirty =
      if (shouldDirty) {
        (next.keys + baseline.keys).filterTo(mutableSetOf()) { next[it] != baseline[it] }
      } else {
        form.dirty
      }
    val nextTouched = if (shouldTouch) form.touched + values.keys else form.touched
    val pending = form.validating
    jobs.values.toList().forEach { it.cancel() }
    jobs.clear()
    publish(form.copy(values = next, dirty = dirty, touched = nextTouched, validating = emptySet()))
    if (validate) {
      val related = fields.values.filter { f -> f.name in values || f.dependencies.any { it in values } }.map { it.name }
      (pending + related).forEach { schedule(it) }
    }
  }

  private fun schedule(name: String) {
    jobs.remove(name)?.cancel()
    jobs[name] = scope.launch { validateField(name) }
  }

  fun setError(
    name: String,
    error: String?,
  ) {
    val errors = if (error == null) form.errors - name else form.errors + (name to error)
    publish(form.copy(errors = errors))
  }

  fun clearError(name: String) = setError(name, null)

  fun clearErrors() {
    publish(form.copy(errors = emptyMap(), submitError = null))
  }

  fun getFieldState(name: String): FieldState =
    FieldState(
      value = form.values[name],
      error = form.errors[name],
      touched = name in form.touched,
      dirty = name in form.dirty,
      validating = name in form.validating,
    )

  suspend fun validateField(name: String): Boolean {
    val field = fields[name] ?: return true
    val ticket = (tickets[name] ?: 0L) + 1
    tickets[name] = ticket
    val generation = revision
    val data = values()
    publish(form.copy(validating = form.validating + name))
    try {
      val message = field.rules.error(data[name], data, options.strings)
      if (disposed || generation != revision || tickets[name] != ticket || fields[name] !== field) return false
      setError(name, message)
      return message == null
    } finally {
      if (generation == revision && tickets[name] == ticket) publish(form.copy(validating = form.validating - name))
    }
  }

  suspend fun validate(): Boolean {
    val generation = revision
    val data = values()
    val fieldList = fields.values.toList()
    val names = fieldList.map { it.name }.toSet()
    if (names.isNotEmpty()) {
      publish(form.copy(validating = form.validating + names))
    }
    val errors = mutableMapOf<String, String>()
    try {
      for (field in fieldList) {
        field.rules.error(data[field.name], data, options.strings)?.let { errors[field.name] = it }
      }
      errors.putAll(options.validate(data))
      if (generation != revision || disposed) return false
      publish(form.copy(errors = errors, validating = form.validating - names))
      return errors.isEmpty()
    } finally {
      if (generation == revision && !disposed && names.any { it in form.validating }) {
        publish(form.copy(validating = form.validating - names))
      }
    }
  }

  fun reset(values: JsonObject = baseline) {
    check(!disposed)
    revision++
    jobs.values.toList().forEach { it.cancel() }
    jobs.clear()
    val merged = if (values === baseline) baseline else snapshot(JsonObject(baseline + values))
    baseline = merged
    publish(FormSnapshot(merged, dirty = emptySet()))
  }

  fun update(
    values: JsonObject,
    keepDirty: Boolean = false,
    keepOmitted: Boolean = false,
  ) {
    check(!disposed)
    val prevId = baseline["id"]
    val nextId = values["id"]
    val recordChanged = prevId != null && nextId != null && prevId != nextId
    val effectiveKeepDirty = if (recordChanged) false else keepDirty
    val effectiveKeepOmitted = if (recordChanged) false else keepOmitted
    val incoming = snapshot(JsonObject(if (effectiveKeepOmitted) baseline + values else values))
    if (!recordChanged && incoming == baseline && form.values == baseline) return
    revision++
    jobs.values.toList().forEach { it.cancel() }
    jobs.clear()
    baseline = incoming
    val keep = form.values.filterKeys { effectiveKeepDirty && it in form.dirty || effectiveKeepOmitted && it !in values }
    val data = snapshot(JsonObject(baseline + keep))
    val dirty = (data.keys + baseline.keys).filterTo(mutableSetOf()) { data[it] != baseline[it] }
    if (recordChanged) {
      publish(FormSnapshot(data, dirty = dirty))
    } else {
      publish(form.copy(values = data, dirty = dirty, validating = emptySet()))
    }
  }

  suspend fun submit(action: suspend (JsonObject) -> Unit): Boolean = submit(action = action, onError = null)

  suspend fun submit(
    action: suspend (JsonObject) -> Unit,
    onError: ((Map<String, String>) -> Unit)?,
  ): Boolean {
    if (disposed || form.submitting) return false
    publish(form.copy(submitting = true, submitCount = form.submitCount + 1, submitError = null, touched = fields.keys.toSet()))
    try {
      if (!validate()) {
        onError?.invoke(form.errors)
        if (options.focusError) fields.keys.firstOrNull { it in form.errors }?.let { focus(it) }
        return false
      }
      action(values())
      return true
    } catch (
      e: CancellationException,
    ) {
      throw e
    } catch (e: Exception) {
      publish(form.copy(submitError = e))
      throw e
    } finally {
      publish(form.copy(submitting = false))
    }
  }

  fun destroy() {
    revision++
    disposed = true
    jobs.values.toList().forEach { it.cancel() }
    jobs.clear()
    listeners.clear()
    fields.clear()
  }
}

data class FieldState(
  val value: JsonElement?,
  val error: String?,
  val touched: Boolean,
  val dirty: Boolean,
  val validating: Boolean,
)

fun Registry.setFormProvider(provider: FormProvider) = bond(formKey, provider)

fun Registry.hasFormProvider(): Boolean = isBonded(formKey)

fun Registry.getFormProvider(): FormProvider = get(formKey) ?: NativeForms.also { bond(formKey, it) }

fun Registry.createForm(
  scope: CoroutineScope,
  options: FormOptions = FormOptions(),
): FormController = getFormProvider().create(scope, options)
