using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core.Delegates;

namespace Molecule.Core;

#region GDPR Compliance (@molecule/api-compliance-gdpr)

public sealed record GdprDataCollector(
  string Category,
  Func<string, Task<JsonNode?>> Collect,
  Func<string, Task>? Delete = null);

public sealed record GdprConfig(
  int RetentionDays = 365,
  bool AutoPurge = false,
  string[]? Categories = null,
  string[]? LegalObligationCategories = null,
  string DefaultLegalBasis = "consent",
  IReadOnlyList<GdprDataCollector>? DataCollectors = null);

public sealed class GdprComplianceProvider : IComplianceProvider
{
  public static readonly string[] AllCategories =
  [
    "profile",
    "activity",
    "preferences",
    "communications",
    "billing",
    "analytics",
    "content",
    "authentication",
  ];

  private static readonly string[] DefaultLegalObligationCategories = ["billing"];

  private sealed record ConsentEntry(string Purpose, bool Granted, DateTimeOffset UpdatedAt, string? LegalBasis);

  private sealed record ProcessingLogEntry(
    string Id,
    string UserId,
    string Activity,
    string Category,
    string LegalBasis,
    string Processor,
    DateTimeOffset Timestamp);

  private readonly string[] categories;
  private readonly string[] legalObligationCategories;
  private readonly string defaultLegalBasis;
  private readonly IReadOnlyList<GdprDataCollector> dataCollectors;
  private readonly TimeProvider clock;
  private readonly Lock gate = new();
  private readonly Dictionary<string, List<ConsentEntry>> consentStore = new(StringComparer.Ordinal);
  private readonly Dictionary<string, List<ProcessingLogEntry>> processingLogStore = new(StringComparer.Ordinal);
  private readonly Dictionary<string, JsonElement> deletionStore = new(StringComparer.Ordinal);

  public GdprComplianceProvider(GdprConfig? config = null, TimeProvider? clock = null)
  {
    categories = config?.Categories is { } cats ? [.. cats] : [.. AllCategories];
    legalObligationCategories = config?.LegalObligationCategories is { } legal ? [.. legal] : [.. DefaultLegalObligationCategories];
    defaultLegalBasis = config?.DefaultLegalBasis ?? "consent";
    dataCollectors = config?.DataCollectors ?? [];
    this.clock = clock ?? TimeProvider.System;
  }

  private string GenerateId()
  {
    var timestamp = ToBase36(clock.GetUtcNow().ToUnixTimeMilliseconds());
    var random = RandomNumberGenerator.GetString("0123456789abcdefghijklmnopqrstuvwxyz", 8);
    return $"{timestamp}-{random}";
  }

  private static string ToBase36(long value)
  {
    const string alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
    if (value == 0) return "0";
    var negative = value < 0;
    var n = (ulong)(negative ? -value : value);
    var chars = new Stack<char>();
    while (n > 0)
    {
      chars.Push(alphabet[(int)(n % 36)]);
      n /= 36;
    }
    if (negative) chars.Push('-');
    return new string(chars.ToArray());
  }

  private void RecordProcessing(string userId, string activity, string category)
  {
    lock (gate)
    {
      if (!processingLogStore.TryGetValue(userId, out var entries))
      {
        entries = [];
        processingLogStore[userId] = entries;
      }
      entries.Add(new ProcessingLogEntry(
        GenerateId(),
        userId,
        activity,
        category,
        defaultLegalBasis,
        "gdpr-compliance-provider",
        clock.GetUtcNow()));
    }
  }

  private static JsonArray SerializeConsents(IReadOnlyList<ConsentEntry> entries)
  {
    var arr = new JsonArray();
    foreach (var entry in entries)
    {
      var obj = new JsonObject
      {
        ["purpose"] = entry.Purpose,
        ["granted"] = entry.Granted,
        ["updatedAt"] = WireFormat.Iso(entry.UpdatedAt),
      };
      if (entry.LegalBasis != null) obj["legalBasis"] = entry.LegalBasis;
      arr.Add(obj);
    }
    return arr;
  }

  public async Task<JsonElement> ExportUserData(string userId, JsonElement? format = null)
  {
    var exportFormat = format is { ValueKind: JsonValueKind.String } f ? f.GetString()! : "json";
    var targetCategories = categories.Where(c => AllCategories.Contains(c, StringComparer.Ordinal)).ToArray();
    var targetSet = new HashSet<string>(targetCategories, StringComparer.Ordinal);
    var data = new JsonObject();

    foreach (var collector in dataCollectors)
    {
      if (targetSet.Contains(collector.Category))
      {
        var collected = await collector.Collect(userId);
        data[collector.Category] = collected?.DeepClone();
      }
    }

    List<ConsentEntry>? consentsSnapshot = null;
    lock (gate)
    {
      if (consentStore.TryGetValue(userId, out var existing))
        consentsSnapshot = [.. existing];
    }
    if (consentsSnapshot != null)
      data["consents"] = SerializeConsents(consentsSnapshot);

    RecordProcessing(userId, "data_export", "profile");

    var result = new JsonObject
    {
      ["userId"] = userId,
      ["exportedAt"] = WireFormat.Iso(clock.GetUtcNow()),
      ["format"] = exportFormat,
      ["data"] = data,
      ["categories"] = JsonSerializer.SerializeToNode(targetCategories),
    };
    return JsonSerializer.SerializeToElement(result);
  }

  public async Task<JsonElement> DeleteUserData(string userId, JsonElement? options = null)
  {
    string[] requestedCategories;
    bool retainLegal = true;

    if (options is { ValueKind: JsonValueKind.Object } optObj)
    {
      if (optObj.TryGetProperty("categories", out var catsEl) && catsEl.ValueKind == JsonValueKind.Array)
      {
        requestedCategories = catsEl.EnumerateArray()
          .Where(e => e.ValueKind == JsonValueKind.String)
          .Select(e => e.GetString()!)
          .ToArray();
      }
      else
      {
        requestedCategories = [.. categories];
      }

      if (optObj.TryGetProperty("retainLegalObligations", out var retainEl) &&
          retainEl.ValueKind is JsonValueKind.True or JsonValueKind.False)
      {
        retainLegal = retainEl.GetBoolean();
      }
    }
    else
    {
      requestedCategories = [.. categories];
    }

    var deletedCategories = new List<string>();
    var retainedCategories = new List<string>();
    var skippedCategories = new List<string>();
    var legalSet = new HashSet<string>(legalObligationCategories, StringComparer.Ordinal);

    foreach (var category in requestedCategories)
    {
      if (retainLegal && legalSet.Contains(category))
      {
        retainedCategories.Add(category);
        continue;
      }

      var erased = false;
      foreach (var collector in dataCollectors)
      {
        if (collector.Category == category && collector.Delete != null)
        {
          await collector.Delete(userId);
          erased = true;
        }
      }

      if (erased) deletedCategories.Add(category);
      else skippedCategories.Add(category);
    }

    string status;
    if (deletedCategories.Count == 0)
    {
      if (skippedCategories.Count > 0) status = "failed";
      else if (retainedCategories.Count > 0) status = "partial";
      else status = "completed";
    }
    else if (skippedCategories.Count > 0)
    {
      status = "partial";
    }
    else
    {
      status = "completed";
    }

    if (deletedCategories.Count > 0)
      RecordProcessing(userId, "data_deletion", deletedCategories[0]);

    var nowIso = WireFormat.Iso(clock.GetUtcNow());
    var resultObj = new JsonObject
    {
      ["userId"] = userId,
      ["status"] = status,
      ["deletedCategories"] = JsonSerializer.SerializeToNode(deletedCategories),
      ["retainedCategories"] = JsonSerializer.SerializeToNode(retainedCategories),
      ["requestedAt"] = nowIso,
    };
    if (status != "failed")
      resultObj["completedAt"] = nowIso;

    var resultEl = JsonSerializer.SerializeToElement(resultObj);

    var erasureRequested = new HashSet<string>(deletedCategories, StringComparer.Ordinal);
    foreach (var s in skippedCategories) erasureRequested.Add(s);

    lock (gate)
    {
      deletionStore[userId] = resultEl;
      if (erasureRequested.Contains("profile") || erasureRequested.Contains("preferences"))
      {
        if (consentStore.TryGetValue(userId, out var consents))
        {
          var retained = consents
            .Where(c => retainedCategories.Count > 0 && c.LegalBasis == "legal_obligation")
            .ToList();
          if (retained.Count > 0) consentStore[userId] = retained;
          else consentStore.Remove(userId);
        }
      }
    }

    return resultEl;
  }

  public Task<JsonElement> GetConsent(string userId)
  {
    List<ConsentEntry> consents;
    lock (gate)
    {
      consents = consentStore.TryGetValue(userId, out var existing) ? [.. existing] : [];
    }

    var updatedAt = consents.Count > 0
      ? consents.Max(c => c.UpdatedAt)
      : clock.GetUtcNow();

    var obj = new JsonObject
    {
      ["userId"] = userId,
      ["consents"] = SerializeConsents(consents),
      ["updatedAt"] = WireFormat.Iso(updatedAt),
    };
    return Task.FromResult(JsonSerializer.SerializeToElement(obj));
  }

  public Task SetConsent(string userId, JsonElement consent)
  {
    var purpose = consent.GetProperty("purpose").GetString()!;
    var granted = consent.GetProperty("granted").GetBoolean();
    var legalBasis = consent.TryGetProperty("legalBasis", out var lbEl) && lbEl.ValueKind == JsonValueKind.String
      ? lbEl.GetString()
      : null;

    var entry = new ConsentEntry(purpose, granted, clock.GetUtcNow(), legalBasis);

    lock (gate)
    {
      if (!consentStore.TryGetValue(userId, out var list))
      {
        list = [];
        consentStore[userId] = list;
      }
      var idx = list.FindIndex(c => c.Purpose == purpose);
      if (idx >= 0) list[idx] = entry;
      else list.Add(entry);
    }

    RecordProcessing(userId, granted ? "consent_granted" : "consent_revoked", "preferences");
    return Task.CompletedTask;
  }

  public Task<JsonElement[]> GetDataProcessingLog(string userId)
  {
    List<ProcessingLogEntry> entries;
    lock (gate)
    {
      entries = processingLogStore.TryGetValue(userId, out var existing) ? [.. existing] : [];
    }

    var result = new JsonElement[entries.Count];
    for (int i = 0; i < entries.Count; i++)
    {
      var e = entries[i];
      result[i] = JsonSerializer.SerializeToElement(new
      {
        id = e.Id,
        userId = e.UserId,
        activity = e.Activity,
        category = e.Category,
        legalBasis = e.LegalBasis,
        processor = e.Processor,
        timestamp = WireFormat.Iso(e.Timestamp),
      });
    }
    return Task.FromResult(result);
  }
}

#endregion

#region Database Reporting (@molecule/api-reporting-database)

public sealed record DatabaseReportingOptions(string TablePrefix = "_reporting_", int MaxRows = 10000);

public sealed record BuiltReportQuery(string Sql, object?[] Params);

public sealed record StoredReportSchedule(
  string Id,
  string Name,
  JsonElement Query,
  string Format,
  string Schedule,
  string[] Recipients,
  string? CreatedAt,
  string? LastRunAt);

public sealed record ReportDelivery(
  StoredReportSchedule Schedule,
  byte[] Data,
  string[] Recipients,
  string Format);

public sealed record FailedReportDelivery(string Id, string Error);

public sealed record RunDueReportsResult(
  string[] Delivered,
  string[] Skipped,
  FailedReportDelivery[] Failed);

public sealed record RunDueReportsOptions(
  Func<StoredReportSchedule, DateTimeOffset, bool>? IsDue = null,
  DateTimeOffset? Now = null);

public sealed class DatabaseReportingProvider : IReportingProvider
{
  private static readonly HashSet<string> AllowedTimeIntervals = new(StringComparer.Ordinal)
  {
    "hour",
    "day",
    "week",
    "month",
    "year",
  };

  private static readonly Regex UnsafeIdent = new(@"[^a-zA-Z0-9_]", RegexOptions.Compiled | RegexOptions.CultureInvariant);
  private static readonly Regex NumericString = new(@"\A-?\d+(\.\d+)?\z", RegexOptions.Compiled | RegexOptions.CultureInvariant);
  private static readonly Regex FormulaPrefix = new(@"\A[=+\-@\t\r]", RegexOptions.Compiled | RegexOptions.CultureInvariant);
  private static readonly JsonSerializerOptions PrettyJson = new()
  {
    WriteIndented = true,
    NewLine = "\n",
    Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
  };

  private readonly Func<ISqlPool> getPool;
  private readonly string tablePrefix;
  private readonly int maxRows;
  private readonly TimeProvider clock;

  public DatabaseReportingProvider(ISqlPool pool, DatabaseReportingOptions? options = null, TimeProvider? clock = null)
  {
    getPool = () => pool;
    tablePrefix = options?.TablePrefix ?? "_reporting_";
    maxRows = options?.MaxRows ?? 10000;
    this.clock = clock ?? TimeProvider.System;
  }

  public DatabaseReportingProvider(DatabaseApi database, DatabaseReportingOptions? options = null, TimeProvider? clock = null)
  {
    getPool = database.GetPool;
    tablePrefix = options?.TablePrefix ?? "_reporting_";
    maxRows = options?.MaxRows ?? 10000;
    this.clock = clock ?? TimeProvider.System;
  }

  public static string SanitizeIdentifier(string name) => UnsafeIdent.Replace(name, "_");

  public static string AssertSafeInterval(string interval)
  {
    if (!AllowedTimeIntervals.Contains(interval))
      throw new ArgumentException($"Invalid time-series interval: {JsonSerializer.Serialize(interval, WireFormat.Compact)}");
    return interval;
  }

  public static string BuildMeasureExpression(JsonElement measure)
  {
    var fieldRaw = measure.GetProperty("field").GetString()!;
    var func = measure.GetProperty("function").GetString()!;
    var aliasRaw = measure.TryGetProperty("alias", out var aliasEl) && aliasEl.ValueKind == JsonValueKind.String
      ? aliasEl.GetString()!
      : $"{fieldRaw}_{func}";
    var alias = SanitizeIdentifier(aliasRaw);

    if (fieldRaw == "*") return $"COUNT(*) AS \"{alias}\"";

    var field = SanitizeIdentifier(fieldRaw);
    return func switch
    {
      "count" => $"COUNT(\"{field}\") AS \"{alias}\"",
      "countDistinct" => $"COUNT(DISTINCT \"{field}\") AS \"{alias}\"",
      "sum" => $"SUM(\"{field}\") AS \"{alias}\"",
      "avg" => $"AVG(\"{field}\") AS \"{alias}\"",
      "min" => $"MIN(\"{field}\") AS \"{alias}\"",
      "max" => $"MAX(\"{field}\") AS \"{alias}\"",
      _ => throw new ArgumentException($"Unsupported aggregate function: \"{func}\""),
    };
  }

  public static Dictionary<string, string> BuildMeasureAliasMap(JsonElement measures)
  {
    var map = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (var measure in measures.EnumerateArray())
    {
      var fieldRaw = measure.GetProperty("field").GetString()!;
      var func = measure.GetProperty("function").GetString()!;
      var alias = measure.TryGetProperty("alias", out var aliasEl) && aliasEl.ValueKind == JsonValueKind.String
        ? aliasEl.GetString()!
        : $"{fieldRaw}_{func}";
      var field = fieldRaw == "*" ? "*" : $"\"{SanitizeIdentifier(fieldRaw)}\"";
      var expr = func switch
      {
        "count" => fieldRaw == "*" ? "COUNT(*)" : $"COUNT({field})",
        "countDistinct" => $"COUNT(DISTINCT {field})",
        "sum" => $"SUM({field})",
        "avg" => $"AVG({field})",
        "min" => $"MIN({field})",
        "max" => $"MAX({field})",
        _ => throw new ArgumentException($"Unsupported aggregate function: \"{func}\""),
      };
      map[alias] = expr;
    }
    return map;
  }

