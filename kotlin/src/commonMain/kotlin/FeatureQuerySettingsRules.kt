package dev.molecule

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

// ---------------------------------------------------------------------------
// 13. Query Feature (query-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

data class MoleculeQueryBinding<T>(
  val state: QueryState<T>,
  val isPreviousData: Boolean,
  val isStale: Boolean,
  val setData: (T) -> Unit,
  val refetch: () -> Unit,
)

private data class RetainedQueryDocument<T>(
  val keyHash: String,
  val principal: String,
  val data: T,
  val updatedAt: Long?,
)

@Composable
fun <T> rememberMoleculeQuery(
  client: QueryClient,
  options: QueryOptions<T>?,
  scope: CoroutineScope = rememberCoroutineScope(),
): MoleculeQueryBinding<T> {
  if (options != null && options.keepPreviousData) {
    require(options.principal != null) {
      "rememberMoleculeQuery: keepPreviousData requires a non-null principal"
    }
  }
  val activeOptions = options?.takeIf { it.enabled }
  val keyHash = activeOptions?.key?.hash.orEmpty()
  val principal = activeOptions?.principal

  var observedHash by remember { mutableStateOf(keyHash) }
  var rawState by remember(client, keyHash) {
    mutableStateOf(activeOptions?.let { client.state(it.key) } ?: QueryState())
  }
  var retained by remember { mutableStateOf<RetainedQueryDocument<T>?>(null) }
  var markedStale by remember(client, keyHash) { mutableStateOf(false) }

  if (observedHash != keyHash) {
    observedHash = keyHash
    rawState = activeOptions?.let { client.state(it.key) } ?: QueryState()
    if (retained != null && retained?.principal != principal) {
      retained = null
    }
  }

  DisposableEffect(client, keyHash, activeOptions?.enabled) {
    if (activeOptions == null) {
      onDispose {}
    } else {
      val unsubscribe =
        client.subscribe(activeOptions) { next ->
          rawState = next
          if (next.status == QueryStatus.Success) {
            markedStale = false
            val currentData = next.data
            if (currentData != null && activeOptions.principal != null) {
              retained = RetainedQueryDocument(keyHash, activeOptions.principal, currentData, next.updatedAt)
            }
          } else if (next.status == QueryStatus.Error) {
            retained = null
          }
        }
      onDispose { unsubscribe() }
    }
  }

  val canKeepPrevious =
    activeOptions != null &&
      activeOptions.keepPreviousData &&
      rawState.data == null &&
      rawState.status != QueryStatus.Error &&
      retained != null &&
      retained?.principal == principal &&
      retained?.keyHash != keyHash

  val effectiveState =
    if (canKeepPrevious) {
      val prev = retained
      if (prev != null) {
        rawState.copy(data = prev.data, updatedAt = prev.updatedAt)
      } else {
        rawState
      }
    } else {
      rawState
    }

  val setData: (T) -> Unit = { value ->
    if (activeOptions != null) {
      client.set(activeOptions.key, value)
    }
  }

  val refetch: () -> Unit = {
    if (activeOptions != null) {
      markedStale = true
      client.invalidate(activeOptions.key)
      scope.launch {
        try {
          client.fetch(activeOptions)
        } catch (e: CancellationException) {
          throw e
        } catch (_: Exception) {
          // Cache broadcasts errors to active subscribers.
        }
      }
    }
  }

  val stale = markedStale || effectiveState.status == QueryStatus.Idle || effectiveState.updatedAt == null
  return MoleculeQueryBinding(
    state = effectiveState,
    isPreviousData = canKeepPrevious,
    isStale = stale,
    setData = setData,
    refetch = refetch,
  )
}

@Composable
fun <T> MoleculeQueryBoundary(
  binding: MoleculeQueryBinding<T>,
  recordKey: Any? = null,
  getRecordId: ((T) -> String?)? = null,
  isEmpty: ((T) -> Boolean)? = null,
  loading: ContentSlot = { CircularProgressIndicator() },
  missing: ContentSlot? = null,
  error: (@Composable (Throwable, () -> Unit) -> Unit)? = null,
  empty: (@Composable (T) -> Unit)? = null,
  content: @Composable (T) -> Unit,
) {
  val data = binding.state.data
  val previousBlocked =
    binding.isPreviousData &&
      (getRecordId != null || recordKey != null || data == null || (isEmpty != null && isEmpty(data)))

  if (data == null || previousBlocked) {
    if (binding.state.status == QueryStatus.Error) {
      val failure = binding.state.error ?: IllegalStateException("Query failed")
      if (missing != null && failure is RequestFailure && failure.status == 404) {
        missing()
        return
      }
      if (error != null) {
        error(failure, binding.refetch)
      } else {
        MoleculeCard {
          Text(
            failure.message ?: t("query.error", "Failed to load data."),
            color = MaterialTheme.colorScheme.error,
          )
          Button(onClick = binding.refetch) {
            Text(t("query.retry", "Retry"))
          }
        }
      }
      return
    }
    if (binding.state.status == QueryStatus.Success && data == null && missing != null) {
      missing()
      return
    }
    loading()
    return
  }

  if (getRecordId != null) {
    val recordId = getRecordId(data)
    if (recordId.isNullOrEmpty()) {
      loading()
      return
    }
    val renderBody: ContentSlot = {
      key(recordId) {
        if (isEmpty != null && isEmpty(data) && empty != null) {
          empty(data)
        } else {
          content(data)
        }
      }
    }
    if (recordKey != null) {
      key(recordKey) { renderBody() }
    } else {
      renderBody()
    }
  } else {
    val renderBody: ContentSlot = {
      if (isEmpty != null && isEmpty(data) && empty != null) {
        empty(data)
      } else {
        content(data)
      }
    }
    if (recordKey != null) {
      key(recordKey) { renderBody() }
    } else {
      renderBody()
    }
  }
}