  private static object? ExtractParamValue(JsonElement el) => el.ValueKind switch
  {
    JsonValueKind.Null or JsonValueKind.Undefined => null,
    JsonValueKind.True => true,
    JsonValueKind.False => false,
    JsonValueKind.String => el.GetString(),
    JsonValueKind.Number when el.TryGetInt64(out var i) => i,
    JsonValueKind.Number => el.GetDouble(),
    _ => el.GetRawText(),
  };

  public static (string Clause, object?[] Params, int NextOffset) BuildFilterClause(
    JsonElement filters,
    int paramOffset,
    IReadOnlyDictionary<string, string>? aliasMap = null)
  {
    var conditions = new List<string>();
    var parameters = new List<object?>();
    var idx = paramOffset;

    foreach (var filter in filters.EnumerateArray())
    {
      var field = filter.GetProperty("field").GetString()!;
      var col = aliasMap != null && aliasMap.TryGetValue(field, out var mapped)
        ? mapped
        : $"\"{SanitizeIdentifier(field)}\"";
      var op = filter.GetProperty("operator").GetString() ?? "";
      var hasVal = filter.TryGetProperty("value", out var valEl);

      switch (op)
      {
        case "eq":
          conditions.Add($"{col} = ${idx}");
          parameters.Add(hasVal ? ExtractParamValue(valEl) : null);
          idx++;
          break;
        case "neq":
          conditions.Add($"{col} != ${idx}");
          parameters.Add(hasVal ? ExtractParamValue(valEl) : null);
          idx++;
          break;
        case "gt":
          conditions.Add($"{col} > ${idx}");
          parameters.Add(hasVal ? ExtractParamValue(valEl) : null);
          idx++;
          break;
        case "gte":
          conditions.Add($"{col} >= ${idx}");
          parameters.Add(hasVal ? ExtractParamValue(valEl) : null);
          idx++;
          break;
        case "lt":
          conditions.Add($"{col} < ${idx}");
          parameters.Add(hasVal ? ExtractParamValue(valEl) : null);
          idx++;
          break;
        case "lte":
          conditions.Add($"{col} <= ${idx}");
          parameters.Add(hasVal ? ExtractParamValue(valEl) : null);
          idx++;
          break;
        case "in":
        case "notIn":
          {
            var items = valEl.EnumerateArray().ToArray();
            var placeholders = string.Join(", ", Enumerable.Range(0, items.Length).Select(i => $"${idx + i}"));
            conditions.Add($"{col} {(op == "in" ? "IN" : "NOT IN")} ({placeholders})");
            foreach (var item in items) parameters.Add(ExtractParamValue(item));
            idx += items.Length;
            break;
          }
        case "between":
          {
            var pair = valEl.EnumerateArray().ToArray();
            conditions.Add($"{col} BETWEEN ${idx} AND ${idx + 1}");
            parameters.Add(ExtractParamValue(pair[0]));
            parameters.Add(ExtractParamValue(pair[1]));
            idx += 2;
            break;
          }
        case "like":
          conditions.Add($"{col} LIKE ${idx}");
          parameters.Add(hasVal ? ExtractParamValue(valEl) : null);
          idx++;
          break;
        default:
          throw new ArgumentException($"Unsupported filter operator: \"{op}\"");
      }
    }

    return (string.Join(" AND ", conditions), parameters.ToArray(), idx);
  }

  public static string BuildOrderByClause(JsonElement orderBy)
  {
    var parts = new List<string>();
    foreach (var o in orderBy.EnumerateArray())
    {
      var field = SanitizeIdentifier(o.GetProperty("field").GetString()!);
      var dir = o.TryGetProperty("direction", out var dEl) && dEl.GetString() == "asc" ? "ASC" : "DESC";
      parts.Add($"\"{field}\" {dir}");
    }
    return string.Join(", ", parts);
  }

  public static BuiltReportQuery BuildAggregateSql(JsonElement q, int maxRows = 10000)
  {
    var table = SanitizeIdentifier(q.GetProperty("table").GetString()!);
    var parameters = new List<object?>();
    var paramIdx = 1;
    var selectParts = new List<string>();

    var hasDims = q.TryGetProperty("dimensions", out var dimsEl) && dimsEl.ValueKind == JsonValueKind.Array && dimsEl.GetArrayLength() > 0;
    if (hasDims)
    {
      foreach (var dim in dimsEl.EnumerateArray())
        selectParts.Add($"\"{SanitizeIdentifier(dim.GetString()!)}\"");
    }

    var measuresEl = q.GetProperty("measures");
    foreach (var measure in measuresEl.EnumerateArray())
      selectParts.Add(BuildMeasureExpression(measure));

    var sql = $"SELECT {string.Join(", ", selectParts)} FROM \"{table}\"";

    if (q.TryGetProperty("filters", out var filtersEl) && filtersEl.ValueKind == JsonValueKind.Array && filtersEl.GetArrayLength() > 0)
    {
      var (clause, fParams, next) = BuildFilterClause(filtersEl, paramIdx);
      sql += $" WHERE {clause}";
      parameters.AddRange(fParams);
      paramIdx = next;
    }

    if (hasDims)
    {
      var groupCols = dimsEl.EnumerateArray().Select(d => $"\"{SanitizeIdentifier(d.GetString()!)}\"");
      sql += $" GROUP BY {string.Join(", ", groupCols)}";
    }

    if (q.TryGetProperty("having", out var havingEl) && havingEl.ValueKind == JsonValueKind.Array && havingEl.GetArrayLength() > 0)
    {
      var aliasMap = BuildMeasureAliasMap(measuresEl);
      var (clause, hParams, next) = BuildFilterClause(havingEl, paramIdx, aliasMap);
      sql += $" HAVING {clause}";
      parameters.AddRange(hParams);
      paramIdx = next;
    }

    if (q.TryGetProperty("orderBy", out var orderEl) && orderEl.ValueKind == JsonValueKind.Array && orderEl.GetArrayLength() > 0)
      sql += $" ORDER BY {BuildOrderByClause(orderEl)}";

    var limit = q.TryGetProperty("limit", out var limEl) && limEl.ValueKind == JsonValueKind.Number
      ? limEl.GetInt32()
      : maxRows;
    sql += $" LIMIT ${paramIdx}";
    parameters.Add(limit);

    return new BuiltReportQuery(sql, parameters.ToArray());
  }

  public static BuiltReportQuery BuildAggregateCountSql(JsonElement q)
  {
    var table = SanitizeIdentifier(q.GetProperty("table").GetString()!);
    var parameters = new List<object?>();
    var paramIdx = 1;

    var hasDims = q.TryGetProperty("dimensions", out var dimsEl) && dimsEl.ValueKind == JsonValueKind.Array && dimsEl.GetArrayLength() > 0;
    if (hasDims)
    {
      var selectParts = new List<string>();
      foreach (var dim in dimsEl.EnumerateArray())
        selectParts.Add($"\"{SanitizeIdentifier(dim.GetString()!)}\"");
      var measuresEl = q.GetProperty("measures");
      foreach (var measure in measuresEl.EnumerateArray())
        selectParts.Add(BuildMeasureExpression(measure));

      var innerSql = $"SELECT {string.Join(", ", selectParts)} FROM \"{table}\"";

      if (q.TryGetProperty("filters", out var filtersEl) && filtersEl.ValueKind == JsonValueKind.Array && filtersEl.GetArrayLength() > 0)
      {
        var (clause, fParams, next) = BuildFilterClause(filtersEl, paramIdx);
        innerSql += $" WHERE {clause}";
        parameters.AddRange(fParams);
        paramIdx = next;
      }

      var groupCols = dimsEl.EnumerateArray().Select(d => $"\"{SanitizeIdentifier(d.GetString()!)}\"");
      innerSql += $" GROUP BY {string.Join(", ", groupCols)}";

      if (q.TryGetProperty("having", out var havingEl) && havingEl.ValueKind == JsonValueKind.Array && havingEl.GetArrayLength() > 0)
      {
        var aliasMap = BuildMeasureAliasMap(measuresEl);
        var (clause, hParams, _) = BuildFilterClause(havingEl, paramIdx, aliasMap);
        innerSql += $" HAVING {clause}";
        parameters.AddRange(hParams);
      }

      return new BuiltReportQuery($"SELECT COUNT(*) AS \"total\" FROM ({innerSql}) AS _counted", parameters.ToArray());
    }

    var sql = $"SELECT COUNT(*) AS \"total\" FROM \"{table}\"";
    if (q.TryGetProperty("filters", out var plainFilters) && plainFilters.ValueKind == JsonValueKind.Array && plainFilters.GetArrayLength() > 0)
    {
      var (clause, fParams, _) = BuildFilterClause(plainFilters, paramIdx);
      sql += $" WHERE {clause}";
      parameters.AddRange(fParams);
    }

    return new BuiltReportQuery(sql, parameters.ToArray());
  }

  public static BuiltReportQuery BuildTimeSeriesSql(JsonElement q)
  {
    var table = SanitizeIdentifier(q.GetProperty("table").GetString()!);
    var dateField = SanitizeIdentifier(q.GetProperty("dateField").GetString()!);
    var interval = AssertSafeInterval(q.GetProperty("interval").GetString()!);
    var parameters = new List<object?>();
    var paramIdx = 1;

    var dateExpr = $"date_trunc('{interval}', \"{dateField}\")";
    var selectParts = new List<string> { $"{dateExpr} AS \"date\"" };
    foreach (var measure in q.GetProperty("measures").EnumerateArray())
      selectParts.Add(BuildMeasureExpression(measure));

    var sql = $"SELECT {string.Join(", ", selectParts)} FROM \"{table}\"";
    var conditions = new List<string>();
    var filterParams = new List<object?>();

    if (q.TryGetProperty("filters", out var filtersEl) && filtersEl.ValueKind == JsonValueKind.Array && filtersEl.GetArrayLength() > 0)
    {
      var (clause, fParams, next) = BuildFilterClause(filtersEl, paramIdx);
      conditions.Add(clause);
      filterParams.AddRange(fParams);
      paramIdx = next;
    }

    if (q.TryGetProperty("startDate", out var startEl) && startEl.ValueKind == JsonValueKind.String && startEl.GetString() is { Length: > 0 } startStr)
    {
      conditions.Add($"\"{dateField}\" >= ${paramIdx}");
      filterParams.Add(startStr);
      paramIdx++;
    }

    if (q.TryGetProperty("endDate", out var endEl) && endEl.ValueKind == JsonValueKind.String && endEl.GetString() is { Length: > 0 } endStr)
    {
      conditions.Add($"\"{dateField}\" <= ${paramIdx}");
      filterParams.Add(endStr);
    }

    if (conditions.Count > 0)
    {
      sql += $" WHERE {string.Join(" AND ", conditions)}";
      parameters.AddRange(filterParams);
    }

    sql += $" GROUP BY {dateExpr} ORDER BY {dateExpr} ASC";
    return new BuiltReportQuery(sql, parameters.ToArray());
  }

  public static HashSet<int> ParseCronField(string field, int lo, int hi)
  {
    var result = new HashSet<int>();
    foreach (var part in field.Split(','))
    {
      var slashParts = part.Split('/');
      var rangeText = slashParts[0];
      var stepText = slashParts.Length > 1 ? slashParts[1] : null;

      var step = 1;
      if (stepText != null)
      {
        if (!TryParseJsInt(stepText, out step) || step <= 0)
          throw new ArgumentException($"Invalid cron step in field {JsonSerializer.Serialize(field, WireFormat.Compact)}");
      }

      int start;
      int end;
      if (rangeText is "*" or "")
      {
        start = lo;
        end = hi;
      }
      else if (rangeText.Contains('-', StringComparison.Ordinal))
      {
        var bounds = rangeText.Split('-');
        if (!TryParseJsInt(bounds[0], out start) || !TryParseJsInt(bounds[1], out end))
          throw new ArgumentException($"Invalid cron field {JsonSerializer.Serialize(field, WireFormat.Compact)}");
      }
      else
      {
        if (!TryParseJsInt(rangeText, out start))
          throw new ArgumentException($"Invalid cron field {JsonSerializer.Serialize(field, WireFormat.Compact)}");
        end = stepText != null ? hi : start;
      }

      for (int value = start; value <= end; value += step)
      {
        if (value >= lo && value <= hi) result.Add(value);
      }
    }
    return result;
  }

  private static bool TryParseJsInt(string text, out int value)
  {
    var trimmed = text.Trim();
    if (trimmed.Length == 0)
    {
      value = 0;
      return true;
    }
    return int.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out value);
  }

  public static bool CronMatches(string expr, DateTimeOffset date)
  {
    var fields = Regex.Split(expr.Trim(), @"\s+");
    if (fields.Length != 5 || (fields.Length == 1 && fields[0].Length == 0))
      throw new ArgumentException($"Unsupported cron expression (expected 5 fields): {JsonSerializer.Serialize(expr, WireFormat.Compact)}");

    var utc = date.UtcDateTime;
    var minuteMatch = ParseCronField(fields[0], 0, 59).Contains(utc.Minute);
    var hourMatch = ParseCronField(fields[1], 0, 23).Contains(utc.Hour);
    var monthMatch = ParseCronField(fields[3], 1, 12).Contains(utc.Month);

    var domRestricted = fields[2] != "*";
    var dowRestricted = fields[4] != "*";
    var domMatch = ParseCronField(fields[2], 1, 31).Contains(utc.Day);
    var dowSet = ParseCronField(fields[4], 0, 7);
    var utcDow = (int)utc.DayOfWeek;
    var dowMatch = dowSet.Contains(utcDow) || (utcDow == 0 && dowSet.Contains(7));

    bool dayMatch;
    if (domRestricted && dowRestricted) dayMatch = domMatch || dowMatch;
    else if (domRestricted) dayMatch = domMatch;
    else if (dowRestricted) dayMatch = dowMatch;
    else dayMatch = true;

    return minuteMatch && hourMatch && monthMatch && dayMatch;
  }

  public static bool IsScheduleDue(StoredReportSchedule schedule, DateTimeOffset now)
  {
    if (!CronMatches(schedule.Schedule, now)) return false;

    if (!string.IsNullOrEmpty(schedule.LastRunAt) &&
        DateTimeOffset.TryParse(schedule.LastRunAt, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var last))
    {
      if (Math.Floor(last.ToUnixTimeMilliseconds() / 60000.0) == Math.Floor(now.ToUnixTimeMilliseconds() / 60000.0))
        return false;
    }

    return true;
  }

  private string SchedulesTable => $"{SanitizeIdentifier(tablePrefix)}schedules";

  private async Task EnsureSchedulesTableAsync()
  {
    var pool = getPool();
    var table = SchedulesTable;
    await pool.Query(
      $"CREATE TABLE IF NOT EXISTS \"{table}\" (\n" +
      "      \"id\" TEXT PRIMARY KEY,\n" +
      "      \"name\" TEXT NOT NULL,\n" +
      "      \"query\" JSONB NOT NULL,\n" +
      "      \"format\" TEXT NOT NULL,\n" +
      "      \"schedule\" TEXT NOT NULL,\n" +
      "      \"recipients\" JSONB,\n" +
      "      \"created_at\" TIMESTAMPTZ DEFAULT NOW(),\n" +
      "      \"last_run_at\" TIMESTAMPTZ\n" +
      "    )");
    await pool.Query($"ALTER TABLE \"{table}\" ADD COLUMN IF NOT EXISTS \"last_run_at\" TIMESTAMPTZ");
  }

  internal static string EscapeCsvCell(JsonNode? node, string delimiter = ",")
  {
    if (node is null) return "";
    bool isNumber;
    string str;
    switch (node.GetValueKind())
    {
      case JsonValueKind.Number:
        str = FormatJsonNumber(node);
        isNumber = true;
        break;
      case JsonValueKind.String:
        str = node.GetValue<string>();
        isNumber = NumericString.IsMatch(str);
        break;
      case JsonValueKind.True:
        str = "true";
        isNumber = false;
        break;
      case JsonValueKind.False:
        str = "false";
        isNumber = false;
        break;
      default:
        str = node.ToJsonString(WireFormat.Compact);
        isNumber = false;
        break;
    }

    if (!isNumber && FormulaPrefix.IsMatch(str))
      str = "'" + str;

    if (str.Contains(delimiter, StringComparison.Ordinal) ||
        str.Contains('"', StringComparison.Ordinal) ||
        str.Contains('\n', StringComparison.Ordinal) ||
        str.Contains('\r', StringComparison.Ordinal))
    {
      return "\"" + str.Replace("\"", "\"\"", StringComparison.Ordinal) + "\"";
    }
    return str;
  }

  internal static string FormatJsonNumber(JsonNode node)
  {
    var raw = node.ToJsonString();
    if (long.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var l))
      return l.ToString(CultureInfo.InvariantCulture);
    if (double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var d))
      return d.ToString("G17", CultureInfo.InvariantCulture);
    return raw;
  }

  internal static string EscapeXmlCell(JsonNode? node)
  {
    if (node is null) return "";
    var str = node.GetValueKind() switch
    {
      JsonValueKind.String => node.GetValue<string>(),
      JsonValueKind.Number => FormatJsonNumber(node),
      JsonValueKind.True => "true",
      JsonValueKind.False => "false",
      _ => node.ToJsonString(WireFormat.Compact),
    };
    return str
      .Replace("&", "&amp;", StringComparison.Ordinal)
      .Replace("<", "&lt;", StringComparison.Ordinal)
      .Replace(">", "&gt;", StringComparison.Ordinal)
      .Replace("\"", "&quot;", StringComparison.Ordinal);
  }

  internal static string FormatXmlSpreadsheet(IReadOnlyList<JsonObject> rows, string sheetName, string[]? columns = null)
  {
    if (rows.Count == 0)
    {
      return "<?xml version=\"1.0\"?>\n" +
        "<?mso-application progid=\"Excel.Sheet\"?>\n" +
        $"<Workbook xmlns=\"urn:schemas-microsoft-com:office:spreadsheet\" xmlns:ss=\"urn:schemas-microsoft-com:office:spreadsheet\"><Worksheet ss:Name=\"{sheetName}\"><Table></Table></Worksheet></Workbook>";
    }

    var headers = columns is { Length: > 0 } ? columns : rows[0].Select(p => p.Key).ToArray();
    var headerRow = "<Row>" + string.Concat(headers.Select(h => $"<Cell><Data ss:Type=\"String\">{EscapeXmlCell(JsonValue.Create(h))}</Data></Cell>")) + "</Row>";
    var dataRows = new List<string>(rows.Count);
    foreach (var row in rows)
    {
      var cells = headers.Select(h =>
      {
        row.TryGetPropertyValue(h, out var val);
        var type = val?.GetValueKind() == JsonValueKind.Number ? "Number" : "String";
        return $"<Cell><Data ss:Type=\"{type}\">{EscapeXmlCell(val)}</Data></Cell>";
      });
      dataRows.Add("<Row>" + string.Concat(cells) + "</Row>");
    }

    var lines = new List<string>
    {
      "<?xml version=\"1.0\"?>",
      "<?mso-application progid=\"Excel.Sheet\"?>",
      "<Workbook xmlns=\"urn:schemas-microsoft-com:office:spreadsheet\" xmlns:ss=\"urn:schemas-microsoft-com:office:spreadsheet\">",
      $"<Worksheet ss:Name=\"{sheetName}\">",
      "<Table>",
      headerRow,
    };
    lines.AddRange(dataRows);
    lines.Add("</Table>");
    lines.Add("</Worksheet>");
    lines.Add("</Workbook>");
    return string.Join("\n", lines);
  }

  private static byte[] FormatExportRows(IReadOnlyList<JsonObject> rows, string format)
  {
    switch (format)
    {
      case "csv":
        {
          if (rows.Count == 0) return [];
          var headers = rows[0].Select(p => p.Key).ToArray();
          var lines = new List<string>(rows.Count + 1)
          {
            string.Join(",", headers.Select(h => EscapeCsvCell(JsonValue.Create(h)))),
          };
          foreach (var row in rows)
            lines.Add(string.Join(",", headers.Select(h => { row.TryGetPropertyValue(h, out var val); return EscapeCsvCell(val); })));
          return Encoding.UTF8.GetBytes(string.Join("\n", lines));
        }
      case "json":
        {
          var arr = new JsonArray(rows.Select(r => r.DeepClone()).ToArray());
          return Encoding.UTF8.GetBytes(arr.ToJsonString(PrettyJson));
        }
      case "xlsx":
        return Encoding.UTF8.GetBytes(FormatXmlSpreadsheet(rows, "Report"));
      default:
        throw new ArgumentException($"Unsupported export format: \"{format}\"");
    }
  }

  public async Task<JsonElement> Aggregate(JsonElement query)
  {
    var dataQuery = BuildAggregateSql(query, maxRows);
    var countQuery = BuildAggregateCountSql(query);
    var pool = getPool();
    var dataTask = pool.Query(dataQuery.Sql, dataQuery.Params);
    var countTask = pool.Query(countQuery.Sql, countQuery.Params);
    await Task.WhenAll(dataTask, countTask);

    var dataResult = await dataTask;
    var countResult = await countTask;
    var totalNode = countResult.Rows.FirstOrDefault()?.AsObject()["total"];
    var total = totalNode != null && long.TryParse(totalNode.ToString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
      ? parsed
      : 0L;

    var result = new JsonObject
    {
      ["rows"] = dataResult.Rows.DeepClone(),
      ["total"] = total,
    };
    return JsonSerializer.SerializeToElement(result);
  }

  public async Task<JsonElement> TimeSeries(JsonElement query)
  {
    var built = BuildTimeSeriesSql(query);
    var result = await getPool().Query(built.Sql, built.Params);
    var points = new JsonArray();

    foreach (var item in result.Rows)
    {
      if (item is not JsonObject row) continue;
      var dateNode = row["date"];
      var dateStr = dateNode?.GetValueKind() == JsonValueKind.String
        ? dateNode.GetValue<string>()
        : dateNode?.ToString() ?? "";
      var numericValues = new JsonObject();
      foreach (var (key, val) in row)
      {
        if (key == "date") continue;
        if (val is null) numericValues[key] = 0;
        else if (val.GetValueKind() == JsonValueKind.Number) numericValues[key] = val.DeepClone();
        else if (long.TryParse(val.ToString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var intNum))
          numericValues[key] = intNum;
        else if (double.TryParse(val.ToString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var num))
          numericValues[key] = num;
        else
          numericValues[key] = double.NaN;
      }
      points.Add(new JsonObject { ["date"] = dateStr, ["values"] = numericValues });
    }

    var response = new JsonObject
    {
      ["points"] = points,
      ["interval"] = query.GetProperty("interval").GetString()!,
    };
    return JsonSerializer.SerializeToElement(response);
  }

  public async Task<byte[]> Export(JsonElement query, JsonElement format)
  {
    var fmt = format.GetString() ?? "csv";
    if (query.TryGetProperty("dateField", out _))
    {
      var ts = await TimeSeries(query);
      var rows = new List<JsonObject>();
      foreach (var point in ts.GetProperty("points").EnumerateArray())
      {
        var row = new JsonObject { ["date"] = point.GetProperty("date").GetString() };
        foreach (var prop in point.GetProperty("values").EnumerateObject())
          row[prop.Name] = JsonNode.Parse(prop.Value.GetRawText());
        rows.Add(row);
      }
      return FormatExportRows(rows, fmt);
    }

    var dataQuery = BuildAggregateSql(query, maxRows);
    var result = await getPool().Query(dataQuery.Sql, dataQuery.Params);
    var list = result.Rows.OfType<JsonObject>().ToList();
    return FormatExportRows(list, fmt);
  }

  public async Task<string> Schedule(JsonElement report)
  {
    await EnsureSchedulesTableAsync();
    var id = Guid.NewGuid().ToString();
    var table = SchedulesTable;
    var name = report.GetProperty("name").GetString()!;
    var queryJson = report.GetProperty("query").GetRawText();
    var fmt = report.GetProperty("format").GetString()!;
    var sched = report.GetProperty("schedule").GetString()!;
    string? recipientsJson = report.TryGetProperty("recipients", out var recEl) && recEl.ValueKind == JsonValueKind.Array
      ? recEl.GetRawText()
      : null;

    await getPool().Query(
      $"INSERT INTO \"{table}\" (\"id\", \"name\", \"query\", \"format\", \"schedule\", \"recipients\")\n" +
      "         VALUES ($1, $2, $3, $4, $5, $6)",
      id,
      name,
      queryJson,
      fmt,
      sched,
      recipientsJson);
    return id;
  }

  public async Task CancelSchedule(string scheduleId)
  {
    await EnsureSchedulesTableAsync();
    var table = SchedulesTable;
    await getPool().Query($"DELETE FROM \"{table}\" WHERE \"id\" = $1", scheduleId);
  }

  private static JsonElement ParseJsonColumn(JsonNode? node, string fallbackJson)
  {
    if (node is null) return JsonSerializer.Deserialize<JsonElement>(fallbackJson);
    if (node.GetValueKind() == JsonValueKind.String)
    {
      try { return JsonSerializer.Deserialize<JsonElement>(node.GetValue<string>()); }
      catch (JsonException) { return JsonSerializer.Deserialize<JsonElement>(fallbackJson); }
    }
    return JsonSerializer.SerializeToElement(node);
  }

  private static string[] ParseStringArrayColumn(JsonNode? node)
  {
    var el = ParseJsonColumn(node, "[]");
    if (el.ValueKind != JsonValueKind.Array) return [];
    return el.EnumerateArray().Where(e => e.ValueKind == JsonValueKind.String).Select(e => e.GetString()!).ToArray();
  }

  private static string? ToIsoOrNull(JsonNode? node)
  {
    if (node is null) return null;
    return node.GetValueKind() == JsonValueKind.String ? node.GetValue<string>() : node.ToString();
  }

  public async Task<StoredReportSchedule[]> ListSchedules()
  {
    await EnsureSchedulesTableAsync();
    var table = SchedulesTable;
    var res = await getPool().Query(
      $"SELECT \"id\", \"name\", \"query\", \"format\", \"schedule\", \"recipients\", \"created_at\", \"last_run_at\"\n" +
      $"       FROM \"{table}\" ORDER BY \"created_at\" ASC");

    var list = new List<StoredReportSchedule>();
    foreach (var item in res.Rows)
    {
      if (item is not JsonObject row) continue;
      list.Add(new StoredReportSchedule(
        Id: row["id"]?.ToString() ?? "",
        Name: row["name"]?.ToString() ?? "",
        Query: ParseJsonColumn(row["query"], "{\"table\":\"\",\"measures\":[]}"),
        Format: row["format"]?.ToString() ?? "csv",
        Schedule: row["schedule"]?.ToString() ?? "",
        Recipients: ParseStringArrayColumn(row["recipients"]),
        CreatedAt: ToIsoOrNull(row["created_at"]),
        LastRunAt: ToIsoOrNull(row["last_run_at"])));
    }
    return list.ToArray();
  }

  public async Task<RunDueReportsResult> RunDueReports(
    Func<ReportDelivery, Task> deliver,
    RunDueReportsOptions? options = null)
  {
    var now = options?.Now ?? clock.GetUtcNow();
    var isDue = options?.IsDue ?? IsScheduleDue;
    var table = SchedulesTable;
    var schedules = await ListSchedules();

    var delivered = new List<string>();
    var skipped = new List<string>();
    var failed = new List<FailedReportDelivery>();

    foreach (var schedule in schedules)
    {
      if (!isDue(schedule, now))
      {
        skipped.Add(schedule.Id);
        continue;
      }

      try
      {
        var data = await Export(schedule.Query, JsonSerializer.SerializeToElement(schedule.Format));
        await deliver(new ReportDelivery(schedule, data, schedule.Recipients, schedule.Format));
        await getPool().Query(
          $"UPDATE \"{table}\" SET \"last_run_at\" = $1 WHERE \"id\" = $2",
          WireFormat.Iso(now),
          schedule.Id);
        delivered.Add(schedule.Id);
      }
      catch (Exception ex)
      {
        failed.Add(new FailedReportDelivery(schedule.Id, ex.Message));
      }
    }

    return new RunDueReportsResult(delivered.ToArray(), skipped.ToArray(), failed.ToArray());
  }
}

#endregion

#region Database Workflow (@molecule/api-workflow-database)

public sealed class WorkflowTransitionContext
{
  public required string InstanceId { get; init; }
  public required string WorkflowId { get; init; }
  public required string Action { get; init; }
  public required string FromState { get; init; }
  public required string ToState { get; init; }
  public required JsonObject Data { get; set; }
  public required JsonElement Workflow { get; init; }
}

public delegate Task<bool> WorkflowGuardDelegate(WorkflowTransitionContext context);

public delegate Task WorkflowActionDelegate(WorkflowTransitionContext context);

public sealed class WorkflowGuardRejectedException : Exception
{
  public string InstanceId { get; }
  public string Action { get; }
  public string Guard { get; }

  public WorkflowGuardRejectedException(string instanceId, string action, string guard, ITranslator? translator = null)
    : base(FormatMessage(instanceId, action, guard, translator))
  {
    InstanceId = instanceId;
    Action = action;
    Guard = guard;
  }

  private static string FormatMessage(string instanceId, string action, string guard, ITranslator? translator)
  {
    var values = new Dictionary<string, string>(StringComparer.Ordinal)
    {
      ["action"] = action,
      ["instanceId"] = instanceId,
      ["guard"] = guard,
    };
    var fallback = $"Transition '{action}' on instance '{instanceId}' was blocked by guard '{guard}'";
    return translator?.T("workflow.error.guardRejected", values, fallback) ?? fallback;
  }
}

public sealed class DatabaseWorkflowProvider : IWorkflowProvider
{
  private readonly IDataStore store;
  private readonly TimeProvider clock;
  private readonly ITranslator? translator;
  private readonly Lock gate = new();
  private readonly Dictionary<string, WorkflowGuardDelegate> guards = new(StringComparer.Ordinal);
  private readonly Dictionary<string, WorkflowActionDelegate> actions = new(StringComparer.Ordinal);
  private readonly Dictionary<string, WorkflowActionDelegate> hooks = new(StringComparer.Ordinal);

  public string Name => "database";

  public DatabaseWorkflowProvider(IDataStore store, TimeProvider? clock = null, ITranslator? translator = null)
  {
    this.store = store;
    this.clock = clock ?? TimeProvider.System;
    this.translator = translator;
  }