// ---------------------------------------------------------------------------
// 14. Root Error Boundary Feature (root-error-boundary-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

data class RootErrorReport(
  val error: Throwable,
  val message: String,
  val stackTrace: String,
  val componentStack: String? = null,
)

class RootErrorBoundaryState(
  initialError: Throwable? = null,
) {
  var error by mutableStateOf(initialError?.let { buildReport(it, null) })
    private set

  private fun buildReport(
    throwable: Throwable,
    componentStack: String?,
  ): RootErrorReport =
    RootErrorReport(
      error = throwable,
      message = throwable.message?.takeIf { it.isNotBlank() } ?: (throwable::class.simpleName ?: "Error"),
      stackTrace = throwable.stackTraceToString(),
      componentStack = componentStack,
    )

  fun capture(
    throwable: Throwable,
    componentStack: String? = null,
  ): RootErrorReport {
    val report = buildReport(throwable, componentStack)
    error = report
    return report
  }

  fun reset() {
    error = null
  }

  inline fun <T> guard(
    componentStack: String? = null,
    block: () -> T,
  ): T? =
    try {
      block()
    } catch (e: CancellationException) {
      throw e
    } catch (e: Throwable) {
      capture(e, componentStack)
      null
    }
}

@Composable
fun rememberRootErrorBoundaryState(initialError: Throwable? = null): RootErrorBoundaryState =
  remember(initialError) { RootErrorBoundaryState(initialError) }