  public void RegisterGuard(string key, WorkflowGuardDelegate fn) { lock (gate) guards[key] = fn; }
  public void RegisterAction(string key, WorkflowActionDelegate fn) { lock (gate) actions[key] = fn; }
  public void RegisterHook(string key, WorkflowActionDelegate fn) { lock (gate) hooks[key] = fn; }
  public WorkflowGuardDelegate? GetGuard(string key) { lock (gate) return guards.GetValueOrDefault(key); }
  public WorkflowActionDelegate? GetAction(string key) { lock (gate) return actions.GetValueOrDefault(key); }
  public WorkflowActionDelegate? GetHook(string key) { lock (gate) return hooks.GetValueOrDefault(key); }
  public bool HasGuard(string key) { lock (gate) return guards.ContainsKey(key); }
  public bool HasAction(string key) { lock (gate) return actions.ContainsKey(key); }
  public bool HasHook(string key) { lock (gate) return hooks.ContainsKey(key); }
  public void ClearWorkflowHandlers() { lock (gate) { guards.Clear(); actions.Clear(); hooks.Clear(); } }

  private string Translate(string key, Dictionary<string, string> values, string fallback) =>
    translator?.T(key, values, fallback) ?? fallback;

  private static JsonObject ParseMaybeJsonObject(JsonNode? node)
  {
    if (node is null) return new JsonObject();
    if (node is JsonObject obj) return obj.DeepClone().AsObject();
    if (node.GetValueKind() == JsonValueKind.String)
      return JsonNode.Parse(node.GetValue<string>()) as JsonObject ?? new JsonObject();
    return new JsonObject();
  }

  private static JsonObject ToWorkflow(JsonObject row) => new()
  {
    ["id"] = row["id"]?.ToString() ?? "",
    ["name"] = row["name"]?.ToString() ?? "",
    ["initialState"] = row["initialState"]?.ToString() ?? "",
    ["states"] = ParseMaybeJsonObject(row["states"]),
    ["createdAt"] = row["createdAt"]?.ToString() ?? "",
    ["updatedAt"] = row["updatedAt"]?.ToString() ?? "",
  };

  private static JsonObject ToWorkflowInstance(JsonObject row) => new()
  {
    ["id"] = row["id"]?.ToString() ?? "",
    ["workflowId"] = row["workflowId"]?.ToString() ?? "",
    ["state"] = row["state"]?.ToString() ?? "",
    ["data"] = ParseMaybeJsonObject(row["data"]),
    ["createdAt"] = row["createdAt"]?.ToString() ?? "",
    ["updatedAt"] = row["updatedAt"]?.ToString() ?? "",
  };

  private static JsonObject ToWorkflowEvent(JsonObject row)
  {
    var evt = new JsonObject
    {
      ["id"] = row["id"]?.ToString() ?? "",
      ["instanceId"] = row["instanceId"]?.ToString() ?? "",
      ["action"] = row["action"]?.ToString() ?? "",
      ["fromState"] = row["fromState"]?.ToString() ?? "",
      ["toState"] = row["toState"]?.ToString() ?? "",
      ["createdAt"] = row["createdAt"]?.ToString() ?? "",
    };
    if (row.TryGetPropertyValue("data", out var dataNode) && dataNode is not null)
    {
      try
      {
        if (dataNode is JsonObject dataObj) evt["data"] = dataObj.DeepClone();
        else if (dataNode.GetValueKind() == JsonValueKind.String && dataNode.GetValue<string>() is { Length: > 0 } raw)
        {
          if (JsonNode.Parse(raw) is JsonObject parsed) evt["data"] = parsed;
        }
      }
      catch (JsonException) { }
    }
    return evt;
  }

  private WorkflowActionDelegate? ResolveAction(string? key)
  {
    if (string.IsNullOrEmpty(key)) return null;
    var fn = GetAction(key);
    if (fn == null)
    {
      throw new InvalidOperationException(Translate(
        "workflow.error.actionNotRegistered",
        new Dictionary<string, string> { ["key"] = key },
        $"Action handler '{key}' is referenced by this transition but no handler is registered. Register it with registerAction('{key}', fn)."));
    }
    return fn;
  }

  private WorkflowActionDelegate? ResolveHook(string kind, string? key)
  {
    if (string.IsNullOrEmpty(key)) return null;
    var fn = GetHook(key);
    if (fn == null)
    {
      throw new InvalidOperationException(Translate(
        "workflow.error.hookNotRegistered",
        new Dictionary<string, string> { ["kind"] = kind, ["key"] = key },
        $"{kind} hook '{key}' is referenced by this state but no handler is registered. Register it with registerHook('{key}', fn)."));
    }
    return fn;
  }

  public async Task<JsonElement> CreateWorkflow(JsonElement definition)
  {
    var name = definition.GetProperty("name").GetString()!;
    var initialState = definition.GetProperty("initialState").GetString()!;
    var statesJson = definition.GetProperty("states").GetRawText();

    var result = await store.Create("workflows", new JsonObject
    {
      ["name"] = name,
      ["initialState"] = initialState,
      ["states"] = statesJson,
    });
    return JsonSerializer.SerializeToElement(ToWorkflow(result.Data!));
  }

  public async Task<JsonElement?> GetWorkflow(string workflowId)
  {
    var row = await store.FindById("workflows", workflowId);
    return row is null ? null : JsonSerializer.SerializeToElement(ToWorkflow(row));
  }

  public async Task<JsonElement[]> ListWorkflows()
  {
    var rows = await store.FindMany("workflows", JsonSerializer.SerializeToElement(new
    {
      orderBy = new[] { new { field = "createdAt", direction = "desc" } },
    }));
    return rows.OfType<JsonObject>().Select(r => JsonSerializer.SerializeToElement(ToWorkflow(r))).ToArray();
  }

  public async Task<JsonElement> StartInstance(string workflowId, JsonElement? data = null)
  {
    var workflowRow = await store.FindById("workflows", workflowId);
    if (workflowRow is null)
    {
      throw new InvalidOperationException(Translate(
        "workflow.error.workflowNotFound",
        new Dictionary<string, string> { ["workflowId"] = workflowId },
        $"Workflow '{workflowId}' not found"));
    }

    var dataJson = data is { ValueKind: not (JsonValueKind.Undefined or JsonValueKind.Null) } d
      ? d.GetRawText()
      : "{}";

    var result = await store.Create("workflow_instances", new JsonObject
    {
      ["workflowId"] = workflowId,
      ["state"] = workflowRow["initialState"]!.ToString(),
      ["data"] = dataJson,
    });
    return JsonSerializer.SerializeToElement(ToWorkflowInstance(result.Data!));
  }

  public async Task<JsonElement?> GetInstance(string instanceId)
  {
    var row = await store.FindById("workflow_instances", instanceId);
    return row is null ? null : JsonSerializer.SerializeToElement(ToWorkflowInstance(row));
  }

  public async Task<JsonElement> Transition(string instanceId, string action, JsonElement? data = null)
  {
    var instanceRow = await store.FindById("workflow_instances", instanceId);
    if (instanceRow is null)
    {
      throw new InvalidOperationException(Translate(
        "workflow.error.instanceNotFound",
        new Dictionary<string, string> { ["instanceId"] = instanceId },
        $"Workflow instance '{instanceId}' not found"));
    }

    var workflowId = instanceRow["workflowId"]!.ToString();
    var workflowRow = await store.FindById("workflows", workflowId);
    if (workflowRow is null)
    {
      throw new InvalidOperationException(Translate(
        "workflow.error.workflowNotFound",
        new Dictionary<string, string> { ["workflowId"] = workflowId },
        $"Workflow '{workflowId}' not found"));
    }

    var states = ParseMaybeJsonObject(workflowRow["states"]);
    var fromState = instanceRow["state"]!.ToString();
    if (states[fromState] is not JsonObject currentState)
    {
      throw new InvalidOperationException(Translate(
        "workflow.error.invalidState",
        new Dictionary<string, string> { ["state"] = fromState },
        $"State '{fromState}' not found in workflow definition"));
    }

    var transitions = currentState["transitions"] as JsonObject;
    if (transitions?[action] is not JsonObject transitionDef)
    {
      throw new InvalidOperationException(Translate(
        "workflow.error.invalidAction",
        new Dictionary<string, string> { ["action"] = action, ["state"] = fromState },
        $"Action '{action}' is not available from state '{fromState}'"));
    }

    var toState = transitionDef["target"]!.GetValue<string>();
    var mergedData = ParseMaybeJsonObject(instanceRow["data"]);
    if (data is { ValueKind: JsonValueKind.Object } incoming)
    {
      foreach (var prop in incoming.EnumerateObject())
        mergedData[prop.Name] = JsonNode.Parse(prop.Value.GetRawText());
    }

    var context = new WorkflowTransitionContext
    {
      InstanceId = instanceId,
      WorkflowId = workflowId,
      Action = action,
      FromState = fromState,
      ToState = toState,
      Data = mergedData,
      Workflow = JsonSerializer.SerializeToElement(ToWorkflow(workflowRow)),
    };

    var guardKey = transitionDef["guard"]?.GetValueKind() == JsonValueKind.String ? transitionDef["guard"]!.GetValue<string>() : null;
    if (!string.IsNullOrEmpty(guardKey))
    {
      var guardFn = GetGuard(guardKey);
      if (guardFn == null)
      {
        throw new InvalidOperationException(Translate(
          "workflow.error.guardNotRegistered",
          new Dictionary<string, string> { ["guard"] = guardKey },
          $"Guard '{guardKey}' is referenced by this transition but no handler is registered. Register it with registerGuard('{guardKey}', fn)."));
      }
      if (!await guardFn(context))
        throw new WorkflowGuardRejectedException(instanceId, action, guardKey, translator);
    }

    var targetState = states[toState] as JsonObject;
    var onExitKey = currentState["onExit"]?.GetValueKind() == JsonValueKind.String ? currentState["onExit"]!.GetValue<string>() : null;
    var actionKey = transitionDef["action"]?.GetValueKind() == JsonValueKind.String ? transitionDef["action"]!.GetValue<string>() : null;
    var onEnterKey = targetState?["onEnter"]?.GetValueKind() == JsonValueKind.String ? targetState["onEnter"]!.GetValue<string>() : null;

    var onExitFn = ResolveHook("onExit", onExitKey);
    var actionFn = ResolveAction(actionKey);
    var onEnterFn = ResolveHook("onEnter", onEnterKey);

    if (onExitFn != null) await onExitFn(context);
    if (actionFn != null) await actionFn(context);
    if (onEnterFn != null) await onEnterFn(context);

    var now = WireFormat.Iso(clock.GetUtcNow());

    await store.UpdateById("workflow_instances", instanceId, new JsonObject
    {
      ["state"] = toState,
      ["data"] = context.Data.ToJsonString(WireFormat.Compact),
      ["updatedAt"] = now,
    });

    await store.Create("workflow_events", new JsonObject
    {
      ["instanceId"] = instanceId,
      ["action"] = action,
      ["fromState"] = fromState,
      ["toState"] = toState,
      ["data"] = data is { ValueKind: not (JsonValueKind.Undefined or JsonValueKind.Null) } dVal ? dVal.GetRawText() : null,
    });

    var updated = new JsonObject
    {
      ["id"] = instanceRow["id"]!.ToString(),
      ["workflowId"] = workflowId,
      ["state"] = toState,
      ["data"] = context.Data.DeepClone(),
      ["createdAt"] = instanceRow["createdAt"]?.ToString() ?? "",
      ["updatedAt"] = now,
    };
    return JsonSerializer.SerializeToElement(updated);
  }

  public async Task<string> GetState(string instanceId)
  {
    var row = await store.FindById("workflow_instances", instanceId);
    if (row is null)
    {
      throw new InvalidOperationException(Translate(
        "workflow.error.instanceNotFound",
        new Dictionary<string, string> { ["instanceId"] = instanceId },
        $"Workflow instance '{instanceId}' not found"));
    }
    return row["state"]!.ToString();
  }

  public async Task<JsonElement[]> GetHistory(string instanceId)
  {
    var rows = await store.FindMany("workflow_events", JsonSerializer.SerializeToElement(new
    {
      where = new[] { new { field = "instanceId", @operator = "=", value = instanceId } },
      orderBy = new[] { new { field = "createdAt", direction = "asc" } },
    }));
    return rows.OfType<JsonObject>().Select(r => JsonSerializer.SerializeToElement(ToWorkflowEvent(r))).ToArray();
  }

  public async Task<string[]> GetAvailableActions(string instanceId)
  {
    var instanceRow = await store.FindById("workflow_instances", instanceId);
    if (instanceRow is null)
    {
      throw new InvalidOperationException(Translate(
        "workflow.error.instanceNotFound",
        new Dictionary<string, string> { ["instanceId"] = instanceId },
        $"Workflow instance '{instanceId}' not found"));
    }

    var workflowId = instanceRow["workflowId"]!.ToString();
    var workflowRow = await store.FindById("workflows", workflowId);
    if (workflowRow is null)
    {
      throw new InvalidOperationException(Translate(
        "workflow.error.workflowNotFound",
        new Dictionary<string, string> { ["workflowId"] = workflowId },
        $"Workflow '{workflowId}' not found"));
    }

    var states = ParseMaybeJsonObject(workflowRow["states"]);
    if (states[instanceRow["state"]!.ToString()] is not JsonObject currentState ||
        currentState["transitions"] is not JsonObject transitions)
    {
      return [];
    }

    return transitions.Select(p => p.Key).ToArray();
  }
}

#endregion

#region Casbin Permissions (@molecule/api-permissions-casbin)

public interface ICasbinPolicyStore
{
  IReadOnlyList<string[]> Policies { get; }
  IReadOnlyList<string[]> GroupingPolicies { get; }
  void AddPolicy(params string[] rule);
  void AddGroupingPolicy(params string[] rule);
}

public interface ICasbinPolicyAdapter
{
  Task LoadPolicy(ICasbinPolicyStore store);
  Task SavePolicy(ICasbinPolicyStore store);
}

public sealed record CasbinPermissionsOptions(
  string? ModelPath = null,
  string? ModelText = null,
  string? PolicyPath = null,
  ICasbinPolicyAdapter? Adapter = null);

public sealed class CasbinPermissionsProvider : IPermissionsProvider
{
  private const string DefaultModel = """
    [request_definition]
    r = sub, act, obj

    [policy_definition]
    p = sub, act, obj

    [role_definition]
    g = _, _

    [policy_effect]
    e = some(where (p.eft == allow))

    [matchers]
    m = g(r.sub, p.sub) && r.obj == p.obj && r.act == p.act
    """;

  private sealed record RoleRecord(string Id, string Name, string? Description, List<JsonElement> Permissions, string? Scope = null)
  {
    public JsonElement Snapshot()
    {
      var obj = new JsonObject
      {
        ["id"] = Id,
        ["name"] = Name,
        ["permissions"] = JsonSerializer.SerializeToNode(Permissions.Select(CopyPermission).ToArray()),
      };
      if (Description != null) obj["description"] = Description;
      if (Scope != null) obj["scope"] = Scope;
      return JsonSerializer.SerializeToElement(obj);
    }
  }

  private sealed class PolicyEngine : ICasbinPolicyStore
  {
    public string[] RequestFields { get; }
    public string[] PolicyFields { get; }
    public string Effect { get; }
    public string Matcher { get; }
    private readonly List<string[]> policies = [];
    private readonly List<string[]> groupings = [];

    public IReadOnlyList<string[]> Policies => policies;
    public IReadOnlyList<string[]> GroupingPolicies => groupings;

    private PolicyEngine(string[] requestFields, string[] policyFields, string effect, string matcher)
    {
      RequestFields = requestFields;
      PolicyFields = policyFields;
      Effect = effect;
      Matcher = matcher;
    }

    public static PolicyEngine ParseModel(string modelText)
    {
      string? section = null;
      string? rDef = null, pDef = null, eDef = null, mDef = null;

      foreach (var rawLine in modelText.Split('\n'))
      {
        var line = rawLine.Trim();
        var hashIdx = line.IndexOf('#');
        if (hashIdx >= 0) line = line[..hashIdx].Trim();
        if (line.Length == 0) continue;

        if (line.StartsWith('[') && line.EndsWith(']'))
        {
          section = line[1..^1].Trim();
          continue;
        }

        var eqIdx = line.IndexOf('=');
        if (eqIdx <= 0) continue;
        var key = line[..eqIdx].Trim();
        var val = line[(eqIdx + 1)..].Trim();

        switch (section)
        {
          case "request_definition" when key == "r": rDef = val; break;
          case "policy_definition" when key == "p": pDef = val; break;
          case "policy_effect" when key == "e": eDef = val; break;
          case "matchers" when key == "m": mDef = val; break;
        }
      }

      if (rDef == null || pDef == null || eDef == null || mDef == null)
        throw new InvalidOperationException("Invalid Casbin model definition.");

      var rFields = rDef.Split(',', StringSplitOptions.RemoveEmptyEntries).Select(s => s.Trim()).ToArray();
      var pFields = pDef.Split(',', StringSplitOptions.RemoveEmptyEntries).Select(s => s.Trim()).ToArray();
      return new PolicyEngine(rFields, pFields, eDef, mDef);
    }

    public void LoadCsvFile(string path)
    {
      var text = File.ReadAllText(path, Encoding.UTF8);
      foreach (var rawLine in text.Split('\n'))
      {
        var line = rawLine.Trim();
        if (line.Length == 0 || line.StartsWith('#')) continue;
        var tokens = ParseCsvLine(line);
        if (tokens.Count < 2) continue;
        var kind = tokens[0].Trim();
        var args = tokens.Skip(1).Select(t => t.Trim()).ToArray();
        if (kind == "p") AddPolicy(args);
        else if (kind == "g") AddGroupingPolicy(args);
      }
    }

    private static List<string> ParseCsvLine(string line)
    {
      var result = new List<string>();
      var sb = new StringBuilder();
      var inQuotes = false;
      for (int i = 0; i < line.Length; i++)
      {
        var c = line[i];
        if (inQuotes)
        {
          if (c == '"')
          {
            if (i + 1 < line.Length && line[i + 1] == '"') { sb.Append('"'); i++; }
            else inQuotes = false;
          }
          else sb.Append(c);
        }
        else if (c == '"') inQuotes = true;
        else if (c == ',') { result.Add(sb.ToString()); sb.Clear(); }
        else sb.Append(c);
      }
      result.Add(sb.ToString());
      return result;
    }

    public bool HasPolicy(params string[] rule) => policies.Any(p => p.SequenceEqual(rule));

    public void AddPolicy(params string[] rule)
    {
      if (!HasPolicy(rule)) policies.Add([.. rule]);
    }

    public void RemovePolicy(params string[] rule) => policies.RemoveAll(p => p.SequenceEqual(rule));

    public void RemoveFilteredPolicy(int fieldIndex, string value) =>
      policies.RemoveAll(p => fieldIndex < p.Length && p[fieldIndex] == value);

    public List<string[]> GetFilteredPolicy(int fieldIndex, string value) =>
      policies.Where(p => fieldIndex < p.Length && p[fieldIndex] == value).ToList();

    public void AddGroupingPolicy(params string[] rule)
    {
      if (!groupings.Any(g => g.SequenceEqual(rule))) groupings.Add([.. rule]);
    }

    public void RemoveGroupingPolicy(params string[] rule) => groupings.RemoveAll(g => g.SequenceEqual(rule));

    public void RemoveFilteredGroupingPolicy(int fieldIndex, string value) =>
      groupings.RemoveAll(g => fieldIndex < g.Length && g[fieldIndex] == value);

    public string[] GetRolesForUser(string subject) =>
      groupings.Where(g => g.Length >= 2 && g[0] == subject).Select(g => g[1]).ToArray();

    private bool HasRole(string user, string role)
    {
      if (user == role) return true;
      var visited = new HashSet<string>(StringComparer.Ordinal) { user };
      var queue = new Queue<string>();
      queue.Enqueue(user);
      while (queue.Count > 0)
      {
        var current = queue.Dequeue();
        foreach (var g in groupings)
        {
          if (g.Length < 2 || g[0] != current) continue;
          if (g[1] == role) return true;
          if (visited.Add(g[1])) queue.Enqueue(g[1]);
        }
      }
      return false;
    }

    public bool Enforce(string subject, string action, string resource)
    {
      var req = new Dictionary<string, string>(StringComparer.Ordinal);
      var reqArgs = new[] { subject, action, resource };
      for (int i = 0; i < Math.Min(RequestFields.Length, reqArgs.Length); i++)
        req[RequestFields[i]] = reqArgs[i];

      var hasAllow = false;
      var hasDeny = false;

      if (policies.Count == 0)
      {
        var emptyPolicy = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var pf in PolicyFields) emptyPolicy[pf] = "";
        if (EvaluateMatcher(req, emptyPolicy)) hasAllow = true;
      }

      foreach (var policy in policies)
      {
        var pol = new Dictionary<string, string>(StringComparer.Ordinal);
        for (int i = 0; i < PolicyFields.Length; i++)
          pol[PolicyFields[i]] = i < policy.Length ? policy[i] : "";
        if (!pol.ContainsKey("eft")) pol["eft"] = "allow";

        if (EvaluateMatcher(req, pol))
        {
          if (pol["eft"] == "deny") hasDeny = true;
          else hasAllow = true;
        }
      }

      if (Effect.Contains("p.eft == deny", StringComparison.Ordinal))
      {
        if (Effect.Contains("p.eft == allow", StringComparison.Ordinal))
          return hasAllow && !hasDeny;
        return !hasDeny;
      }
      return hasAllow;
    }

    private bool EvaluateMatcher(Dictionary<string, string> r, Dictionary<string, string> p)
    {
      var parser = new MatcherParser(Matcher, r, p, HasRole);
      return parser.Evaluate();
    }

    private sealed class MatcherParser(
      string text,
      Dictionary<string, string> r,
      Dictionary<string, string> p,
      Func<string, string, bool> hasRole)
    {
      private int pos;

      private char Peek => pos < text.Length ? text[pos] : '\0';
      private void SkipWs() { while (char.IsWhiteSpace(Peek)) pos++; }

      private bool Match(string op)
      {
        SkipWs();
        if (text.AsSpan(pos).StartsWith(op, StringComparison.Ordinal))
        {
          pos += op.Length;
          return true;
        }
        return false;
      }

      public bool Evaluate() => ParseOr();

      private bool ParseOr()
      {
        var left = ParseAnd();
        while (Match("||"))
        {
          var right = ParseAnd();
          left = left || right;
        }
        return left;
      }

      private bool ParseAnd()
      {
        var left = ParseUnary();
        while (Match("&&"))
        {
          var right = ParseUnary();
          left = left && right;
        }
        return left;
      }

      private bool ParseUnary()
      {
        SkipWs();
        if (Peek == '!' && (pos + 1 >= text.Length || text[pos + 1] != '='))
        {
          pos++;
          return !ParseUnary();
        }
        if (Peek == '(')
        {
          pos++;
          var val = ParseOr();
          Match(")");
          return val;
        }
        return ParseComparison();
      }

      private bool ParseComparison()
      {
        SkipWs();
        var left = ParseAtom(out var isBool, out var boolVal);
        SkipWs();
        if (Match("=="))
        {
          var right = ParseAtom(out _, out _);
          return string.Equals(left, right, StringComparison.Ordinal);
        }
        if (Match("!="))
        {
          var right = ParseAtom(out _, out _);
          return !string.Equals(left, right, StringComparison.Ordinal);
        }
        return isBool ? boolVal : !string.IsNullOrEmpty(left);
      }

      private string ParseAtom(out bool isBool, out bool boolVal)
      {
        SkipWs();
        isBool = false;
        boolVal = false;

        if (Peek is '"' or '\'')
        {
          var quote = text[pos++];
          var sb = new StringBuilder();
          while (pos < text.Length && text[pos] != quote)
          {
            if (text[pos] == '\\' && pos + 1 < text.Length) pos++;
            sb.Append(text[pos++]);
          }
          if (pos < text.Length) pos++;
          return sb.ToString();
        }

        var start = pos;
        while (pos < text.Length && (char.IsLetterOrDigit(text[pos]) || text[pos] is '_' or '.')) pos++;
        var ident = text[start..pos];

        SkipWs();
        if (Peek == '(')
        {
          pos++;
          var args = new List<string>();
          SkipWs();
          if (Peek != ')')
          {
            while (true)
            {
              args.Add(ParseAtom(out _, out _));
              SkipWs();
              if (Peek == ',') { pos++; continue; }
              break;
            }
          }
          if (Peek == ')') pos++;
          isBool = true;
          boolVal = EvalFunc(ident, args);
          return boolVal ? "true" : "false";
        }

        if (ident == "true") { isBool = true; boolVal = true; return "true"; }
        if (ident == "false") { isBool = true; boolVal = false; return "false"; }
        if (ident.StartsWith("r.", StringComparison.Ordinal)) return r.GetValueOrDefault(ident[2..], "");
        if (ident.StartsWith("p.", StringComparison.Ordinal)) return p.GetValueOrDefault(ident[2..], "");
        return ident;
      }

      private bool EvalFunc(string name, List<string> args)
      {
        if (name == "g" && args.Count >= 2) return hasRole(args[0], args[1]);
        if (name == "keyMatch" && args.Count >= 2)
        {
          var idx = args[1].IndexOf('*');
          if (idx == -1) return args[0] == args[1];
          return args[0].Length > idx ? args[0][..idx] == args[1][..idx] : args[0] == args[1][..idx];
        }
        if (name == "keyMatch2" && args.Count >= 2)
        {
          var pattern = Regex.Replace(args[1].Replace("/*", "/.*", StringComparison.Ordinal), @":[^/]+", "[^/]+");
          return Regex.IsMatch(args[0], $"\\A{pattern}\\z");
        }
        if (name == "regexMatch" && args.Count >= 2)
        {
          return Regex.IsMatch(args[0], args[1]);
        }
        return false;
      }
    }
  }

  private readonly CasbinPermissionsOptions options;
  private readonly SemaphoreSlim initGate = new(1, 1);
  private readonly Lock gate = new();
  private readonly Dictionary<string, RoleRecord> roles = new(StringComparer.Ordinal);
  private PolicyEngine? engine;
  private int roleIdCounter;

  public CasbinPermissionsProvider(CasbinPermissionsOptions? options = null)
  {
    this.options = options ?? new CasbinPermissionsOptions();
  }

  private async Task<PolicyEngine> GetEngineAsync()
  {
    if (engine != null) return engine;
    await initGate.WaitAsync();
    try
    {
      if (engine != null) return engine;
      string modelText;
      if (options.ModelText != null) modelText = options.ModelText;
      else if (!string.IsNullOrEmpty(options.ModelPath)) modelText = await File.ReadAllTextAsync(options.ModelPath, Encoding.UTF8);
      else modelText = DefaultModel;

      var created = PolicyEngine.ParseModel(modelText);
      if (options.Adapter != null)
        await options.Adapter.LoadPolicy(created);
      else if (!string.IsNullOrEmpty(options.PolicyPath))
        created.LoadCsvFile(options.PolicyPath);

      engine = created;
      return created;
    }
    finally
    {
      initGate.Release();
    }
  }

  private static void AssertNoScope(string? scope)
  {
    if (scope != null)
      throw new InvalidOperationException("Casbin cannot enforce assignment scopes with this model. Use the custom permissions provider.");
  }

  private static void AssertNoAbacConditions(JsonElement perm)
  {
    if (perm.TryGetProperty("conditions", out var cond) &&
        cond.ValueKind == JsonValueKind.Object &&
        cond.EnumerateObject().Any())
    {
      var action = perm.TryGetProperty("action", out var a) ? a.GetString() : "";
      var resource = perm.TryGetProperty("resource", out var r) ? r.GetString() : "";
      throw new InvalidOperationException(
        $"The casbin permissions bond is RBAC-only and does not enforce ABAC conditions on '{action}'/'{resource}'; " +
        "registering it would grant the permission unconditionally. Use @molecule/api-permissions-custom for conditional permissions.");
    }
  }

  private static JsonElement CopyPermission(JsonElement permission) => permission.Clone();

  private static JsonElement EnsurePermissionId(JsonElement permission)
  {
    if (permission.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.String && !string.IsNullOrEmpty(idEl.GetString()))
      return permission.Clone();

    var obj = JsonSerializer.SerializeToNode(permission)!.AsObject();
    obj["id"] = $"perm-{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}-{RandomNumberGenerator.GetString("abcdefghijklmnopqrstuvwxyz0123456789", 6)}";
    return JsonSerializer.SerializeToElement(obj);
  }

  private RoleRecord? FindRoleByNameLocked(string name) => roles.Values.FirstOrDefault(r => r.Name == name);

  private async Task PersistIfAdapterAsync(PolicyEngine eng)
  {
    if (options.Adapter != null) await options.Adapter.SavePolicy(eng);
  }

  public async Task<bool> Can(string subject, string action, string resource, JsonElement? context = null)
  {
    var eng = await GetEngineAsync();
    lock (gate) return eng.Enforce(subject, action, resource);
  }

  public async Task Assign(string subject, string role, string? scope = null)
  {
    AssertNoScope(scope);
    var eng = await GetEngineAsync();
    lock (gate) eng.AddGroupingPolicy(subject, role);
    await PersistIfAdapterAsync(eng);
  }

  public async Task Revoke(string subject, string role, string? scope = null)
  {
    AssertNoScope(scope);
    var eng = await GetEngineAsync();
    lock (gate) eng.RemoveGroupingPolicy(subject, role);
    await PersistIfAdapterAsync(eng);
  }

  public async Task<JsonElement[]> GetRoles(string subject)
  {
    var eng = await GetEngineAsync();
    lock (gate)
    {
      var roleNames = eng.GetRolesForUser(subject);
      return roleNames.Select(name =>
      {
        var record = FindRoleByNameLocked(name);
        if (record != null) return record.Snapshot();
        return JsonSerializer.SerializeToElement(new { id = name, name, permissions = Array.Empty<object>() });
      }).ToArray();
    }
  }

  public async Task<JsonElement> CreateRole(JsonElement role)
  {
    var name = role.GetProperty("name").GetString()!;
    var description = role.TryGetProperty("description", out var descEl) && descEl.ValueKind == JsonValueKind.String
      ? descEl.GetString()
      : null;

    var permissions = role.GetProperty("permissions").EnumerateArray().Select(EnsurePermissionId).ToList();
    foreach (var perm in permissions) AssertNoAbacConditions(perm);

    var eng = await GetEngineAsync();
    RoleRecord record;
    lock (gate)
    {
      var seen = new HashSet<string>(StringComparer.Ordinal);
      foreach (var perm in permissions)
      {
        var action = perm.GetProperty("action").GetString()!;
        var resource = perm.GetProperty("resource").GetString()!;
        var key = $"{name}\0{action}\0{resource}";
        if (seen.Add(key) && !eng.HasPolicy(name, action, resource))
          eng.AddPolicy(name, action, resource);
      }

      var id = $"role-{++roleIdCounter}";
      record = new RoleRecord(id, name, description, permissions);
      roles[id] = record;
    }

    await PersistIfAdapterAsync(eng);
    return record.Snapshot();
  }

  public async Task DeleteRole(string roleId)
  {
    var eng = await GetEngineAsync();
    bool removed;
    lock (gate)
    {
      if (roles.TryGetValue(roleId, out var record))
      {
        eng.RemoveFilteredPolicy(0, record.Name);
        eng.RemoveFilteredGroupingPolicy(1, record.Name);
        roles.Remove(roleId);
        removed = true;
      }
      else
      {
        removed = false;
      }
    }
    if (removed) await PersistIfAdapterAsync(eng);
  }

  public async Task<JsonElement[]> GetPermissions(string role)
  {
    lock (gate)
    {
      var record = FindRoleByNameLocked(role);
      if (record != null) return record.Permissions.Select(CopyPermission).ToArray();
    }

    var eng = await GetEngineAsync();
    lock (gate)
    {
      var policies = eng.GetFilteredPolicy(0, role);
      return policies.Select((pol, idx) => JsonSerializer.SerializeToElement(new
      {
        id = $"policy-{idx}",
        action = pol.Length > 1 ? pol[1] : "",
        resource = pol.Length > 2 ? pol[2] : "",
      })).ToArray();
    }
  }

  public async Task AddPermission(string role, JsonElement permission)
  {
    AssertNoAbacConditions(permission);
    var eng = await GetEngineAsync();
    var action = permission.GetProperty("action").GetString()!;
    var resource = permission.GetProperty("resource").GetString()!;

    lock (gate)
    {
      eng.AddPolicy(role, action, resource);
      var record = FindRoleByNameLocked(role);
      record?.Permissions.Add(EnsurePermissionId(permission));
    }

    await PersistIfAdapterAsync(eng);
  }

  public async Task RemovePermission(string role, string permissionId)
  {
    var eng = await GetEngineAsync();
    bool changed = false;
    lock (gate)
    {
      var record = FindRoleByNameLocked(role);
      if (record != null)
      {
        var permIdx = record.Permissions.FindIndex(p => p.TryGetProperty("id", out var id) && id.GetString() == permissionId);
        if (permIdx >= 0)
        {
          var perm = record.Permissions[permIdx];
          eng.RemovePolicy(role, perm.GetProperty("action").GetString()!, perm.GetProperty("resource").GetString()!);
          record.Permissions.RemoveAt(permIdx);
          changed = true;
        }
      }
    }
    if (changed) await PersistIfAdapterAsync(eng);
  }
}