@Composable
fun MoleculeRootErrorBoundary(
  state: RootErrorBoundaryState = rememberRootErrorBoundaryState(),
  onError: ((RootErrorReport) -> Unit)? = null,
  onRetry: (() -> Unit)? = null,
  onReload: (() -> Unit)? = null,
  onReport: ((RootErrorReport) -> Unit)? = null,
  title: String? = null,
  modifier: Modifier = Modifier,
  content: @Composable (capture: (Throwable) -> Unit) -> Unit,
) {
  val gap = LocalTokens.current.gap
  val activeReport = state.error

  if (activeReport == null) {
    content { err ->
      val report = state.capture(err)
      onError?.invoke(report)
    }
    return
  }

  var showDetails by remember(activeReport) { mutableStateOf(false) }

  Surface(
    modifier = modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Assertive },
    color = MaterialTheme.colorScheme.errorContainer,
    shape = RoundedCornerShape(12.dp),
  ) {
    Column(Modifier.padding(gap), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
      Text(
        title ?: t("error.unknown", "An unexpected error occurred."),
        Modifier.semantics { heading() },
        style = MaterialTheme.typography.headlineSmall,
        color = MaterialTheme.colorScheme.onErrorContainer,
      )
      Text(
        activeReport.message,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onErrorContainer,
      )

      Row(horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
        Button(onClick = {
          state.reset()
          onRetry?.invoke()
        }) {
          Text(t("errorBoundary.retry", "Retry"))
        }
        if (onReload != null) {
          OutlinedButton(onClick = onReload) {
            Text(t("errorBoundary.reload", "Reload"))
          }
        }
        if (onReport != null) {
          TextButton(onClick = { onReport(activeReport) }) {
            Text(t("errorBoundary.report", "Report issue"))
          }
        }
        TextButton(onClick = { showDetails = !showDetails }) {
          Text(
            if (showDetails) {
              t("errorBoundary.hideDetails", "Hide details")
            } else {
              t("errorBoundary.showDetails", "Show details")
            },
          )
        }
      }

      if (showDetails) {
        Surface(
          Modifier.fillMaxWidth(),
          color = MaterialTheme.colorScheme.surface,
          shape = RoundedCornerShape(8.dp),
        ) {
          Column(Modifier.padding(gap / 2), verticalArrangement = Arrangement.spacedBy(gap / 4)) {
            activeReport.componentStack?.let { stack ->
              Text(stack, style = MaterialTheme.typography.labelSmall)
            }
            Text(activeReport.stackTrace, style = MaterialTheme.typography.bodySmall)
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 15. Rule Builder Feature (rule-builder-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

enum class RuleGroupOp {
  AND,
  OR,
}

enum class RuleFieldType {
  Text,
  Number,
  Date,
  Select,
  Boolean,
}

enum class RuleOperatorArity {
  Unary,
  Binary,
  Between,
}

data class RuleOperatorSpec(
  val id: String,
  val label: String,
  val arity: RuleOperatorArity = RuleOperatorArity.Binary,
)

object RuleOp {
  const val EQUALS = "eq"
  const val NOT_EQUALS = "neq"
  const val CONTAINS = "contains"
  const val NOT_CONTAINS = "notContains"
  const val STARTS_WITH = "startsWith"
  const val ENDS_WITH = "endsWith"
  const val GREATER_THAN = "gt"
  const val GREATER_THAN_OR_EQUAL = "gte"
  const val LESS_THAN = "lt"
  const val LESS_THAN_OR_EQUAL = "lte"
  const val BETWEEN = "between"
  const val BEFORE = "before"
  const val AFTER = "after"
  const val IS_TRUE = "isTrue"
  const val IS_FALSE = "isFalse"
  const val IS_EMPTY = "isEmpty"
  const val IS_NOT_EMPTY = "isNotEmpty"
  const val IN = "in"
  const val NOT_IN = "notIn"
}

data class RuleFieldSpec(
  val name: String,
  val label: String,
  val type: RuleFieldType,
  val operators: List<RuleOperatorSpec>? = null,
  val options: List<String> = emptyList(),
  val placeholder: String? = null,
)

data class RuleSchemaSpec(
  val fields: List<RuleFieldSpec>,
)

fun defaultRuleOperators(type: RuleFieldType): List<RuleOperatorSpec> =
  when (type) {
    RuleFieldType.Text ->
      listOf(
        RuleOperatorSpec(RuleOp.EQUALS, "equals"),
        RuleOperatorSpec(RuleOp.NOT_EQUALS, "does not equal"),
        RuleOperatorSpec(RuleOp.CONTAINS, "contains"),
        RuleOperatorSpec(RuleOp.NOT_CONTAINS, "does not contain"),
        RuleOperatorSpec(RuleOp.STARTS_WITH, "starts with"),
        RuleOperatorSpec(RuleOp.ENDS_WITH, "ends with"),
        RuleOperatorSpec(RuleOp.IS_EMPTY, "is empty", RuleOperatorArity.Unary),
        RuleOperatorSpec(RuleOp.IS_NOT_EMPTY, "is not empty", RuleOperatorArity.Unary),
      )
    RuleFieldType.Number ->
      listOf(
        RuleOperatorSpec(RuleOp.EQUALS, "="),
        RuleOperatorSpec(RuleOp.NOT_EQUALS, "≠"),
        RuleOperatorSpec(RuleOp.GREATER_THAN, ">"),
        RuleOperatorSpec(RuleOp.GREATER_THAN_OR_EQUAL, "≥"),
        RuleOperatorSpec(RuleOp.LESS_THAN, "<"),
        RuleOperatorSpec(RuleOp.LESS_THAN_OR_EQUAL, "≤"),
        RuleOperatorSpec(RuleOp.BETWEEN, "between", RuleOperatorArity.Between),
      )
    RuleFieldType.Date ->
      listOf(
        RuleOperatorSpec(RuleOp.EQUALS, "on"),
        RuleOperatorSpec(RuleOp.BEFORE, "before"),
        RuleOperatorSpec(RuleOp.AFTER, "after"),
        RuleOperatorSpec(RuleOp.BETWEEN, "between", RuleOperatorArity.Between),
      )
    RuleFieldType.Select ->
      listOf(
        RuleOperatorSpec(RuleOp.EQUALS, "is"),
        RuleOperatorSpec(RuleOp.NOT_EQUALS, "is not"),
        RuleOperatorSpec(RuleOp.IN, "in"),
        RuleOperatorSpec(RuleOp.NOT_IN, "not in"),
      )
    RuleFieldType.Boolean ->
      listOf(
        RuleOperatorSpec(RuleOp.IS_TRUE, "is true", RuleOperatorArity.Unary),
        RuleOperatorSpec(RuleOp.IS_FALSE, "is false", RuleOperatorArity.Unary),
      )
  }

fun operatorsForRuleField(field: RuleFieldSpec): List<RuleOperatorSpec> = field.operators ?: defaultRuleOperators(field.type)

sealed interface RuleNode {
  val id: String
}

data class RuleCondition(
  override val id: String,
  val field: String = "",
  val op: String = "",
  val value: String = "",
  val secondValue: String = "",
) : RuleNode

data class RuleGroupNode(
  override val id: String,
  val op: RuleGroupOp = RuleGroupOp.AND,
  val children: List<RuleNode> = emptyList(),
) : RuleNode

fun emptyRuleCondition(id: String): RuleCondition = RuleCondition(id = id)

fun emptyRuleGroup(
  id: String,
  op: RuleGroupOp = RuleGroupOp.AND,
  initialChildId: String = "$id-c1",
): RuleGroupNode = RuleGroupNode(id = id, op = op, children = listOf(emptyRuleCondition(initialChildId)))

fun replaceRuleNode(
  tree: RuleNode,
  targetId: String,
  replacement: RuleNode,
): RuleNode {
  if (tree.id == targetId) return replacement
  if (tree is RuleGroupNode) {
    return tree.copy(children = tree.children.map { replaceRuleNode(it, targetId, replacement) })
  }
  return tree
}

fun removeRuleNode(
  tree: RuleNode,
  targetId: String,
): RuleNode {
  if (tree !is RuleGroupNode) return tree
  return tree.copy(
    children =
      tree.children
        .filter { it.id != targetId }
        .map { removeRuleNode(it, targetId) },
  )
}

fun appendRuleChild(
  tree: RuleNode,
  groupId: String,
  child: RuleNode,
): RuleNode {
  if (tree !is RuleGroupNode) return tree
  if (tree.id == groupId) return tree.copy(children = tree.children + child)
  return tree.copy(children = tree.children.map { appendRuleChild(it, groupId, child) })
}

fun toggleRuleGroupOp(
  tree: RuleNode,
  groupId: String,
): RuleNode {
  if (tree !is RuleGroupNode) return tree
  if (tree.id == groupId) {
    return tree.copy(op = if (tree.op == RuleGroupOp.AND) RuleGroupOp.OR else RuleGroupOp.AND)
  }
  return tree.copy(children = tree.children.map { toggleRuleGroupOp(it, groupId) })
}

private fun toDoubleValue(raw: Any?): Double? =
  when (raw) {
    is Number -> raw.toDouble()
    is String -> raw.trim().toDoubleOrNull()
    else -> null
  }

private fun compareRuleValues(
  left: Any?,
  right: String,
): Int? {
  val lNum = toDoubleValue(left)
  val rNum = right.trim().toDoubleOrNull()
  if (lNum != null && rNum != null) return lNum.compareTo(rNum)
  val lStr = left?.toString() ?: return null
  return lStr.compareTo(right)
}

fun evaluateRuleGroup(
  node: RuleNode,
  record: Map<String, Any?>,
): Boolean =
  when (node) {
    is RuleGroupNode -> {
      when (node.op) {
        RuleGroupOp.AND -> node.children.all { evaluateRuleGroup(it, record) }
        RuleGroupOp.OR -> node.children.any { evaluateRuleGroup(it, record) }
      }
    }
    is RuleCondition -> {
      val actual = record[node.field]
      val actualStr = actual?.toString().orEmpty()
      when (node.op) {
        RuleOp.EQUALS -> {
          val lNum = toDoubleValue(actual)
          val rNum = node.value.trim().toDoubleOrNull()
          if (lNum != null && rNum != null) lNum == rNum else actualStr.equals(node.value, ignoreCase = true)
        }
        RuleOp.NOT_EQUALS -> {
          val lNum = toDoubleValue(actual)
          val rNum = node.value.trim().toDoubleOrNull()
          if (lNum != null && rNum != null) lNum != rNum else !actualStr.equals(node.value, ignoreCase = true)
        }
        RuleOp.CONTAINS -> actualStr.contains(node.value, ignoreCase = true)
        RuleOp.NOT_CONTAINS -> !actualStr.contains(node.value, ignoreCase = true)
        RuleOp.STARTS_WITH -> actualStr.startsWith(node.value, ignoreCase = true)
        RuleOp.ENDS_WITH -> actualStr.endsWith(node.value, ignoreCase = true)
        RuleOp.GREATER_THAN -> (compareRuleValues(actual, node.value) ?: -1) > 0
        RuleOp.GREATER_THAN_OR_EQUAL -> (compareRuleValues(actual, node.value) ?: -1) >= 0
        RuleOp.LESS_THAN -> (compareRuleValues(actual, node.value) ?: 1) < 0
        RuleOp.LESS_THAN_OR_EQUAL -> (compareRuleValues(actual, node.value) ?: 1) <= 0
        RuleOp.BEFORE -> (compareRuleValues(actual, node.value) ?: 1) < 0
        RuleOp.AFTER -> (compareRuleValues(actual, node.value) ?: -1) > 0
        RuleOp.BETWEEN -> {
          val cmpLow = compareRuleValues(actual, node.value)
          val cmpHigh = compareRuleValues(actual, node.secondValue)
          cmpLow != null && cmpHigh != null && cmpLow >= 0 && cmpHigh <= 0
        }
        RuleOp.IS_TRUE -> actual == true || actualStr.equals("true", ignoreCase = true)
        RuleOp.IS_FALSE -> actual == false || actualStr.equals("false", ignoreCase = true)
        RuleOp.IS_EMPTY -> actual == null || actualStr.isBlank()
        RuleOp.IS_NOT_EMPTY -> actual != null && actualStr.isNotBlank()
        RuleOp.IN -> {
          val set =
            node.value
              .split(',')
              .map { it.trim().lowercase() }
              .filter { it.isNotEmpty() }
          actualStr.trim().lowercase() in set
        }
        RuleOp.NOT_IN -> {
          val set =
            node.value
              .split(',')
              .map { it.trim().lowercase() }
              .filter { it.isNotEmpty() }
          actualStr.trim().lowercase() !in set
        }
        else -> false
      }
    }
  }

fun ruleNodeToJson(node: RuleNode): JsonObject =
  when (node) {
    is RuleCondition ->
      buildJsonObject {
        put("kind", "leaf")
        put("id", node.id)
        put("field", node.field)
        put("op", node.op)
        put("value", node.value)
        if (node.secondValue.isNotEmpty()) put("secondValue", node.secondValue)
      }
    is RuleGroupNode ->
      buildJsonObject {
        put("kind", "group")
        put("id", node.id)
        put("op", node.op.name)
        put(
          "children",
          buildJsonArray {
            for (child in node.children) add(ruleNodeToJson(child))
          },
        )
      }
  }

fun ruleNodeFromJson(json: JsonObject): RuleNode {
  val kind = json["kind"]?.jsonPrimitive?.contentOrNull ?: "leaf"
  val id = json["id"]?.jsonPrimitive?.contentOrNull ?: "node"
  return if (kind == "group") {
    val op = if (json["op"]?.jsonPrimitive?.contentOrNull == "OR") RuleGroupOp.OR else RuleGroupOp.AND
    val children =
      json["children"]?.jsonArray?.map { element ->
        ruleNodeFromJson(element.jsonObject)
      } ?: emptyList()
    RuleGroupNode(id = id, op = op, children = children)
  } else {
    RuleCondition(
      id = id,
      field = json["field"]?.jsonPrimitive?.contentOrNull.orEmpty(),
      op = json["op"]?.jsonPrimitive?.contentOrNull.orEmpty(),
      value = json["value"]?.jsonPrimitive?.contentOrNull.orEmpty(),
      secondValue = json["secondValue"]?.jsonPrimitive?.contentOrNull.orEmpty(),
    )
  }
}

fun exportRuleGroupJson(group: RuleGroupNode): String = ruleNodeToJson(group).toString()

fun importRuleGroupJson(raw: String): RuleGroupNode {
  val parsed = ruleNodeFromJson(Json.parseToJsonElement(raw).jsonObject)
  return parsed as? RuleGroupNode ?: RuleGroupNode(id = "root", op = RuleGroupOp.AND, children = listOf(parsed))
}

@Composable
fun MoleculeRuleBuilder(
  schema: RuleSchemaSpec,
  root: RuleGroupNode,
  onChange: (RuleGroupNode) -> Unit,
  onExportJson: ((String) -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  var nextId by remember { mutableIntStateOf(1) }

  fun allocateId(prefix: String): String {
    val id = "$prefix-$nextId"
    nextId += 1
    return id
  }

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
    RuleGroupEditor(
      schema = schema,
      group = root,
      isRoot = true,
      onUpdateRoot = { transform ->
        val updated = transform(root)
        if (updated is RuleGroupNode) onChange(updated)
      },
      allocateId = { prefix -> allocateId(prefix) },
    )
    if (onExportJson != null) {
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
        OutlinedButton(onClick = { onExportJson(exportRuleGroupJson(root)) }) {
          Text(t("ruleBuilder.exportJson", "Export JSON"))
        }
      }
    }
  }
}

@Composable
private fun RuleGroupEditor(
  schema: RuleSchemaSpec,
  group: RuleGroupNode,
  isRoot: Boolean,
  onUpdateRoot: ((RuleNode) -> RuleNode) -> Unit,
  allocateId: (String) -> String,
) {
  val gap = LocalTokens.current.gap
  Card(
    Modifier.fillMaxWidth(),
    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
  ) {
    Column(Modifier.padding(gap / 2), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
      Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Row(horizontalArrangement = Arrangement.spacedBy(gap / 2), verticalAlignment = Alignment.CenterVertically) {
          FilterChip(
            selected = true,
            onClick = { onUpdateRoot { toggleRuleGroupOp(it, group.id) } },
            label = { Text(group.op.name) },
          )
          Text(
            if (group.op == RuleGroupOp.AND) {
              t("ruleBuilder.matchAll", "Match all conditions")
            } else {
              t("ruleBuilder.matchAny", "Match any condition")
            },
            style = MaterialTheme.typography.bodySmall,
          )
        }
        if (!isRoot) {
          TextButton(onClick = { onUpdateRoot { removeRuleNode(it, group.id) } }) {
            Text(t("ruleBuilder.removeGroup", "Remove group"))
          }
        }
      }

      for (child in group.children) {
        when (child) {
          is RuleGroupNode -> {
            RuleGroupEditor(
              schema = schema,
              group = child,
              isRoot = false,
              onUpdateRoot = onUpdateRoot,
              allocateId = allocateId,
            )
          }
          is RuleCondition -> {
            RuleConditionEditor(
              schema = schema,
              condition = child,
              onReplace = { next -> onUpdateRoot { replaceRuleNode(it, child.id, next) } },
              onRemove = { onUpdateRoot { removeRuleNode(it, child.id) } },
            )
          }
        }
      }

      Row(horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
        TextButton(onClick = {
          val defaultField = schema.fields.firstOrNull()
          val defaultOp = defaultField?.let { operatorsForRuleField(it).firstOrNull()?.id }.orEmpty()
          val leaf = RuleCondition(id = allocateId("cond"), field = defaultField?.name.orEmpty(), op = defaultOp)
          onUpdateRoot { appendRuleChild(it, group.id, leaf) }
        }) {
          Text(t("ruleBuilder.addCondition", "+ Add condition"))
        }
        TextButton(onClick = {
          val subGroup = emptyRuleGroup(id = allocateId("grp"), op = RuleGroupOp.AND, initialChildId = allocateId("cond"))
          onUpdateRoot { appendRuleChild(it, group.id, subGroup) }
        }) {
          Text(t("ruleBuilder.addGroup", "+ Add group"))
        }
      }
    }
  }
}

@Composable
private fun RuleConditionEditor(
  schema: RuleSchemaSpec,
  condition: RuleCondition,
  onReplace: (RuleCondition) -> Unit,
  onRemove: () -> Unit,
) {
  val gap = LocalTokens.current.gap
  val selectedField = schema.fields.firstOrNull { it.name == condition.field }
  val availableOps = selectedField?.let { operatorsForRuleField(it) } ?: emptyList()
  val selectedOp = availableOps.firstOrNull { it.id == condition.op }

  Row(
    Modifier.fillMaxWidth(),
    horizontalArrangement = Arrangement.spacedBy(gap / 2),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    MoleculeSelect(
      label = selectedField?.label ?: t("ruleBuilder.selectField", "Field"),
      options = schema.fields.map { it.label },
    ) { index ->
      val field = schema.fields[index]
      val firstOp = operatorsForRuleField(field).firstOrNull()?.id.orEmpty()
      onReplace(condition.copy(field = field.name, op = firstOp, value = "", secondValue = ""))
    }

    if (availableOps.isNotEmpty()) {
      MoleculeSelect(
        label = selectedOp?.label ?: t("ruleBuilder.selectOp", "Operator"),
        options = availableOps.map { it.label },
      ) { index ->
        onReplace(condition.copy(op = availableOps[index].id, value = "", secondValue = ""))
      }
    }

    if (selectedField != null && selectedOp != null) {
      when (selectedOp.arity) {
        RuleOperatorArity.Unary -> Unit
        RuleOperatorArity.Between -> {
          OutlinedTextField(
            value = condition.value,
            onValueChange = { onReplace(condition.copy(value = it)) },
            modifier = Modifier.weight(1f),
            singleLine = true,
            placeholder = { Text(t("ruleBuilder.from", "From")) },
          )
          OutlinedTextField(
            value = condition.secondValue,
            onValueChange = { onReplace(condition.copy(secondValue = it)) },
            modifier = Modifier.weight(1f),
            singleLine = true,
            placeholder = { Text(t("ruleBuilder.to", "To")) },
          )
        }
        RuleOperatorArity.Binary -> {
          val useSelectDropdown =
            selectedField.type == RuleFieldType.Select &&
              selectedField.options.isNotEmpty() &&
              selectedOp.id != RuleOp.IN &&
              selectedOp.id != RuleOp.NOT_IN
          if (useSelectDropdown) {
            MoleculeSelect(
              label = condition.value.ifBlank { t("ruleBuilder.selectValue", "Value") },
              options = selectedField.options,
            ) { index ->
              onReplace(condition.copy(value = selectedField.options[index]))
            }
          } else {
            OutlinedTextField(
              value = condition.value,
              onValueChange = { onReplace(condition.copy(value = it)) },
              modifier = Modifier.weight(1f),
              singleLine = true,
              placeholder = { Text(selectedField.placeholder ?: t("ruleBuilder.value", "Value")) },
            )
          }
        }
      }
    }

    TextButton(onClick = onRemove) {
      Text(t("ruleBuilder.remove", "Remove"))
    }
  }
}

// ---------------------------------------------------------------------------
// 16. Search UI Feature (search-ui-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

data class SearchFacetOption(
  val value: String,
  val label: String,
  val count: Int? = null,
)

data class SearchFacetGroup(
  val field: String,
  val label: String,
  val options: List<SearchFacetOption>,
)

data class SearchSortOption(
  val id: String,
  val label: String,
)

data class SearchUiHit<T>(
  val id: String,
  val title: String,
  val description: String? = null,
  val meta: String? = null,
  val related: Boolean = false,
  val matchedTerms: List<String> = emptyList(),
  val payload: T,
)

@Composable
fun MoleculeHighlightText(
  text: String,
  terms: List<String>,
  modifier: Modifier = Modifier,
) {
  val bg = MaterialTheme.colorScheme.primaryContainer
  val annotated =
    remember(text, terms, bg) {
      buildAnnotatedString {
        for (segment in highlightMatches(text, terms)) {
          if (segment.hit) {
            withStyle(SpanStyle(fontWeight = FontWeight.Bold, background = bg)) {
              append(segment.text)
            }
          } else {
            append(segment.text)
          }
        }
      }
    }
  Text(annotated, modifier)
}

@Composable
fun MoleculeKbd(
  keys: String,
  modifier: Modifier = Modifier,
) {
  Surface(
    modifier = modifier,
    shape = RoundedCornerShape(4.dp),
    color = MaterialTheme.colorScheme.surfaceVariant,
    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
  ) {
    Text(keys, Modifier.padding(horizontal = 6.dp, vertical = 2.dp), style = MaterialTheme.typography.labelSmall)
  }
}

@Composable
fun <T> MoleculeSearchUi(
  query: String,
  onQueryChange: (String) -> Unit,
  hits: List<SearchUiHit<T>>,
  onHitClick: (SearchUiHit<T>) -> Unit,
  facets: List<SearchFacetGroup> = emptyList(),
  activeFilters: List<SearchFilter> = emptyList(),
  onToggleFacet: ((field: String, value: String) -> Unit)? = null,
  onRemoveFilter: ((SearchFilter) -> Unit)? = null,
  onClearAll: (() -> Unit)? = null,
  sortOptions: List<SearchSortOption> = emptyList(),
  selectedSortId: String? = null,
  onSortChange: ((String) -> Unit)? = null,
  page: Int = 1,
  totalPages: Int = 1,
  totalCount: Int = hits.size,
  onPageChange: ((Int) -> Unit)? = null,
  placeholder: String? = null,
  emptyMessage: String? = null,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  val queryTerms =
    remember(query) {
      query.trim().split(Regex("\\s+")).filter { it.isNotBlank() }
    }

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
    Row(
      Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(gap / 2),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      val searchPlaceholder = placeholder ?: t("searchUi.placeholder", "Search…")
      OutlinedTextField(
        value = query,
        onValueChange = onQueryChange,
        modifier = Modifier.weight(1f).semantics { contentDescription = searchPlaceholder },
        singleLine = true,
        placeholder = { Text(searchPlaceholder) },
        trailingIcon = {
          if (query.isEmpty()) {
            MoleculeKbd("/")
          }
        },
      )
      if (query.isNotEmpty()) {
        TextButton(onClick = { onQueryChange("") }) {
          Text(t("searchUi.clear", "Clear search"))
        }
      }
      if (sortOptions.isNotEmpty() && onSortChange != null) {
        val activeSort = sortOptions.firstOrNull { it.id == selectedSortId } ?: sortOptions.first()
        MoleculeSelect(
          label = t("searchUi.sortBy", "Sort: {{label}}", mapOf("label" to activeSort.label)),
          options = sortOptions.map { it.label },
        ) { idx ->
          onSortChange(sortOptions[idx].id)
        }
      }
    }

    if (facets.isNotEmpty() && onToggleFacet != null) {
      for (group in facets) {
        Row(
          Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(gap / 2),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Text(group.label, style = MaterialTheme.typography.labelLarge)
          FlowRow(
            horizontalArrangement = Arrangement.spacedBy(gap / 4),
            verticalArrangement = Arrangement.spacedBy(gap / 4),
          ) {
            for (option in group.options) {
              val active =
                activeFilters.any { !it.negate && it.field == group.field && option.value in it.values }
              val text = if (option.count != null) "${option.label} (${option.count})" else option.label
              FilterChip(
                selected = active,
                onClick = { onToggleFacet(group.field, option.value) },
                label = { Text(text) },
              )
            }
          }
        }
      }
    }

    if (activeFilters.isNotEmpty()) {
      FlowRow(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(gap / 4),
        verticalArrangement = Arrangement.spacedBy(gap / 4),
      ) {
        for (filter in activeFilters) {
          val prefix = if (filter.negate) "−" else ""
          val text = "$prefix${filter.field}:${filter.values.joinToString(",")}"
          FilterChip(
            selected = true,
            onClick = { onRemoveFilter?.invoke(filter) },
            label = { Text("$text ×") },
          )
        }
        if (onClearAll != null) {
          TextButton(onClick = onClearAll) {
            Text(t("searchUi.clearFilters", "Clear filters"))
          }
        }
      }
    }

    Text(
      t("searchUi.resultCount", "{{count}} results", mapOf("count" to totalCount.toString())),
      style = MaterialTheme.typography.labelMedium,
    )

    if (hits.isEmpty()) {
      MoleculeEmptyState(title = emptyMessage ?: t("searchUi.empty", "No results found"))
    } else {
      Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
        for (hit in hits) {
          val terms = (hit.matchedTerms + queryTerms).distinct()
          Card(
            Modifier
              .fillMaxWidth()
              .clickable(role = Role.Button) { onHitClick(hit) },
          ) {
            Column(Modifier.padding(gap / 2), verticalArrangement = Arrangement.spacedBy(gap / 4)) {
              Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
              ) {
                MoleculeHighlightText(hit.title, terms, Modifier.weight(1f))
                if (hit.related) {
                  MoleculeStatusBadge(t("searchUi.related", "related"), Tone.Info)
                }
              }
              hit.description?.let { desc ->
                MoleculeHighlightText(desc, terms)
              }
              hit.meta?.let { meta ->
                Text(meta, style = MaterialTheme.typography.labelSmall)
              }
            }
          }
        }
      }
    }

    if (totalPages > 1 && onPageChange != null) {
      Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
      ) {
        OutlinedButton(onClick = { onPageChange((page - 1).coerceAtLeast(1)) }, enabled = page > 1) {
          Text(t("searchUi.previousPage", "Previous"))
        }
        Text(
          t("searchUi.pageStatus", "Page {{page}} of {{total}}", mapOf("page" to page.toString(), "total" to totalPages.toString())),
          style = MaterialTheme.typography.labelMedium,
        )
        OutlinedButton(onClick = { onPageChange((page + 1).coerceAtMost(totalPages)) }, enabled = page < totalPages) {
          Text(t("searchUi.nextPage", "Next"))
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 17. Settings Panel Feature (settings-panel-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

sealed interface SettingsFieldKind {
  data object Toggle : SettingsFieldKind

  data class Select(
    val options: List<String>,
  ) : SettingsFieldKind

  data class Text(
    val placeholder: String = "",
  ) : SettingsFieldKind

  data class Secret(
    val placeholder: String = "",
  ) : SettingsFieldKind
}

data class SettingsFieldSpec(
  val key: String,
  val label: String,
  val kind: SettingsFieldKind,
  val description: String? = null,
  val readOnly: Boolean = false,
)

data class SettingsPanelSection(
  val id: String,
  val title: String,
  val description: String? = null,
  val fields: List<SettingsFieldSpec>,
)

class SettingsPanelState(
  initialValues: Map<String, String>,
) {
  var saved by mutableStateOf(initialValues.toMap())
    private set

  var draft by mutableStateOf(initialValues.toMap())
    private set

  val dirtyKeys: Set<String>
    get() = (saved.keys + draft.keys).filter { saved[it] != draft[it] }.toSet()

  val isDirty: Boolean
    get() = dirtyKeys.isNotEmpty()

  fun set(
    key: String,
    value: String,
  ) {
    draft = draft + (key to value)
  }

  fun reset() {
    draft = saved.toMap()
  }

  fun markSaved() {
    saved = draft.toMap()
  }
}

@Composable
fun MoleculeSettingsPanel(
  sections: List<SettingsPanelSection>,
  initialValues: Map<String, String>,
  onSave: (Map<String, String>) -> Unit,
  onReset: (() -> Unit)? = null,
  initialSectionId: String? = null,
  saving: Boolean = false,
  modifier: Modifier = Modifier,
) {
  require(sections.isNotEmpty()) { "MoleculeSettingsPanel requires at least one section" }
  val gap = LocalTokens.current.gap
  val state = remember(initialValues) { SettingsPanelState(initialValues) }
  var activeSectionId by remember(sections, initialSectionId) {
    mutableStateOf(initialSectionId ?: sections.first().id)
  }
  val activeSection = sections.firstOrNull { it.id == activeSectionId } ?: sections.first()

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap)) {
    Row(
      Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.SpaceBetween,
      verticalAlignment = Alignment.CenterVertically,
    ) {
      MoleculeSettingsSidebar(
        items = sections.map { NavItem(id = it.id, label = it.title) },
        activeId = activeSection.id,
        onSelect = { activeSectionId = it },
      )
      if (state.isDirty) {
        MoleculeStatusBadge(
          t("settingsPanel.unsavedCount", "{{count}} unsaved", mapOf("count" to state.dirtyKeys.size.toString())),
          Tone.Warning,
        )
      }
    }

    MoleculeSettingsSection(
      title = activeSection.title,
      description = activeSection.description,
    ) {
      Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
        for (field in activeSection.fields) {
          val currentVal = state.draft[field.key].orEmpty()
          when (val kind = field.kind) {
            SettingsFieldKind.Toggle -> {
              Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
              ) {
                Column(Modifier.weight(1f)) {
                  Text(field.label, style = MaterialTheme.typography.titleSmall)
                  field.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                }
                Switch(
                  checked = currentVal.equals("true", ignoreCase = true),
                  onCheckedChange = { checked ->
                    if (!field.readOnly) state.set(field.key, checked.toString())
                  },
                  enabled = !field.readOnly,
                  modifier = Modifier.semantics { contentDescription = field.label },
                )
              }
            }
            is SettingsFieldKind.Select -> {
              Column(verticalArrangement = Arrangement.spacedBy(gap / 4)) {
                Text(field.label, style = MaterialTheme.typography.titleSmall)
                field.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                MoleculeSelect(
                  label = currentVal.ifBlank { field.label },
                  options = kind.options,
                ) { idx ->
                  if (!field.readOnly) state.set(field.key, kind.options[idx])
                }
              }
            }
            is SettingsFieldKind.Text -> {
              Column(verticalArrangement = Arrangement.spacedBy(gap / 4)) {
                OutlinedTextField(
                  value = currentVal,
                  onValueChange = { next -> if (!field.readOnly) state.set(field.key, next) },
                  modifier = Modifier.fillMaxWidth(),
                  singleLine = true,
                  readOnly = field.readOnly,
                  label = { Text(field.label) },
                  placeholder =
                    if (kind.placeholder.isNotEmpty()) {
                      { Text(kind.placeholder) }
                    } else {
                      null
                    },
                )
                field.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
              }
            }
            is SettingsFieldKind.Secret -> {
              var revealed by remember(field.key) { mutableStateOf(false) }
              Column(verticalArrangement = Arrangement.spacedBy(gap / 4)) {
                Row(
                  Modifier.fillMaxWidth(),
                  horizontalArrangement = Arrangement.spacedBy(gap / 2),
                  verticalAlignment = Alignment.CenterVertically,
                ) {
                  OutlinedTextField(
                    value = currentVal,
                    onValueChange = { next -> if (!field.readOnly) state.set(field.key, next) },
                    modifier = Modifier.weight(1f),
                    singleLine = true,
                    readOnly = field.readOnly,
                    label = { Text(field.label) },
                    placeholder =
                      if (kind.placeholder.isNotEmpty()) {
                        { Text(kind.placeholder) }
                      } else {
                        null
                      },
                    visualTransformation = if (revealed) VisualTransformation.None else PasswordVisualTransformation(),
                  )
                  TextButton(onClick = { revealed = !revealed }) {
                    Text(if (revealed) t("settingsPanel.hideSecret", "Hide") else t("settingsPanel.showSecret", "Show"))
                  }
                }
                field.description?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
              }
            }
          }
          HorizontalDivider()
        }
      }
    }

    Row(
      Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.End,
      verticalAlignment = Alignment.CenterVertically,
    ) {
      OutlinedButton(
        onClick = {
          state.reset()
          onReset?.invoke()
        },
        enabled = state.isDirty && !saving,
      ) {
        Text(t("settingsPanel.reset", "Reset"))
      }
      Button(
        onClick = {
          val payload = state.draft
          state.markSaved()
          onSave(payload)
        },
        enabled = state.isDirty && !saving,
        modifier = Modifier.padding(start = gap / 2),
      ) {
        Text(if (saving) t("settingsPanel.saving", "Saving…") else t("settingsPanel.save", "Save changes"))
      }
    }
  }
}