#endregion

#region CSV Import/Export (@molecule/api-import-export-csv)

public sealed record CsvProviderOptions(
  string Delimiter = ",",
  int DefaultBatchSize = 1000,
  int MaxExportRows = 50000,
  long MaxImportBytes = 50L * 1024 * 1024,
  int MaxImportRows = 250_000);

public sealed record CsvImportRuntimeOptions(
  int? BatchSize = null,
  bool SkipDuplicates = false,
  IReadOnlyDictionary<string, string>? Mapping = null,
  Func<JsonObject, bool>? ValidateRow = null,
  Action<int, int, int>? OnProgress = null);

public sealed class CsvImportExportProvider : IImportExportProvider
{
  private readonly IDataStore store;
  private readonly string delimiter;
  private readonly int defaultBatchSize;
  private readonly int maxExportRows;
  private readonly long maxImportBytes;
  private readonly int maxImportRows;
  private readonly Lock gate = new();
  private readonly Dictionary<string, JsonElement> jobs = new(StringComparer.Ordinal);

  public CsvImportExportProvider(IDataStore store, CsvProviderOptions? options = null)
  {
    this.store = store;
    delimiter = options?.Delimiter ?? ",";
    defaultBatchSize = options?.DefaultBatchSize ?? 1000;
    maxExportRows = options?.MaxExportRows ?? 50000;
    maxImportBytes = options?.MaxImportBytes ?? 50L * 1024 * 1024;
    maxImportRows = options?.MaxImportRows ?? 250_000;
  }

  public static List<Dictionary<string, string>> ParseCsv(string text, string delimiter = ",", int maxRows = int.MaxValue)
  {
    if (text.Length > 0 && text[0] == '\uFEFF') text = text[1..];
    var rows = ParseRows(text, delimiter, maxRows);
    if (rows.Count == 0) return [];

    var headers = rows[0];
    var result = new List<Dictionary<string, string>>(Math.Max(0, rows.Count - 1));
    for (int i = 1; i < rows.Count; i++)
    {
      var row = rows[i];
      var obj = new Dictionary<string, string>(StringComparer.Ordinal);
      for (int j = 0; j < headers.Count; j++)
        obj[headers[j]] = j < row.Count ? row[j] : "";
      result.Add(obj);
    }
    return result;
  }

  private static List<List<string>> ParseRows(string text, string delimiter, int maxRows)
  {
    var rows = new List<List<string>>();
    var currentRow = new List<string>();
    var currentField = new StringBuilder();
    var inQuotes = false;
    var delimChar = delimiter.Length > 0 ? delimiter[0] : ',';
    var i = 0;

    void Push(List<string> row)
    {
      if (!row.Any(f => f.Length > 0)) return;
      rows.Add(row);
      if ((long)rows.Count > (long)maxRows + 1L)
      {
        throw new InvalidOperationException(
          $"This CSV has more than {maxRows} rows, and was not read past that. " +
          "Pass a larger maxImportRows to the provider to import it.");
      }
    }

    while (i < text.Length)
    {
      var c = text[i];
      if (inQuotes)
      {
        if (c == '"')
        {
          if (i + 1 < text.Length && text[i + 1] == '"')
          {
            currentField.Append('"');
            i += 2;
            continue;
          }
          inQuotes = false;
          i++;
          continue;
        }
        currentField.Append(c);
        i++;
        continue;
      }

      if (c == '"')
      {
        inQuotes = true;
        i++;
        continue;
      }

      if (c == delimChar)
      {
        currentRow.Add(currentField.ToString());
        currentField.Clear();
        i++;
        continue;
      }

      if (c == '\r')
      {
        if (i + 1 < text.Length && text[i + 1] == '\n') i++;
        currentRow.Add(currentField.ToString());
        currentField.Clear();
        Push(currentRow);
        currentRow = [];
        i++;
        continue;
      }

      if (c == '\n')
      {
        currentRow.Add(currentField.ToString());
        currentField.Clear();
        Push(currentRow);
        currentRow = [];
        i++;
        continue;
      }

      currentField.Append(c);
      i++;
    }

    currentRow.Add(currentField.ToString());
    Push(currentRow);
    return rows;
  }

  public static string FormatCsv(IReadOnlyList<JsonObject> rows, string[]? columns = null, string delimiter = ",")
  {
    if (rows.Count == 0) return "";
    var headers = columns is { Length: > 0 } ? columns : rows[0].Select(p => p.Key).ToArray();
    var lines = new List<string>(rows.Count + 1)
    {
      string.Join(delimiter, headers.Select(h => DatabaseReportingProvider.EscapeCsvCell(JsonValue.Create(h), delimiter))),
    };
    foreach (var row in rows)
    {
      lines.Add(string.Join(delimiter, headers.Select(h =>
      {
        row.TryGetPropertyValue(h, out var val);
        return DatabaseReportingProvider.EscapeCsvCell(val, delimiter);
      })));
    }
    return string.Join("\n", lines);
  }

  public static string FormatExcel(IReadOnlyList<JsonObject> rows, string[]? columns = null) =>
    DatabaseReportingProvider.FormatXmlSpreadsheet(rows, "Sheet1", columns);

  private static bool IsDuplicateError(string message)
  {
    var lower = message.ToLowerInvariant();
    return lower.Contains("duplicate key", StringComparison.Ordinal) ||
      lower.Contains("unique constraint", StringComparison.Ordinal) ||
      lower.Contains("unique_violation", StringComparison.Ordinal) ||
      lower.Contains("already exists", StringComparison.Ordinal);
  }

  private static CsvImportRuntimeOptions ParseImportOptions(JsonElement? options)
  {
    if (options is not { ValueKind: JsonValueKind.Object } obj) return new CsvImportRuntimeOptions();
    int? batchSize = obj.TryGetProperty("batchSize", out var bEl) && bEl.ValueKind == JsonValueKind.Number ? bEl.GetInt32() : null;
    bool skipDuplicates = obj.TryGetProperty("skipDuplicates", out var sEl) && sEl.ValueKind == JsonValueKind.True;
    Dictionary<string, string>? mapping = null;
    if (obj.TryGetProperty("mapping", out var mEl) && mEl.ValueKind == JsonValueKind.Object)
    {
      mapping = new Dictionary<string, string>(StringComparer.Ordinal);
      foreach (var p in mEl.EnumerateObject())
        if (p.Value.ValueKind == JsonValueKind.String) mapping[p.Name] = p.Value.GetString()!;
    }
    return new CsvImportRuntimeOptions(batchSize, skipDuplicates, mapping);
  }

  private async Task<string> ReadStreamBoundedAsync(Stream stream)
  {
    var buffer = new byte[8192];
    using var ms = new MemoryStream();
    long total = 0;
    while (true)
    {
      var read = await stream.ReadAsync(buffer);
      if (read == 0) break;
      total += read;
      if (total > maxImportBytes)
      {
        throw new InvalidOperationException(
          $"This import is larger than {maxImportBytes} bytes, and was not read past that. " +
          "Pass a larger maxImportBytes to the provider to import it.");
      }
      ms.Write(buffer, 0, read);
    }
    return Encoding.UTF8.GetString(ms.ToArray());
  }

  private async Task<JsonElement> ProcessImportAsync(string table, List<JsonObject> rows, CsvImportRuntimeOptions opts, string jobId)
  {
    var batchSize = Math.Max(1, opts.BatchSize ?? defaultBatchSize);
    var totalRows = rows.Count;
    var importedRows = 0;
    var skippedRows = 0;
    var errors = new JsonArray();

    for (int i = 0; i < totalRows; i += batchSize)
    {
      var end = Math.Min(i + batchSize, totalRows);
      for (int j = i; j < end; j++)
      {
        var rowIndex = j + 1;
        var row = rows[j];
        if (opts.Mapping != null)
        {
          var mapped = new JsonObject();
          foreach (var (key, val) in row)
          {
            var destKey = opts.Mapping.TryGetValue(key, out var target) ? target : key;
            mapped[destKey] = val?.DeepClone();
          }
          row = mapped;
        }

        if (opts.ValidateRow != null && !opts.ValidateRow(row))
        {
          skippedRows++;
          continue;
        }

        try
        {
          await store.Create(table, row);
          importedRows++;
        }
        catch (Exception ex)
        {
          if (opts.SkipDuplicates && IsDuplicateError(ex.Message))
          {
            skippedRows++;
          }
          else
          {
            errors.Add(new JsonObject { ["row"] = rowIndex, ["message"] = ex.Message });
            skippedRows++;
          }
        }
      }

      if (opts.OnProgress != null && totalRows > 0)
      {
        var processed = Math.Min(i + batchSize, totalRows);
        var pct = (int)Math.Round((double)processed / totalRows * 100.0, MidpointRounding.AwayFromZero);
        opts.OnProgress(processed, totalRows, pct);
      }
    }

    var result = new JsonObject
    {
      ["jobId"] = jobId,
      ["totalRows"] = totalRows,
      ["importedRows"] = importedRows,
      ["skippedRows"] = skippedRows,
      ["errors"] = errors,
    };
    return JsonSerializer.SerializeToElement(result);
  }

  public Task<JsonElement> ImportCSV(string table, Stream data, JsonElement? options = null) =>
    ImportCsvAsync(table, data, ParseImportOptions(options));

  public async Task<JsonElement> ImportCsvAsync(string table, Stream data, CsvImportRuntimeOptions? options = null)
  {
    var jobId = Guid.NewGuid().ToString();
    lock (gate) jobs[jobId] = JsonSerializer.SerializeToElement(new { jobId, status = "processing" });

    try
    {
      var text = await ReadStreamBoundedAsync(data);
      var parsed = ParseCsv(text, delimiter, maxImportRows);
      var rows = new List<JsonObject>(parsed.Count);
      foreach (var dict in parsed)
      {
        var obj = new JsonObject();
        foreach (var (k, v) in dict) obj[k] = v;
        rows.Add(obj);
      }
      var result = await ProcessImportAsync(table, rows, options ?? new CsvImportRuntimeOptions(), jobId);
      lock (gate) jobs[jobId] = JsonSerializer.SerializeToElement(new { jobId, status = "completed", result });
      return result;
    }
    catch (Exception ex)
    {
      lock (gate) jobs[jobId] = JsonSerializer.SerializeToElement(new { jobId, status = "failed", error = ex.Message });
      throw;
    }
  }

  public Task<JsonElement> ImportJSON(string table, JsonElement[] data, JsonElement? options = null) =>
    ImportJsonAsync(table, data, ParseImportOptions(options));

  public async Task<JsonElement> ImportJsonAsync(string table, JsonElement[] data, CsvImportRuntimeOptions? options = null)
  {
    var jobId = Guid.NewGuid().ToString();
    lock (gate) jobs[jobId] = JsonSerializer.SerializeToElement(new { jobId, status = "processing" });

    try
    {
      var rows = new List<JsonObject>(data.Length);
      foreach (var item in data)
      {
        if (item.ValueKind == JsonValueKind.Object)
          rows.Add(JsonNode.Parse(item.GetRawText())!.AsObject());
        else
          rows.Add(new JsonObject { ["value"] = JsonNode.Parse(item.GetRawText()) });
      }
      var result = await ProcessImportAsync(table, rows, options ?? new CsvImportRuntimeOptions(), jobId);
      lock (gate) jobs[jobId] = JsonSerializer.SerializeToElement(new { jobId, status = "completed", result });
      return result;
    }
    catch (Exception ex)
    {
      lock (gate) jobs[jobId] = JsonSerializer.SerializeToElement(new { jobId, status = "failed", error = ex.Message });
      throw;
    }
  }

  private (JsonElement FindOptions, string[]? Columns) BuildFindOptions(JsonElement? query)
  {
    var opts = new JsonObject();
    string[]? columns = null;
    int limit = maxExportRows;

    if (query is { ValueKind: JsonValueKind.Object } q)
    {
      if (q.TryGetProperty("filters", out var filtersEl) && filtersEl.ValueKind == JsonValueKind.Array && filtersEl.GetArrayLength() > 0)
      {
        var where = new JsonArray();
        foreach (var f in filtersEl.EnumerateArray())
        {
          var op = f.GetProperty("operator").GetString() switch
          {
            "eq" => "=",
            "neq" => "!=",
            "gt" => ">",
            "gte" => ">=",
            "lt" => "<",
            "lte" => "<=",
            "in" => "in",
            "notIn" => "not_in",
            "like" => "like",
            _ => "=",
          };
          var cond = new JsonObject
          {
            ["field"] = f.GetProperty("field").GetString()!,
            ["operator"] = op,
            ["value"] = f.TryGetProperty("value", out var v) ? JsonNode.Parse(v.GetRawText()) : null,
          };
          where.Add(cond);
        }
        opts["where"] = where;
      }

      if (q.TryGetProperty("columns", out var colsEl) && colsEl.ValueKind == JsonValueKind.Array && colsEl.GetArrayLength() > 0)
      {
        columns = colsEl.EnumerateArray().Where(c => c.ValueKind == JsonValueKind.String).Select(c => c.GetString()!).ToArray();
        opts["select"] = JsonSerializer.SerializeToNode(columns);
      }

      if (q.TryGetProperty("orderBy", out var ordEl) && ordEl.ValueKind == JsonValueKind.Array && ordEl.GetArrayLength() > 0)
      {
        opts["orderBy"] = JsonNode.Parse(ordEl.GetRawText());
      }

      if (q.TryGetProperty("limit", out var limEl) && limEl.ValueKind == JsonValueKind.Number)
        limit = Math.Min(limEl.GetInt32(), maxExportRows);
    }

    opts["limit"] = limit;
    return (JsonSerializer.SerializeToElement(opts), columns);
  }

  public async Task<byte[]> ExportCSV(string table, JsonElement? query = null)
  {
    var (findOpts, columns) = BuildFindOptions(query);
    var rows = (await store.FindMany(table, findOpts)).OfType<JsonObject>().ToList();
    return Encoding.UTF8.GetBytes(FormatCsv(rows, columns, delimiter));
  }

  public async Task<JsonElement[]> ExportJSON(string table, JsonElement? query = null)
  {
    var (findOpts, _) = BuildFindOptions(query);
    var rows = await store.FindMany(table, findOpts);
    return rows.Select(r => JsonSerializer.SerializeToElement(r)).ToArray();
  }

  public async Task<byte[]> ExportExcel(string table, JsonElement? query = null)
  {
    var (findOpts, columns) = BuildFindOptions(query);
    var rows = (await store.FindMany(table, findOpts)).OfType<JsonObject>().ToList();
    return Encoding.UTF8.GetBytes(FormatExcel(rows, columns));
  }

  public Task<JsonElement> GetJobStatus(string jobId)
  {
    lock (gate)
    {
      if (jobs.TryGetValue(jobId, out var status)) return Task.FromResult(status);
    }
    return Task.FromResult(JsonSerializer.SerializeToElement(new { jobId, status = "pending" }));
  }
}

#endregion

#region File Paracrine Store (@molecule/api-paracrine-file)

public sealed record ParacrineMessage(
  string Id,
  string From,
  string To,
  string Body,
  string SentAt,
  string? Subject = null,
  string? ThreadId = null);

public sealed record ParacrineSendInput(
  string From,
  string To,
  string Body,
  string? Subject = null,
  string? ThreadId = null);

public sealed record ParacrineQuery(
  string For,
  string? Since = null,
  bool UnreadOnly = false,
  string? SubjectPrefix = null);

public sealed record ParacrineRead(string MessageId, string By, string At);

public sealed record ParacrinePurgeOptions(string Before, bool IncludeReceipts = false);

public sealed record ParacrineFileClaim(
  ParacrineMessage Message,
  string MessageId,
  string RecipientId,
  string ClaimToken);

public sealed record ParacrineFileClaimReference(string MessageId, string RecipientId, string ClaimToken);

public sealed record ParacrineFileClaimOptions(string? Since = null, int? Limit = null, int? LeaseMs = null);

public sealed record ParacrineFileClaimedPending(ParacrineFileClaim[] Claims, int Hidden);

public sealed record ParacrineFileStatus(string[] UnreadableLegacyFiles);

public sealed record ParacrineFileConfig(string? RootDir = null);

public interface IParacrineProvider
{
  string Name { get; }
  Task<ParacrineMessage> Send(ParacrineSendInput input);
  Task<ParacrineMessage[]> Receive(ParacrineQuery query);
  Task Ack(string messageId, string by);
  Task<ParacrineRead[]> Reads(string messageId);
  Task<int> Purge(ParacrinePurgeOptions options);
}

public interface IParacrineFileProvider : IParacrineProvider, IDisposable
{
  Task<string[]> Pending(string recipient);
  Task<ParacrineFileClaimedPending> ClaimPending(string recipient, ParacrineFileClaimOptions? options = null);
  Task AcknowledgeClaims(IReadOnlyList<ParacrineFileClaimReference> claims, string by);
  Task ReleaseClaims(IReadOnlyList<ParacrineFileClaimReference> claims);
  Task<ParacrineFileStatus> Status();
  void Close();
}

public sealed class FileParacrineStore : IParacrineFileProvider
{
  private const string DeliverySuffix = ".delivered";
  private const string Epoch = "1970-01-01T00:00:00.000Z";
  private const string LegacyUnreadableDir = "legacy-unreadable";
  private const long RecentWriteMs = 60_000;
  private const int SequenceWidth = 13;
  private const int DefaultLeaseMs = 30_000;

  private static readonly Regex MessageIdPattern = new(@"\A[A-Za-z0-9][A-Za-z0-9-]{0,127}\z", RegexOptions.Compiled | RegexOptions.CultureInvariant);

  private sealed class StoredMessage
  {
    public string Id { get; set; } = "";
    public string Sender { get; set; } = "";
    public string Recipient { get; set; } = "";
    public string? Subject { get; set; }
    public string Body { get; set; } = "";
    public string SentAt { get; set; } = "";
    public long SentMs { get; set; }
    public string? ThreadId { get; set; }
  }

  private sealed class StoredDelivery
  {
    public string MessageId { get; set; } = "";
    public string Recipient { get; set; } = "";
    public string State { get; set; } = "pending";
    public string? ClaimToken { get; set; }
    public long? ClaimedAt { get; set; }
    public long SentMs { get; set; }
    public int SelectionGroup { get; set; }
  }

  private sealed class StoredReceipt
  {
    public string MessageId { get; set; } = "";
    public string Kind { get; set; } = "read";
    public string Recipient { get; set; } = "";
    public string At { get; set; } = "";
    public bool Legacy { get; set; }
  }

  private sealed class StoreState
  {
    public long Sequence { get; set; }
    public bool LegacyComplete { get; set; }
    public Dictionary<string, StoredMessage> Messages { get; set; } = new(StringComparer.Ordinal);
    public Dictionary<string, string> Recipients { get; set; } = new(StringComparer.Ordinal);
    public Dictionary<string, StoredDelivery> Deliveries { get; set; } = new(StringComparer.Ordinal);
    public Dictionary<string, StoredReceipt> Receipts { get; set; } = new(StringComparer.Ordinal);
    public Dictionary<string, string> LegacyUnreadable { get; set; } = new(StringComparer.Ordinal);
  }

  private readonly string root;
  private readonly string statePath;
  private readonly string lockPath;
  private readonly TimeProvider clock;
  private readonly Lock gate = new();
  private bool closed;

  public string Name => "file";

  public FileParacrineStore(ParacrineFileConfig? config = null, TimeProvider? clock = null)
  {
    root = config?.RootDir
      ?? Environment.GetEnvironmentVariable("PARACRINE_DIR")
      ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".agents", "paracrine");
    this.clock = clock ?? TimeProvider.System;

    Directory.CreateDirectory(root);
    SetPrivateDirectoryMode(root);

    statePath = Path.Combine(root, "paracrine.state.json");
    lockPath = Path.Combine(root, ".paracrine.lock");

    WithTransaction(state =>
    {
      if (!state.LegacyComplete)
      {
        RecordQuarantinedFiles(state, Path.Combine(root, LegacyUnreadableDir));
        ImportLegacyMessages(state);
        ImportLegacyReceipts(state);
        state.LegacyComplete = true;
      }
      return true;
    }, write: true);
  }

  private static void SetPrivateDirectoryMode(string path)
  {
    if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
    {
      File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    }
  }

  private static void SetPrivateFileMode(string path)
  {
    if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
    {
      File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
    }
  }

  private static string AssertAgentId(string value, string role)
  {
    if (!Paracrine<IParacrineProvider>.IsParacrineAgentId(value))
    {
      throw new ArgumentException(
        $"Invalid paracrine {role} id: {JsonSerializer.Serialize(value, WireFormat.Compact)} — ids are flat " +
        "[A-Za-z0-9_.:@-] strings (a path here would retarget the mailbox, so " +
        "malformed ids are refused, not sanitized).");
    }
    return value;
  }

  private static void AssertMessageId(string value)
  {
    if (!MessageIdPattern.IsMatch(value))
      throw new ArgumentException($"Invalid paracrine message id: {JsonSerializer.Serialize(value, WireFormat.Compact)}");
  }

  private static bool TryParseIso(string text, out long unixMs)
  {
    if (DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var dto))
    {
      unixMs = dto.ToUnixTimeMilliseconds();
      return true;
    }
    unixMs = 0;
    return false;
  }

  private static string DeliveryKey(string messageId, string recipient) => $"{messageId}\0{recipient}";
  private static string ReceiptKey(string messageId, string kind, string recipient) => $"{messageId}\0{kind}\0{recipient}";

  private static string ToBase36(long value)
  {
    const string alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
    if (value == 0) return "0";
    var n = (ulong)value;
    var chars = new Stack<char>();
    while (n > 0)
    {
      chars.Push(alphabet[(int)(n % 36)]);
      n /= 36;
    }
    return new string(chars.ToArray());
  }

  private static ParacrineMessage ToMessage(StoredMessage row) =>
    new(row.Id, row.Sender, row.Recipient, row.Body, row.SentAt, row.Subject, row.ThreadId);

  private T WithTransaction<T>(Func<StoreState, T> work, bool write)
  {
    lock (gate)
    {
      if (closed) throw new ObjectDisposedException(nameof(FileParacrineStore));
      using var lockStream = AcquireFileLock();
      var state = LoadState();
      var result = work(state);
      if (write) SaveState(state);
      return result;
    }
  }

  private FileStream AcquireFileLock()
  {
    var deadline = DateTimeOffset.UtcNow.AddSeconds(5);
    while (true)
    {
      try
      {
        var fs = new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        SetPrivateFileMode(lockPath);
        return fs;
      }
      catch (IOException) when (DateTimeOffset.UtcNow < deadline)
      {
        Thread.Sleep(5);
      }
    }
  }

  private StoreState LoadState()
  {
    if (!File.Exists(statePath)) return new StoreState();
    var json = File.ReadAllText(statePath, Encoding.UTF8);
    return JsonSerializer.Deserialize<StoreState>(json) ?? new StoreState();
  }

  private void SaveState(StoreState state)
  {
    var tempPath = Path.Combine(root, $".paracrine.{Guid.NewGuid():N}.tmp");
    var bytes = JsonSerializer.SerializeToUtf8Bytes(state);
    using (var fs = new FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
    {
      fs.Write(bytes);
      fs.Flush(flushToDisk: true);
    }
    SetPrivateFileMode(tempPath);
    File.Move(tempPath, statePath, overwrite: true);
    SetPrivateFileMode(statePath);
  }

  private void RegisterInState(StoreState state, string recipient)
  {
    if (state.Recipients.ContainsKey(recipient)) return;
    state.Recipients[recipient] = WireFormat.Iso(clock.GetUtcNow());
    foreach (var msg in state.Messages.Values)
    {
      if (msg.Recipient == Paracrine<IParacrineProvider>.Broadcast)
      {
        var key = DeliveryKey(msg.Id, recipient);
        if (!state.Deliveries.ContainsKey(key))
        {
          state.Deliveries[key] = new StoredDelivery
          {
            MessageId = msg.Id,
            Recipient = recipient,
            State = "pending",
            SentMs = msg.SentMs,
            SelectionGroup = 1,
          };
        }
      }
    }
    ApplyReceiptsForRecipient(state, recipient);
  }

  private static void ApplyReceiptsForRecipient(StoreState state, string recipient)
  {
    foreach (var delivery in state.Deliveries.Values)
    {
      if (delivery.Recipient == recipient && delivery.State == "pending" && HasAnyReceipt(state, delivery.MessageId, recipient))
      {
        delivery.State = "acknowledged";
        delivery.ClaimToken = null;
        delivery.ClaimedAt = null;
      }
    }
  }

  private static void ApplyReceiptsForMessage(StoreState state, string messageId)
  {
    foreach (var delivery in state.Deliveries.Values)
    {
      if (delivery.MessageId == messageId && delivery.State == "pending" && HasAnyReceipt(state, messageId, delivery.Recipient))
      {
        delivery.State = "acknowledged";
        delivery.ClaimToken = null;
        delivery.ClaimedAt = null;
      }
    }
  }

  private static bool HasAnyReceipt(StoreState state, string messageId, string recipient) =>
    state.Receipts.ContainsKey(ReceiptKey(messageId, "read", recipient)) ||
    state.Receipts.ContainsKey(ReceiptKey(messageId, "delivery", recipient));

  private void RecordQuarantinedFiles(StoreState state, string directory)
  {
    if (!Directory.Exists(directory)) return;
    foreach (var entry in Directory.GetFileSystemEntries(directory).OrderBy(p => p, StringComparer.Ordinal))
    {
      if (Directory.Exists(entry))
      {
        RecordQuarantinedFiles(state, entry);
      }
      else if (File.Exists(entry))
      {
        var rel = Path.GetRelativePath(root, entry);
        var orig = Path.GetRelativePath(Path.Combine(root, LegacyUnreadableDir), entry);
        state.LegacyUnreadable.TryAdd(rel, orig);
      }
    }
  }

  private void QuarantineLegacyFile(StoreState state, string fullPath, string originalPath, string raw)
  {
    var quarantinedRel = Path.Combine(LegacyUnreadableDir, originalPath);
    var destination = Path.Combine(root, quarantinedRel);
    var destDir = Path.GetDirectoryName(destination)!;
    Directory.CreateDirectory(destDir);
    SetPrivateDirectoryMode(destDir);

    if (File.Exists(destination))
    {
      var existing = File.ReadAllText(destination, Encoding.UTF8);
      if (existing != raw)
        throw new IOException($"Refusing to overwrite a different quarantined file: {destination}");
      File.Delete(fullPath);
    }
    else
    {
      File.Move(fullPath, destination);
    }
    state.LegacyUnreadable.TryAdd(quarantinedRel, originalPath);
  }

  private bool TryReadLegacyJson(StoreState state, string fullPath, string originalPath, out JsonNode? parsed)
  {
    var raw = File.ReadAllText(fullPath, Encoding.UTF8);
    try
    {
      parsed = JsonNode.Parse(raw);
      return true;
    }
    catch (JsonException)
    {
      var mtime = new DateTimeOffset(File.GetLastWriteTimeUtc(fullPath), TimeSpan.Zero);
      if (clock.GetUtcNow().ToUnixTimeMilliseconds() - mtime.ToUnixTimeMilliseconds() < RecentWriteMs)
        throw;
      QuarantineLegacyFile(state, fullPath, originalPath, raw);
      parsed = null;
      return false;
    }
  }

  private static ParacrineMessage? ValidateLegacyMessage(JsonNode? node)
  {
    if (node is not JsonObject obj) return null;
    if (obj["id"]?.GetValueKind() != JsonValueKind.String ||
        obj["from"]?.GetValueKind() != JsonValueKind.String ||
        obj["to"]?.GetValueKind() != JsonValueKind.String ||
        obj["body"]?.GetValueKind() != JsonValueKind.String ||
        obj["sentAt"]?.GetValueKind() != JsonValueKind.String)
      return null;

    var id = obj["id"]!.GetValue<string>();
    var from = obj["from"]!.GetValue<string>();
    var to = obj["to"]!.GetValue<string>();
    var body = obj["body"]!.GetValue<string>();
    var sentAt = obj["sentAt"]!.GetValue<string>();

    if (!MessageIdPattern.IsMatch(id)) return null;
    if (!Paracrine<IParacrineProvider>.IsParacrineAgentId(from)) return null;
    if (to != Paracrine<IParacrineProvider>.Broadcast && !Paracrine<IParacrineProvider>.IsParacrineAgentId(to)) return null;
    if (sentAt.Length > 32 || !TryParseIso(sentAt, out _)) return null;

    string? subject = null;
    if (obj.TryGetPropertyValue("subject", out var subjNode) && subjNode is not null)
    {
      if (subjNode.GetValueKind() != JsonValueKind.String) return null;
      subject = subjNode.GetValue<string>();
    }

    string? threadId = null;
    if (obj.TryGetPropertyValue("threadId", out var threadNode) && threadNode is not null)
    {
      if (threadNode.GetValueKind() != JsonValueKind.String) return null;
      threadId = threadNode.GetValue<string>();
    }

    return new ParacrineMessage(id, from, to, body, sentAt, subject, threadId);
  }

  private void ImportLegacyMessages(StoreState state)
  {
    var pendingRoot = Path.Combine(root, "pending");
    if (Directory.Exists(pendingRoot))
    {
      foreach (var dir in Directory.GetDirectories(pendingRoot).OrderBy(p => Path.GetFileName(p), StringComparer.Ordinal))
      {
        var name = Path.GetFileName(dir);
        if (Paracrine<IParacrineProvider>.IsParacrineAgentId(name))
          RegisterInState(state, name);
      }
    }

    var messagesRoot = Path.Combine(root, "messages");
    if (!Directory.Exists(messagesRoot)) return;
    foreach (var mailboxDir in Directory.GetDirectories(messagesRoot).OrderBy(p => Path.GetFileName(p), StringComparer.Ordinal))
    {
      var mailbox = Path.GetFileName(mailboxDir);
      if (mailbox != Paracrine<IParacrineProvider>.Broadcast && !Paracrine<IParacrineProvider>.IsParacrineAgentId(mailbox))
        continue;

      foreach (var file in Directory.GetFiles(mailboxDir, "*.json").OrderBy(p => Path.GetFileName(p), StringComparer.Ordinal))
      {
        var name = Path.GetFileName(file);
        if (!TryReadLegacyJson(state, file, Path.Combine("messages", mailbox, name), out var parsed)) continue;
        var msg = ValidateLegacyMessage(parsed);
        if (msg == null || msg.To != mailbox) continue;
        ImportSingleMessage(state, msg);
      }
    }
  }

  private static void ImportSingleMessage(StoreState state, ParacrineMessage message)
  {
    TryParseIso(message.SentAt, out var sentMs);
    if (!state.Messages.ContainsKey(message.Id))
    {
      state.Messages[message.Id] = new StoredMessage
      {
        Id = message.Id,
        Sender = message.From,
        Recipient = message.To,
        Subject = message.Subject,
        Body = message.Body,
        SentAt = message.SentAt,
        SentMs = sentMs,
        ThreadId = message.ThreadId,
      };
    }

    if (message.To == Paracrine<IParacrineProvider>.Broadcast)
    {
      foreach (var rec in state.Recipients.Keys)
      {
        var key = DeliveryKey(message.Id, rec);
        if (!state.Deliveries.ContainsKey(key))
        {
          state.Deliveries[key] = new StoredDelivery
          {
            MessageId = message.Id,
            Recipient = rec,
            State = "pending",
            SentMs = sentMs,
            SelectionGroup = 1,
          };
        }
      }
    }
    else
    {
      var key = DeliveryKey(message.Id, message.To);
      if (!state.Deliveries.ContainsKey(key))
      {
        state.Deliveries[key] = new StoredDelivery
        {
          MessageId = message.Id,
          Recipient = message.To,
          State = "pending",
          SentMs = sentMs,
          SelectionGroup = 0,
        };
      }
    }
    ApplyReceiptsForMessage(state, message.Id);
  }

  private void ImportLegacyReceipts(StoreState state)
  {
    var readsRoot = Path.Combine(root, "reads");
    if (!Directory.Exists(readsRoot)) return;
    foreach (var msgDir in Directory.GetDirectories(readsRoot).OrderBy(p => Path.GetFileName(p), StringComparer.Ordinal))
    {
      var messageId = Path.GetFileName(msgDir);
      if (!MessageIdPattern.IsMatch(messageId)) continue;
      foreach (var file in Directory.GetFiles(msgDir, "*.json").OrderBy(p => Path.GetFileName(p), StringComparer.Ordinal))
      {
        var name = Path.GetFileName(file);
        if (!TryReadLegacyJson(state, file, Path.Combine("reads", messageId, name), out var parsed)) continue;
        var recipient = name[..^5];
        if (!Paracrine<IParacrineProvider>.IsParacrineAgentId(recipient)) continue;

        var at = state.Messages.TryGetValue(messageId, out var existing) ? existing.SentAt : Epoch;
        if (parsed is JsonObject obj && obj["at"]?.GetValueKind() == JsonValueKind.String)
          at = obj["at"]!.GetValue<string>();

        var rKey = ReceiptKey(messageId, "read", recipient);
        state.Receipts.TryAdd(rKey, new StoredReceipt
        {
          MessageId = messageId,
          Kind = "read",
          Recipient = recipient,
          At = at,
          Legacy = true,
        });
        if (state.Deliveries.TryGetValue(DeliveryKey(messageId, recipient), out var delivery))
        {
          delivery.State = "acknowledged";
          delivery.ClaimToken = null;
          delivery.ClaimedAt = null;
        }
      }
    }
  }

  public Task<ParacrineMessage> Send(ParacrineSendInput input)
  {
    AssertAgentId(input.From, "sender");
    if (input.To != Paracrine<IParacrineProvider>.Broadcast) AssertAgentId(input.To, "recipient");

    var message = WithTransaction(state =>
    {
      var now = clock.GetUtcNow();
      var sentMs = now.ToUnixTimeMilliseconds();
      var sentAt = WireFormat.Iso(now);
      state.Sequence++;
      var seq = ToBase36(state.Sequence).PadLeft(SequenceWidth, '0');
      var id = $"{ToBase36(sentMs)}-{seq}-{Guid.NewGuid():D}";

      var stored = new StoredMessage
      {
        Id = id,
        Sender = input.From,
        Recipient = input.To,
        Subject = input.Subject,
        Body = input.Body,
        SentAt = sentAt,
        SentMs = sentMs,
        ThreadId = input.ThreadId,
      };
      state.Messages[id] = stored;

      if (input.To == Paracrine<IParacrineProvider>.Broadcast)
      {
        foreach (var rec in state.Recipients.Keys)
        {
          state.Deliveries[DeliveryKey(id, rec)] = new StoredDelivery
          {
            MessageId = id,
            Recipient = rec,
            State = "pending",
            SentMs = sentMs,
            SelectionGroup = 1,
          };
        }
      }
      else
      {
        state.Deliveries[DeliveryKey(id, input.To)] = new StoredDelivery
        {
          MessageId = id,
          Recipient = input.To,
          State = "pending",
          SentMs = sentMs,
          SelectionGroup = 0,
        };
      }

      return ToMessage(stored);
    }, write: true);

    return Task.FromResult(message);
  }

  public Task<string[]> Pending(string recipient)
  {
    AssertAgentId(recipient, "mailbox");
    var result = WithTransaction(state =>
    {
      RegisterInState(state, recipient);
      return state.Deliveries.Values
        .Where(d => d.Recipient == recipient && d.State == "pending")
        .OrderBy(d => d.MessageId, StringComparer.Ordinal)
        .Select(d => d.MessageId + ".json")
        .ToArray();
    }, write: true);
    return Task.FromResult(result);
  }

  public Task<ParacrineMessage[]> Receive(ParacrineQuery query)
  {
    AssertAgentId(query.For, "mailbox");
    long sinceMs = long.MinValue;
    if (query.Since != null && !TryParseIso(query.Since, out sinceMs))
      throw new ArgumentException($"Invalid paracrine 'since' instant: {JsonSerializer.Serialize(query.Since, WireFormat.Compact)}");

    var result = WithTransaction(state =>
    {
      RegisterInState(state, query.For);
      return state.Messages.Values
        .Where(m =>
          (m.Recipient == query.For || m.Recipient == Paracrine<IParacrineProvider>.Broadcast) &&
          m.SentMs >= sinceMs &&
          !(query.UnreadOnly && state.Receipts.ContainsKey(ReceiptKey(m.Id, "read", query.For))) &&
          (query.SubjectPrefix == null || (m.Subject ?? "").StartsWith(query.SubjectPrefix, StringComparison.Ordinal)))
        .OrderBy(m => m.SentMs)
        .ThenBy(m => m.Id, StringComparer.Ordinal)
        .Select(ToMessage)
        .ToArray();
    }, write: true);
    return Task.FromResult(result);
  }

  public Task Ack(string messageId, string by)
  {
    AssertAgentId(by, "reader");
    AssertMessageId(messageId);
    WithTransaction(state =>
    {
      var rKey = ReceiptKey(messageId, "read", by);
      state.Receipts.TryAdd(rKey, new StoredReceipt
      {
        MessageId = messageId,
        Kind = "read",
        Recipient = by,
        At = WireFormat.Iso(clock.GetUtcNow()),
        Legacy = false,
      });
      if (state.Deliveries.TryGetValue(DeliveryKey(messageId, by), out var delivery))
      {
        delivery.State = "acknowledged";
        delivery.ClaimToken = null;
        delivery.ClaimedAt = null;
      }
      return true;
    }, write: true);
    return Task.CompletedTask;
  }

  public Task<ParacrineRead[]> Reads(string messageId)
  {
    AssertMessageId(messageId);
    var result = WithTransaction(state =>
    {
      return state.Receipts.Values
        .Where(r => r.MessageId == messageId)
        .OrderBy(r => r.Recipient, StringComparer.Ordinal)
        .ThenBy(r => r.Kind, StringComparer.Ordinal)
        .Select(r => new ParacrineRead(
          messageId,
          r.Kind == "delivery" ? r.Recipient + DeliverySuffix : r.Recipient,
          r.At))
        .ToArray();
    }, write: false);
    return Task.FromResult(result);
  }

  public Task<int> Purge(ParacrinePurgeOptions options)
  {
    if (!TryParseIso(options.Before, out var beforeMs))
      throw new ArgumentException($"Invalid paracrine purge 'before' instant: {JsonSerializer.Serialize(options.Before, WireFormat.Compact)}");

    var deletedCount = WithTransaction(state =>
    {
      var toDelete = state.Messages.Values.Where(m => m.SentMs < beforeMs).Select(m => m.Id).ToList();
      var deletedSet = new HashSet<string>(toDelete, StringComparer.Ordinal);
      foreach (var id in toDelete) state.Messages.Remove(id);

      foreach (var key in state.Deliveries.Where(kv => deletedSet.Contains(kv.Value.MessageId)).Select(kv => kv.Key).ToList())
        state.Deliveries.Remove(key);

      if (options.IncludeReceipts)
      {
        foreach (var key in state.Receipts.Where(kv => deletedSet.Contains(kv.Value.MessageId)).Select(kv => kv.Key).ToList())
          state.Receipts.Remove(key);
      }
      return toDelete.Count;
    }, write: true);
    return Task.FromResult(deletedCount);
  }

  public Task<ParacrineFileClaimedPending> ClaimPending(string recipient, ParacrineFileClaimOptions? options = null)
  {
    AssertAgentId(recipient, "mailbox");
    long sinceMs = long.MinValue;
    if (options?.Since != null && !TryParseIso(options.Since, out sinceMs))
      throw new ArgumentException("Invalid paracrine since instant");

    var rawLimit = options?.Limit ?? 5;
    var maximum = Math.Clamp(rawLimit, 0, 20);
    var leaseMs = options?.LeaseMs is >= 0 ? options.LeaseMs.Value : DefaultLeaseMs;

    var result = WithTransaction(state =>
    {
      RegisterInState(state, recipient);
      if (maximum == 0) return new ParacrineFileClaimedPending([], 0);

      var nowMs = clock.GetUtcNow().ToUnixTimeMilliseconds();
      var staleBefore = nowMs - leaseMs;

      var candidates = new List<(StoredDelivery Delivery, StoredMessage Message)>();
      foreach (var group in new[] { 0, 1 })
      {
        var pending = state.Deliveries.Values
          .Where(d => d.Recipient == recipient && d.SelectionGroup == group && d.SentMs >= sinceMs && d.State == "pending")
          .OrderBy(d => d.SelectionGroup)
          .ThenBy(d => d.SentMs)
          .ThenBy(d => d.MessageId, StringComparer.Ordinal)
          .Take(maximum + 1);
        foreach (var d in pending)
        {
          if (state.Messages.TryGetValue(d.MessageId, out var msg))
            candidates.Add((d, msg));
        }

        var stale = state.Deliveries.Values
          .Where(d => d.Recipient == recipient && d.SelectionGroup == group && d.SentMs >= sinceMs &&
                      d.State == "claimed" && d.ClaimedAt <= staleBefore)
          .OrderBy(d => d.SelectionGroup)
          .ThenBy(d => d.SentMs)
          .ThenBy(d => d.MessageId, StringComparer.Ordinal)
          .Take(maximum + 1);
        foreach (var d in stale)
        {
          if (state.Messages.TryGetValue(d.MessageId, out var msg))
            candidates.Add((d, msg));
        }
      }

      candidates.Sort((a, b) =>
      {
        var gCmp = a.Delivery.SelectionGroup.CompareTo(b.Delivery.SelectionGroup);
        if (gCmp != 0) return gCmp;
        var sCmp = a.Delivery.SentMs.CompareTo(b.Delivery.SentMs);
        if (sCmp != 0) return sCmp;
        return string.CompareOrdinal(a.Message.Id, b.Message.Id);
      });

      var selected = candidates.Take(maximum).ToList();
      var claims = new List<ParacrineFileClaim>(selected.Count);
      foreach (var (delivery, msg) in selected)
      {
        var token = Guid.NewGuid().ToString("D");
        delivery.State = "claimed";
        delivery.ClaimToken = token;
        delivery.ClaimedAt = nowMs;
        claims.Add(new ParacrineFileClaim(ToMessage(msg), msg.Id, recipient, token));
      }

      return new ParacrineFileClaimedPending(claims.ToArray(), Math.Max(0, candidates.Count - claims.Count));
    }, write: true);

    return Task.FromResult(result);
  }

  public Task AcknowledgeClaims(IReadOnlyList<ParacrineFileClaimReference> claims, string by)
  {
    AssertAgentId(by, "reader");
    foreach (var claim in claims)
    {
      AssertMessageId(claim.MessageId);
      AssertAgentId(claim.RecipientId, "mailbox");
    }

    WithTransaction(state =>
    {
      var nowIso = WireFormat.Iso(clock.GetUtcNow());
      foreach (var claim in claims)
      {
        var dKey = DeliveryKey(claim.MessageId, claim.RecipientId);
        if (state.Deliveries.TryGetValue(dKey, out var delivery) &&
            delivery.State == "claimed" &&
            delivery.ClaimToken == claim.ClaimToken)
        {
          delivery.State = "acknowledged";
          delivery.ClaimToken = null;
          delivery.ClaimedAt = null;
          state.Receipts.TryAdd(ReceiptKey(claim.MessageId, "delivery", claim.RecipientId), new StoredReceipt
          {
            MessageId = claim.MessageId,
            Kind = "delivery",
            Recipient = claim.RecipientId,
            At = nowIso,
            Legacy = false,
          });
        }
      }
      return true;
    }, write: true);
    return Task.CompletedTask;
  }

  public Task ReleaseClaims(IReadOnlyList<ParacrineFileClaimReference> claims)
  {
    foreach (var claim in claims)
    {
      AssertMessageId(claim.MessageId);
      AssertAgentId(claim.RecipientId, "mailbox");
    }

    WithTransaction(state =>
    {
      foreach (var claim in claims)
      {
        var dKey = DeliveryKey(claim.MessageId, claim.RecipientId);
        if (state.Deliveries.TryGetValue(dKey, out var delivery) &&
            delivery.State == "claimed" &&
            delivery.ClaimToken == claim.ClaimToken)
        {
          delivery.State = "pending";
          delivery.ClaimToken = null;
          delivery.ClaimedAt = null;
        }
      }
      return true;
    }, write: true);
    return Task.CompletedTask;
  }

  public Task<ParacrineFileStatus> Status()
  {
    var files = WithTransaction(state =>
      state.LegacyUnreadable.Keys
        .OrderBy(p => p, StringComparer.Ordinal)
        .Select(p => Path.Combine(root, p))
        .ToArray(), write: false);
    return Task.FromResult(new ParacrineFileStatus(files));
  }

  public void Close()
  {
    lock (gate) closed = true;
  }

  public void Dispose() => Close();
}

#endregion
