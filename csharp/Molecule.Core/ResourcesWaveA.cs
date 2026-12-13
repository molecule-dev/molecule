using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Molecule.Core;

internal static class WaveAHelpers
{
  static readonly Regex UuidRegex = new(@"^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
  static readonly Regex SlugTokenRegex = new(@"[a-z0-9]+", RegexOptions.CultureInvariant);

  internal static JsonElement ToElement(object? value) =>
    JsonSerializer.SerializeToElement(value, JsonSerializerOptions.Web);

  internal static string IsoUtc(DateTimeOffset value) =>
    value.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

  internal static bool IsUuid(string? value) =>
    !string.IsNullOrEmpty(value) && UuidRegex.IsMatch(value);

  internal static string CanonicalUuid(string? value)
  {
    if (string.IsNullOrWhiteSpace(value)) return "";
    var trimmed = value.Trim();
    return UuidRegex.IsMatch(trimmed) ? trimmed.ToLowerInvariant() : trimmed;
  }

  internal static string? ReadString(JsonNode? node) =>
    node is JsonValue jv && jv.TryGetValue<string>(out var s) ? s : null;

  internal static bool TryReadBool(JsonNode? node, out bool value)
  {
    value = false;
    return node is JsonValue jv && jv.TryGetValue<bool>(out value);
  }

  internal static bool TryReadDouble(JsonNode? node, out double value)
  {
    value = 0;
    if (node is not JsonValue jv) return false;
    if (jv.TryGetValue<double>(out var d) && double.IsFinite(d)) { value = d; return true; }
    if (jv.TryGetValue<long>(out var l)) { value = l; return true; }
    if (jv.TryGetValue<int>(out var i)) { value = i; return true; }
    if (jv.TryGetValue<decimal>(out var m)) { value = (double)m; return true; }
    return false;
  }

  internal static bool TryReadNumberOrNumericString(JsonNode? node, out double value)
  {
    if (TryReadDouble(node, out value)) return true;
    if (node is JsonValue jv && jv.TryGetValue<string>(out var s) &&
        double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed) &&
        double.IsFinite(parsed))
    {
      value = parsed;
      return true;
    }
    value = 0;
    return false;
  }

  internal static bool TryReadStrictInt(JsonNode? node, out int value)
  {
    value = 0;
    if (node is not JsonValue jv) return false;
    if (jv.TryGetValue<int>(out var i)) { value = i; return true; }
    if (jv.TryGetValue<long>(out var l) && l is >= int.MinValue and <= int.MaxValue) { value = (int)l; return true; }
    if (jv.TryGetValue<double>(out var d) && double.IsFinite(d) && d == Math.Truncate(d) && d is >= int.MinValue and <= int.MaxValue)
    {
      value = (int)d;
      return true;
    }
    return false;
  }

  internal static bool TryReadStrictLong(JsonNode? node, out long value)
  {
    value = 0;
    if (node is not JsonValue jv) return false;
    if (jv.TryGetValue<long>(out var l)) { value = l; return true; }
    if (jv.TryGetValue<int>(out var i)) { value = i; return true; }
    if (jv.TryGetValue<double>(out var d) && double.IsFinite(d) && d == Math.Truncate(d) && d is >= -9_007_199_254_740_991 and <= 9_007_199_254_740_991)
    {
      value = (long)d;
      return true;
    }
    return false;
  }

  internal static int ReadInt(JsonNode? node, int fallback = 0) =>
    TryReadStrictInt(node, out var v) ? v : (TryReadNumberOrNumericString(node, out var d) ? (int)d : fallback);

  internal static double ReadDouble(JsonNode? node, double fallback = 0) =>
    TryReadNumberOrNumericString(node, out var d) ? d : fallback;

  internal static JsonValue Num(double value)
  {
    if (double.IsFinite(value) && value == Math.Truncate(value) && value is >= -9_007_199_254_740_991 and <= 9_007_199_254_740_991)
      return JsonValue.Create((long)value);
    return JsonValue.Create(value);
  }

  internal static JsonValue Num(decimal value) => Num((double)value);

  internal static JsonObject? ParseStoredObject(JsonNode? node)
  {
    if (node is JsonObject obj) return obj.DeepClone().AsObject();
    if (node is JsonValue jv && jv.TryGetValue<string>(out var raw) && !string.IsNullOrWhiteSpace(raw))
    {
      try
      {
        if (JsonNode.Parse(raw) is JsonObject parsed) return parsed;
      }
      catch { }
    }
    return null;
  }

  internal static string Slugify(string text, string separator = "-", int maxLength = 80)
  {
    var folded = new StringBuilder();
    foreach (var rune in text.Normalize(NormalizationForm.FormKD).EnumerateRunes())
    {
      var cat = Rune.GetUnicodeCategory(rune);
      if (cat is UnicodeCategory.NonSpacingMark or UnicodeCategory.SpacingCombiningMark or UnicodeCategory.EnclosingMark)
        continue;
      var c = Rune.ToLowerInvariant(rune).ToString();
      folded.Append(c switch
      {
        "ß" => "ss",
        "æ" => "ae",
        "œ" => "oe",
        "ø" => "o",
        "đ" or "ð" => "d",
        "þ" => "th",
        "ł" => "l",
        "ı" => "i",
        _ => c,
      });
    }
    var slug = string.Join(separator, SlugTokenRegex.Matches(folded.ToString()).Select(m => m.Value));
    if (slug.Length > maxLength)
    {
      var limit = maxLength;
      slug = slug[..(limit < 0 ? Math.Max(0, slug.Length + limit) : limit)];
      var boundary = slug.LastIndexOf(separator, StringComparison.Ordinal);
      if (boundary >= limit / 2.0) slug = slug[..(boundary < 0 ? Math.Max(0, slug.Length - 1) : boundary)];
    }
    return separator.Length == 0 ? "" : slug.EndsWith(separator, StringComparison.Ordinal) ? slug[..^separator.Length] : slug;
  }

  internal static async Task<string> UniqueSlugAsync(
    string text,
    Func<string, Task<bool>> isTaken,
    string separator = "-",
    int maxLength = 80,
    int maxNumbered = 20,
    string? fallback = null)
  {
    var root = Slugify(text, separator, maxLength);
    if (root.Length == 0) root = string.IsNullOrEmpty(fallback) ? "item" : fallback;
    var prefix = root + separator;
    if (!await isTaken(root)) return root;
    for (var n = 2; n <= maxNumbered; n++)
    {
      if (!await isTaken(prefix + n)) return prefix + n;
    }
    for (var i = 0; i < 10; i++)
    {
      var candidate = prefix + RandomNumberGenerator.GetString("0123456789abcdefghijklmnopqrstuvwxyz", 12);
      if (!await isTaken(candidate)) return candidate;
    }
    throw new InvalidOperationException($"No free slug for \"{root}\": every candidate was reported taken");
  }
}

// =========================================================================
// @molecule/api-resource-article
// =========================================================================

public sealed record ArticleAuthorChange(string Status, JsonObject? Article = null, bool Deleted = false);

public sealed class ArticleResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string ArticlesTable = "articles";
  public const string ArticleTagsTable = "article_tags";
  public const string ReactionsTable = "reactions";
  public const string FollowsTable = "follows";
  public const string CommentsTable = "comments";
  public const string ArticleResourceType = "article";
  public const string FavoriteReaction = "favorite";
  public const int MaxArticlesPage = 100;

  public static readonly IReadOnlySet<string> ReservedArticleSlugs = new HashSet<string>(StringComparer.Ordinal) { "feed", "tags" };

  static readonly string[] SearchFields = ["title", "description", "body", "tagList"];

  readonly TimeProvider time = clock ?? TimeProvider.System;
  readonly Lock timeGate = new();
  long lastCreatedMs;

  string NextCreatedAt()
  {
    lock (timeGate)
    {
      lastCreatedMs = Math.Max(time.GetUtcNow().ToUnixTimeMilliseconds(), lastCreatedMs + 1);
      return WaveAHelpers.IsoUtc(DateTimeOffset.FromUnixTimeMilliseconds(lastCreatedMs));
    }
  }

  string NextUpdatedAt(JsonNode? previous)
  {
    var nowMs = time.GetUtcNow().ToUnixTimeMilliseconds();
    var prevStr = WaveAHelpers.ReadString(previous);
    if (!string.IsNullOrEmpty(prevStr) &&
        DateTimeOffset.TryParse(prevStr, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var prevDt))
    {
      nowMs = Math.Max(nowMs, prevDt.ToUnixTimeMilliseconds() + 1);
    }
    return WaveAHelpers.IsoUtc(DateTimeOffset.FromUnixTimeMilliseconds(nowMs));
  }

  static (int Limit, int Offset) PageOf(int? limit, int? offset) =>
    (Math.Min(MaxArticlesPage, Math.Max(1, limit ?? 20)), Math.Max(0, offset ?? 0));

  static string[] CleanTags(IEnumerable<string>? tags)
  {
    if (tags is null) return [];
    var seen = new HashSet<string>(StringComparer.Ordinal);
    var result = new List<string>();
    foreach (var t in tags)
    {
      var trimmed = t.Trim();
      if (trimmed.Length > 0 && seen.Add(trimmed)) result.Add(trimmed);
    }
    return [.. result];
  }

  static JsonArray ParseTags(JsonNode? raw)
  {
    var arr = new JsonArray();
    if (raw is JsonArray direct)
    {
      foreach (var item in direct)
        if (WaveAHelpers.ReadString(item) is { } s) arr.Add(s);
      return arr;
    }
    var rawStr = WaveAHelpers.ReadString(raw);
    if (string.IsNullOrEmpty(rawStr)) return arr;
    try
    {
      if (JsonNode.Parse(rawStr) is JsonArray parsed)
      {
        foreach (var item in parsed)
          if (WaveAHelpers.ReadString(item) is { } s) arr.Add(s);
      }
    }
    catch { }
    return arr;
  }

  static JsonObject? ParseMetadata(JsonNode? raw)
  {
    if (raw is JsonObject direct) return direct.Count > 0 ? direct.DeepClone().AsObject() : null;
    var rawStr = WaveAHelpers.ReadString(raw);
    if (string.IsNullOrWhiteSpace(rawStr) || rawStr == "{}") return null;
    try
    {
      if (JsonNode.Parse(rawStr) is JsonObject parsed && parsed.Count > 0) return parsed;
    }
    catch { }
    return null;
  }

  public static bool IsValidStatusFilter(string? status) =>
    status is "draft" or "published" or "all";

  public static bool ValidateCreateArticle(JsonObject? input, bool enforceTagCap = true)
  {
    if (input is null) return false;
    var title = WaveAHelpers.ReadString(input["title"])?.Trim();
    if (string.IsNullOrEmpty(title) || title.Length > 300) return false;
    if (input.ContainsKey("description") && input["description"] is not null)
    {
      var desc = WaveAHelpers.ReadString(input["description"]);
      if (desc is null || desc.Length > 1_000) return false;
    }
    var body = WaveAHelpers.ReadString(input["body"])?.Trim();
    if (string.IsNullOrEmpty(body) || body.Length > 200_000) return false;
    if (input.ContainsKey("tagList") && input["tagList"] is not null)
    {
      if (input["tagList"] is not JsonArray tags) return false;
      if (enforceTagCap && tags.Count > 20) return false;
      foreach (var item in tags)
      {
        var s = WaveAHelpers.ReadString(item);
        if (s is null) return false;
        if (enforceTagCap)
        {
          var trimmed = s.Trim();
          if (trimmed.Length == 0 || trimmed.Length > 50) return false;
        }
      }
    }
    if (input.ContainsKey("status") && input["status"] is not null)
    {
      var status = WaveAHelpers.ReadString(input["status"]);
      if (status is not ("draft" or "published")) return false;
    }
    if (input.ContainsKey("metadata") && input["metadata"] is not null)
    {
      if (input["metadata"] is not JsonObject meta) return false;
      if (meta.ToJsonString().Length > 16_384) return false;
    }
    return true;
  }

  public static bool ValidateUpdateArticle(JsonObject? input, bool enforceTagCap = true)
  {
    if (input is null) return false;
    if (input.ContainsKey("title") && input["title"] is not null)
    {
      var title = WaveAHelpers.ReadString(input["title"])?.Trim();
      if (string.IsNullOrEmpty(title) || title.Length > 300) return false;
    }
    if (input.ContainsKey("description") && input["description"] is not null)
    {
      var desc = WaveAHelpers.ReadString(input["description"]);
      if (desc is null || desc.Length > 1_000) return false;
    }
    if (input.ContainsKey("body") && input["body"] is not null)
    {
      var body = WaveAHelpers.ReadString(input["body"])?.Trim();
      if (string.IsNullOrEmpty(body) || body.Length > 200_000) return false;
    }
    if (input.ContainsKey("tagList") && input["tagList"] is not null)
    {
      if (input["tagList"] is not JsonArray tags) return false;
      if (enforceTagCap && tags.Count > 20) return false;
      foreach (var item in tags)
      {
        var s = WaveAHelpers.ReadString(item);
        if (s is null) return false;
        if (enforceTagCap)
        {
          var trimmed = s.Trim();
          if (trimmed.Length == 0 || trimmed.Length > 50) return false;
        }
      }
    }
    if (input.ContainsKey("status") && input["status"] is not null)
    {
      var status = WaveAHelpers.ReadString(input["status"]);
      if (status is not ("draft" or "published")) return false;
    }
    if (input.ContainsKey("preserveSlug") && input["preserveSlug"] is not null)
    {
      var ps = input["preserveSlug"];
      var isBool = WaveAHelpers.TryReadBool(ps, out _);
      var isPublishedLit = WaveAHelpers.ReadString(ps) == "published";
      if (!isBool && !isPublishedLit) return false;
    }
    if (input.ContainsKey("metadata") && input["metadata"] is not null)
    {
      if (input["metadata"] is not JsonObject meta) return false;
      if (meta.ToJsonString().Length > 16_384) return false;
    }
    return true;
  }

  public Task<string> UniqueArticleSlugAsync(string title, string? excludeId = null) =>
    WaveAHelpers.UniqueSlugAsync(title, async slug =>
    {
      if (ReservedArticleSlugs.Contains(slug)) return true;
      var row = await database.FindOne(ArticlesTable, WaveAHelpers.ToElement(new[]
      {
        new { field = "slug", @operator = "=", value = slug },
      }));
      return row is not null && row["id"]?.ToString() != excludeId;
    }, fallback: "article");

  async Task<JsonArray> HydrateArticlesAsync(IReadOnlyList<JsonObject> rows, string? viewerId = null)
  {
    var result = new JsonArray();
    if (rows.Count == 0) return result;

    var ids = rows.Select(r => r["id"]?.ToString() ?? "").ToArray();
    var counts = new Dictionary<string, int>(StringComparer.Ordinal);
    var mine = new HashSet<string>(StringComparer.Ordinal);
    try
    {
      var favorites = await database.FindMany(ReactionsTable, WaveAHelpers.ToElement(new
      {
        where = new object[]
        {
          new { field = "resourceType", @operator = "=", value = ArticleResourceType },
          new { field = "type", @operator = "=", value = FavoriteReaction },
          new { field = "resourceId", @operator = "in", value = ids },
        },
        select = new[] { "resourceId", "userId" },
      }));
      foreach (var f in favorites.OfType<JsonObject>())
      {
        var rid = f["resourceId"]?.ToString() ?? "";
        counts[rid] = counts.GetValueOrDefault(rid) + 1;
        if (!string.IsNullOrEmpty(viewerId) && f["userId"]?.ToString() == viewerId)
          mine.Add(rid);
      }
    }
    catch { }

    foreach (var row in rows)
    {
      var id = row["id"]?.ToString() ?? "";
      var status = WaveAHelpers.ReadString(row["status"]) == "draft" ? "draft" : "published";
      var publishedAt = status == "published"
        ? (WaveAHelpers.ReadString(row["publishedAt"]) ?? WaveAHelpers.ReadString(row["createdAt"]))
        : null;
      var metadata = ParseMetadata(row["metadata"]);

      var article = new JsonObject
      {
        ["id"] = id,
        ["slug"] = row["slug"]?.ToString() ?? "",
        ["title"] = row["title"]?.ToString() ?? "",
        ["description"] = WaveAHelpers.ReadString(row["description"]) ?? "",
        ["body"] = row["body"]?.ToString() ?? "",
        ["tagList"] = ParseTags(row["tagList"]),
        ["authorId"] = row["authorId"]?.ToString() ?? "",
        ["status"] = status,
        ["publishedAt"] = publishedAt,
      };
      if (metadata is not null) article["metadata"] = metadata;
      article["createdAt"] = row["createdAt"]?.ToString() ?? "";
      article["updatedAt"] = row["updatedAt"]?.ToString() ?? "";
      article["favoritesCount"] = counts.GetValueOrDefault(id);
      article["favorited"] = mine.Contains(id);
      result.Add(article);
    }
    return result;
  }

  async Task WriteTagsAsync(string articleId, string[] tags)
  {
    await database.DeleteMany(ArticleTagsTable, WaveAHelpers.ToElement(new[]
    {
      new { field = "articleId", @operator = "=", value = articleId },
    }));
    for (var i = 0; i < tags.Length; i++)
    {
      await database.Create(ArticleTagsTable, new JsonObject
      {
        ["articleId"] = articleId,
        ["tag"] = tags[i],
        ["position"] = i,
      });
    }
  }

  public async Task<JsonObject> CreateArticleAsync(string authorId, JsonObject input)
  {
    if (!ValidateCreateArticle(input, enforceTagCap: false))
      throw new ArgumentException("Invalid article input", nameof(input));

    var title = WaveAHelpers.ReadString(input["title"])!.Trim();
    var description = WaveAHelpers.ReadString(input["description"]) ?? "";
    var body = WaveAHelpers.ReadString(input["body"])!.Trim();
    var rawTags = input["tagList"] is JsonArray ta
      ? ta.Select(x => WaveAHelpers.ReadString(x) ?? "").ToArray()
      : null;
    var tags = CleanTags(rawTags);
    var status = WaveAHelpers.ReadString(input["status"]) ?? "published";
    var metadata = input["metadata"] as JsonObject;

    var slug = await UniqueArticleSlugAsync(title);
    var now = NextCreatedAt();
    var tagsJson = new JsonArray(tags.Select(t => (JsonNode?)JsonValue.Create(t)).ToArray()).ToJsonString();

    var record = new JsonObject
    {
      ["slug"] = slug,
      ["title"] = title,
      ["description"] = description,
      ["body"] = body,
      ["tagList"] = tagsJson,
      ["authorId"] = authorId,
      ["status"] = status,
      ["publishedAt"] = status == "published" ? now : null,
      ["createdAt"] = now,
      ["updatedAt"] = now,
    };
    if (metadata is not null) record["metadata"] = metadata.ToJsonString();

    var created = await database.Create(ArticlesTable, record);
    var row = created.Data!;
    await WriteTagsAsync(row["id"]!.ToString(), tags);
    var hydrated = await HydrateArticlesAsync([row], authorId);
    return hydrated[0]!.AsObject();
  }

  public Task<JsonObject?> FindArticleRowAsync(string slug) =>
    database.FindOne(ArticlesTable, WaveAHelpers.ToElement(new[]
    {
      new { field = "slug", @operator = "=", value = slug },
    }));

  public async Task<JsonObject?> GetArticleBySlugAsync(string slug, string? viewerId = null)
  {
    var row = await FindArticleRowAsync(slug);
    if (row is null) return null;
    if (WaveAHelpers.ReadString(row["status"]) == "draft" && row["authorId"]?.ToString() != viewerId)
      return null;
    var hydrated = await HydrateArticlesAsync([row], viewerId);
    return hydrated[0]!.AsObject();
  }

  public async Task<JsonObject?> GetArticleByIdAsync(string id, string? viewerId = null)
  {
    var row = await database.FindById(ArticlesTable, id);
    if (row is null) return null;
    if (WaveAHelpers.ReadString(row["status"]) == "draft" && row["authorId"]?.ToString() != viewerId)
      return null;
    var hydrated = await HydrateArticlesAsync([row], viewerId);
    return hydrated[0]!.AsObject();
  }

  async Task<List<string>> FindAllArticleIdsAsync(List<object> where)
  {
    var ids = new List<string>();
    const int pageSize = 1_000;
    for (var offset = 0; ;)
    {
      var rows = await database.FindMany(ArticlesTable, WaveAHelpers.ToElement(new
      {
        where,
        orderBy = new[] { new { field = "id", direction = "asc" } },
        select = new[] { "id" },
        limit = pageSize,
        offset,
      }));
      foreach (var row in rows.OfType<JsonObject>())
      {
        var id = row["id"]?.ToString();
        if (!string.IsNullOrEmpty(id)) ids.Add(id);
      }
      if (rows.Count < pageSize) break;
      offset += rows.Count;
    }
    return ids;
  }

  public async Task<JsonObject> ListArticlesAsync(
    string? tag = null,
    string? authorId = null,
    string? favoritedBy = null,
    string? status = null,
    string? q = null,
    int? limit = null,
    int? offset = null,
    string? viewerId = null)
  {
    var (lim, off) = PageOf(limit, offset);
    var requestedStatus = status ?? "published";
    var effectiveAuthorId = authorId;
    string? statusFilter = "published";

    if (requestedStatus == "draft")
    {
      if (string.IsNullOrEmpty(viewerId))
        return new JsonObject { ["data"] = new JsonArray(), ["total"] = 0, ["limit"] = lim, ["offset"] = off };
      if (!string.IsNullOrEmpty(effectiveAuthorId) && effectiveAuthorId != viewerId)
        return new JsonObject { ["data"] = new JsonArray(), ["total"] = 0, ["limit"] = lim, ["offset"] = off };
      effectiveAuthorId = viewerId;
      statusFilter = "draft";
    }
    else if (requestedStatus == "all")
    {
      if (!string.IsNullOrEmpty(viewerId) && (string.IsNullOrEmpty(effectiveAuthorId) || effectiveAuthorId == viewerId))
      {
        effectiveAuthorId = viewerId;
        statusFilter = null;
      }
      else
      {
        statusFilter = "published";
      }
    }

    var baseWhere = new List<object>();
    if (!string.IsNullOrEmpty(effectiveAuthorId))
      baseWhere.Add(new { field = "authorId", @operator = "=", value = effectiveAuthorId });
    if (!string.IsNullOrEmpty(statusFilter))
      baseWhere.Add(new { field = "status", @operator = "=", value = statusFilter });

    List<string>? ids = null;
    if (!string.IsNullOrEmpty(tag))
    {
      var tagRows = await database.FindMany(ArticleTagsTable, WaveAHelpers.ToElement(new
      {
        where = new[] { new { field = "tag", @operator = "=", value = tag } },
        orderBy = new[]
        {
          new { field = "position", direction = "asc" },
          new { field = "tag", direction = "asc" },
        },
        select = new[] { "articleId" },
      }));
      ids = tagRows.OfType<JsonObject>().Select(r => r["articleId"]?.ToString() ?? "").Where(s => s.Length > 0).ToList();
    }
    if (!string.IsNullOrEmpty(favoritedBy))
    {
      var favSet = new HashSet<string>(StringComparer.Ordinal);
      try
      {
        var favRows = await database.FindMany(ReactionsTable, WaveAHelpers.ToElement(new
        {
          where = new[]
          {
            new { field = "resourceType", @operator = "=", value = ArticleResourceType },
            new { field = "type", @operator = "=", value = FavoriteReaction },
            new { field = "userId", @operator = "=", value = favoritedBy },
          },
          select = new[] { "resourceId" },
        }));
        foreach (var r in favRows.OfType<JsonObject>())
        {
          var rid = r["resourceId"]?.ToString();
          if (!string.IsNullOrEmpty(rid)) favSet.Add(rid);
        }
      }
      catch { }
      ids = (ids ?? [.. favSet]).Where(favSet.Contains).ToList();
    }
    var search = q?.Trim();
    if (!string.IsNullOrEmpty(search))
    {
      var matched = new HashSet<string>(StringComparer.Ordinal);
      foreach (var field in SearchFields)
      {
        var conds = new List<object>(baseWhere)
        {
          new { field, @operator = "ilike", value = search },
        };
        foreach (var id in await FindAllArticleIdsAsync(conds)) matched.Add(id);
      }
      ids = (ids ?? [.. matched]).Where(matched.Contains).ToList();
    }

    if (ids is not null && ids.Count == 0)
      return new JsonObject { ["data"] = new JsonArray(), ["total"] = 0, ["limit"] = lim, ["offset"] = off };

    var where = new List<object>(baseWhere);
    if (ids is not null)
      where.Add(new { field = "id", @operator = "in", value = ids });

    var rows = await database.FindMany(ArticlesTable, WaveAHelpers.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "createdAt", direction = "desc" } },
      limit = lim,
      offset = off,
    }));
    var total = await database.Count(ArticlesTable, WaveAHelpers.ToElement(where));
    var hydrated = await HydrateArticlesAsync(rows.OfType<JsonObject>().ToList(), viewerId);
    return new JsonObject
    {
      ["data"] = hydrated,
      ["total"] = total,
      ["limit"] = lim,
      ["offset"] = off,
    };
  }

  public async Task<JsonObject> GetFeedAsync(string userId, int? limit = null, int? offset = null)
  {
    var (lim, off) = PageOf(limit, offset);
    JsonArray follows;
    try
    {
      follows = await database.FindMany(FollowsTable, WaveAHelpers.ToElement(new
      {
        where = new[]
        {
          new { field = "followerId", @operator = "=", value = userId },
          new { field = "targetType", @operator = "=", value = "user" },
        },
        select = new[] { "targetId" },
      }));
    }
    catch
    {
      return new JsonObject { ["data"] = new JsonArray(), ["total"] = 0, ["limit"] = lim, ["offset"] = off };
    }

    var authors = follows.OfType<JsonObject>().Select(r => r["targetId"]?.ToString() ?? "").Where(s => s.Length > 0).ToArray();
    if (authors.Length == 0)
      return new JsonObject { ["data"] = new JsonArray(), ["total"] = 0, ["limit"] = lim, ["offset"] = off };

    var where = new object[]
    {
      new { field = "authorId", @operator = "in", value = authors },
      new { field = "status", @operator = "=", value = "published" },
    };
    var rows = await database.FindMany(ArticlesTable, WaveAHelpers.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "createdAt", direction = "desc" } },
      limit = lim,
      offset = off,
    }));
    var total = await database.Count(ArticlesTable, WaveAHelpers.ToElement(where));
    var hydrated = await HydrateArticlesAsync(rows.OfType<JsonObject>().ToList(), userId);
    return new JsonObject
    {
      ["data"] = hydrated,
      ["total"] = total,
      ["limit"] = lim,
      ["offset"] = off,
    };
  }

  public async Task<ArticleAuthorChange> UpdateArticleAsync(string slug, string userId, JsonObject input)
  {
    if (!ValidateUpdateArticle(input, enforceTagCap: false))
      throw new ArgumentException("Invalid article update input", nameof(input));

    var row = await FindArticleRowAsync(slug);
    if (row is null) return new("not_found");
    if (row["authorId"]?.ToString() != userId)
      return WaveAHelpers.ReadString(row["status"]) == "draft" ? new("not_found") : new("forbidden");

    var updatedAt = NextUpdatedAt(row["updatedAt"]);
    var currentStatus = WaveAHelpers.ReadString(row["status"]) == "draft" ? "draft" : "published";
    var preserveBool = WaveAHelpers.TryReadBool(input["preserveSlug"], out var pb) && pb;
    var preservePublished = WaveAHelpers.ReadString(input["preserveSlug"]) == "published";
    var keepSlug = preserveBool || (preservePublished && (currentStatus == "published" || row["publishedAt"] is not null));

    var patch = new JsonObject { ["updatedAt"] = updatedAt };
    var newTitle = WaveAHelpers.ReadString(input["title"])?.Trim();
    if (newTitle is not null && newTitle != row["title"]?.ToString())
    {
      patch["title"] = newTitle;
      if (!keepSlug)
        patch["slug"] = await UniqueArticleSlugAsync(newTitle, row["id"]!.ToString());
    }
    if (input.ContainsKey("description") && input["description"] is not null)
      patch["description"] = WaveAHelpers.ReadString(input["description"])!;
    if (input.ContainsKey("body") && input["body"] is not null)
      patch["body"] = WaveAHelpers.ReadString(input["body"])!.Trim();
    if (input.ContainsKey("metadata") && input["metadata"] is JsonObject meta)
      patch["metadata"] = meta.ToJsonString();

    var newStatus = WaveAHelpers.ReadString(input["status"]);
    if (newStatus is not null && newStatus != currentStatus)
    {
      patch["status"] = newStatus;
      patch["publishedAt"] = newStatus == "published" ? updatedAt : null;
    }

    string[]? tags = null;
    if (input.ContainsKey("tagList") && input["tagList"] is JsonArray ta)
    {
      tags = CleanTags(ta.Select(x => WaveAHelpers.ReadString(x) ?? ""));
      patch["tagList"] = new JsonArray(tags.Select(t => (JsonNode?)JsonValue.Create(t)).ToArray()).ToJsonString();
    }

    var rowId = row["id"]!.ToString();
    var res = await database.UpdateById(ArticlesTable, rowId, patch);
    if (tags is not null) await WriteTagsAsync(rowId, tags);

    var updated = res.Data ?? MergeRow(row, patch);
    var hydrated = await HydrateArticlesAsync([updated], userId);
    return new("ok", hydrated[0]!.AsObject());
  }

  static JsonObject MergeRow(JsonObject baseRow, JsonObject patch)
  {
    var copy = baseRow.DeepClone().AsObject();
    foreach (var (k, v) in patch) copy[k] = v?.DeepClone();
    return copy;
  }

  public async Task<ArticleAuthorChange> DeleteArticleAsync(string slug, string userId)
  {
    var row = await FindArticleRowAsync(slug);
    if (row is null) return new("not_found");
    if (row["authorId"]?.ToString() != userId)
      return WaveAHelpers.ReadString(row["status"]) == "draft" ? new("not_found") : new("forbidden");

    var id = row["id"]!.ToString();
    await database.DeleteMany(ArticleTagsTable, WaveAHelpers.ToElement(new[]
    {
      new { field = "articleId", @operator = "=", value = id },
    }));
    try
    {
      await database.DeleteMany(CommentsTable, WaveAHelpers.ToElement(new[]
      {
        new { field = "resourceType", @operator = "=", value = ArticleResourceType },
        new { field = "resourceId", @operator = "=", value = id },
      }));
    }
    catch { }
    try
    {
      await database.DeleteMany(ReactionsTable, WaveAHelpers.ToElement(new[]
      {
        new { field = "resourceType", @operator = "=", value = ArticleResourceType },
        new { field = "resourceId", @operator = "=", value = id },
      }));
    }
    catch { }
    await database.DeleteById(ArticlesTable, id);
    return new("ok", Deleted: true);
  }

  public async Task<JsonObject?> SetFavoriteAsync(string slug, string userId, bool favorite)
  {
    var row = await FindArticleRowAsync(slug);
    if (row is null || WaveAHelpers.ReadString(row["status"]) == "draft") return null;
    var id = row["id"]!.ToString();

    if (favorite)
    {
      var existing = await database.FindOne(ReactionsTable, WaveAHelpers.ToElement(new[]
      {
        new { field = "resourceType", @operator = "=", value = ArticleResourceType },
        new { field = "resourceId", @operator = "=", value = id },
        new { field = "userId", @operator = "=", value = userId },
        new { field = "type", @operator = "=", value = FavoriteReaction },
      }));
      if (existing is null)
      {
        await database.Create(ReactionsTable, new JsonObject
        {
          ["resourceType"] = ArticleResourceType,
          ["resourceId"] = id,
          ["userId"] = userId,
          ["type"] = FavoriteReaction,
        });
      }
    }
    else
    {
      await database.DeleteMany(ReactionsTable, WaveAHelpers.ToElement(new[]
      {
        new { field = "resourceType", @operator = "=", value = ArticleResourceType },
        new { field = "resourceId", @operator = "=", value = id },
        new { field = "userId", @operator = "=", value = userId },
        new { field = "type", @operator = "=", value = FavoriteReaction },
      }));
    }

    var hydrated = await HydrateArticlesAsync([row], userId);
    return hydrated[0]!.AsObject();
  }

  async Task<JsonArray> CountTagRowsAsync()
  {
    var draftIds = new HashSet<string>(
      await FindAllArticleIdsAsync([new { field = "status", @operator = "=", value = "draft" }]),
      StringComparer.Ordinal);
    var counts = new Dictionary<string, int>(StringComparer.Ordinal);
    const int pageSize = 1_000;
    for (var offset = 0; ;)
    {
      var rows = await database.FindMany(ArticleTagsTable, WaveAHelpers.ToElement(new
      {
        orderBy = new[] { new { field = "id", direction = "asc" } },
        select = new[] { "articleId", "tag" },
        limit = pageSize,
        offset,
      }));
      foreach (var row in rows.OfType<JsonObject>())
      {
        var aid = row["articleId"]?.ToString() ?? "";
        var tag = row["tag"]?.ToString() ?? "";
        if (draftIds.Contains(aid) || tag.Length == 0) continue;
        counts[tag] = counts.GetValueOrDefault(tag) + 1;
      }
      if (rows.Count < pageSize) break;
      offset += rows.Count;
    }

    var result = new JsonArray();
    foreach (var (tag, cnt) in counts.OrderByDescending(kv => kv.Value).ThenBy(kv => kv.Key, StringComparer.Ordinal))
      result.Add(new JsonObject { ["tag"] = tag, ["count"] = cnt });
    return result;
  }

  public Task<JsonArray> AllTagsAsync() => CountTagRowsAsync();

  public async Task<JsonArray> PopularTagsAsync(int limit = 20)
  {
    var all = await CountTagRowsAsync();
    var take = Math.Max(1, limit);
    var result = new JsonArray();
    for (var i = 0; i < Math.Min(take, all.Count); i++)
      result.Add(all[i]!.DeepClone());
    return result;
  }

  public async Task<bool> CheckArticleResourceAccessAsync(string resourceId, string action, string? viewerId = null)
  {
    var byId = WaveAHelpers.IsUuid(resourceId) ? await database.FindById(ArticlesTable, resourceId) : null;
    var row = byId ?? await FindArticleRowAsync(resourceId);
    if (row is null) return false;
    var isDraft = WaveAHelpers.ReadString(row["status"]) == "draft";
    var isAuthor = !string.IsNullOrEmpty(viewerId) && row["authorId"]?.ToString() == viewerId;
    return action switch
    {
      "create" => !isDraft,
      "moderate" => isAuthor,
      _ => !isDraft || isAuthor,
    };
  }

  public async Task<ResourceHttpResult> CreateHandlerAsync(string? userId, JsonObject? body)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (!ValidateCreateArticle(body, enforceTagCap: true)) return new(400, "article.error.validationFailed");
    return new(201, null, await CreateArticleAsync(userId, body!));
  }

  public async Task<ResourceHttpResult> ListHandlerAsync(
    string? viewerId = null,
    string? tag = null,
    string? authorId = null,
    string? author = null,
    string? favoritedBy = null,
    string? status = null,
    string? q = null,
    int? limit = null,
    int? offset = null)
  {
    var trimmedStatus = string.IsNullOrWhiteSpace(status) ? null : status.Trim();
    if (trimmedStatus is not null && !IsValidStatusFilter(trimmedStatus))
      return new(400, "article.error.validationFailed");

    var effAuthor = !string.IsNullOrWhiteSpace(authorId) ? authorId.Trim()
      : !string.IsNullOrWhiteSpace(author) ? author.Trim()
      : null;

    var data = await ListArticlesAsync(
      tag: string.IsNullOrWhiteSpace(tag) ? null : tag.Trim(),
      authorId: effAuthor,
      favoritedBy: string.IsNullOrWhiteSpace(favoritedBy) ? null : favoritedBy.Trim(),
      status: trimmedStatus,
      q: string.IsNullOrWhiteSpace(q) ? null : q.Trim(),
      limit: limit,
      offset: offset,
      viewerId: viewerId);
    return new(200, null, data);
  }

  public async Task<ResourceHttpResult> FeedHandlerAsync(string? userId, int? limit = null, int? offset = null)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    return new(200, null, await GetFeedAsync(userId, limit, offset));
  }

  public async Task<ResourceHttpResult> TagsHandlerAsync(int? limit = null) =>
    new(200, null, limit is null ? await AllTagsAsync() : await PopularTagsAsync(limit.Value));

  public async Task<ResourceHttpResult> ReadHandlerAsync(string slug, string? viewerId = null)
  {
    var article = await GetArticleBySlugAsync(slug, viewerId);
    return article is null ? new(404, "article.error.notFound") : new(200, null, article);
  }

  public async Task<ResourceHttpResult> UpdateHandlerAsync(string? userId, string slug, JsonObject? body)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (!ValidateUpdateArticle(body, enforceTagCap: true)) return new(400, "article.error.validationFailed");
    var res = await UpdateArticleAsync(slug, userId, body!);
    return res.Status switch
    {
      "not_found" => new(404, "article.error.notFound"),
      "forbidden" => new(403, "article.error.notAuthor"),
      _ => new(200, null, res.Article),
    };
  }

  public async Task<ResourceHttpResult> DeleteHandlerAsync(string? userId, string slug)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    var res = await DeleteArticleAsync(slug, userId);
    return res.Status switch
    {
      "not_found" => new(404, "article.error.notFound"),
      "forbidden" => new(403, "article.error.notAuthor"),
      _ => new(204),
    };
  }

  public async Task<ResourceHttpResult> FavoriteHandlerAsync(string? userId, string slug, bool on)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    var article = await SetFavoriteAsync(slug, userId, on);
    return article is null ? new(404, "article.error.notFound") : new(200, null, article);
  }
}

// =========================================================================
// @molecule/api-resource-booking
// =========================================================================

public sealed class BookingResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string Table = "bookings";
  public const int MaxBookingDurationMinutes = 525_600;

  public static readonly string[] BookingStatuses = ["pending", "confirmed", "cancelled", "completed", "no-show"];

  public static readonly IReadOnlyDictionary<string, string[]> StatusTransitions = new Dictionary<string, string[]>(StringComparer.Ordinal)
  {
    ["pending"] = ["confirmed", "cancelled"],
    ["confirmed"] = ["cancelled", "completed", "no-show"],
    ["cancelled"] = [],
    ["completed"] = [],
    ["no-show"] = [],
  };

  static readonly Regex DateOnlyRegex = new(@"^(\d{4})-(\d{2})-(\d{2})$", RegexOptions.CultureInvariant);

  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static bool IsValidDateString(string? value)
  {
    if (string.IsNullOrWhiteSpace(value)) return false;
    var trimmed = value.Trim();
    var m = DateOnlyRegex.Match(trimmed);
    if (m.Success)
    {
      var y = int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture);
      var mo = int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture);
      var d = int.Parse(m.Groups[3].Value, CultureInfo.InvariantCulture);
      return mo is >= 1 and <= 12 && d >= 1 && d <= DateTime.DaysInMonth(y, mo);
    }
    return DateTimeOffset.TryParse(trimmed, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out _);
  }

  public static string ComputeEndTime(string startTime, int durationMinutes)
  {
    if (!DateTimeOffset.TryParse(startTime, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var start))
      throw new ArgumentOutOfRangeException(nameof(startTime), "Invalid booking startTime or duration");
    var end = start.ToUniversalTime().AddMinutes(durationMinutes);
    return WaveAHelpers.IsoUtc(end);
  }

  public static JsonObject ToBooking(JsonObject row)
  {
    var booking = new JsonObject
    {
      ["id"] = row["id"]?.ToString() ?? "",
      ["userId"] = row["userId"]?.ToString() ?? "",
      ["resourceType"] = row["resourceType"]?.ToString() ?? "",
      ["resourceId"] = row["resourceId"]?.ToString() ?? "",
      ["status"] = row["status"]?.ToString() ?? "",
      ["startTime"] = row["startTime"]?.ToString() ?? "",
      ["endTime"] = row["endTime"]?.ToString() ?? "",
      ["duration"] = WaveAHelpers.ReadInt(row["duration"]),
      ["createdAt"] = row["createdAt"]?.ToString() ?? "",
      ["updatedAt"] = row["updatedAt"]?.ToString() ?? "",
    };
    var notes = WaveAHelpers.ReadString(row["notes"]);
    if (!string.IsNullOrEmpty(notes)) booking["notes"] = notes;
    var metadata = WaveAHelpers.ParseStoredObject(row["metadata"]);
    if (metadata is not null) booking["metadata"] = metadata;
    return booking;
  }

  public static JsonArray GenerateTimeSlots(string date, int durationMinutes, IEnumerable<JsonObject> existingBookings)
  {
    var slots = new JsonArray();
    if (!DateTimeOffset.TryParse(date, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var parsedDay))
      return slots;
    var dayStart = new DateTimeOffset(parsedDay.Year, parsedDay.Month, parsedDay.Day, 0, 0, 0, TimeSpan.Zero);
    var slotDuration = durationMinutes > 0 ? Math.Min(durationMinutes, MaxBookingDurationMinutes) : 60;
    var bookingList = existingBookings.ToList();

    for (var hour = 8; hour < 20; hour++)
    {
      var slotStart = dayStart.AddHours(hour);
      var slotEnd = slotStart.AddMinutes(slotDuration);
      var overlaps = false;
      foreach (var b in bookingList)
      {
        if (WaveAHelpers.ReadString(b["status"]) == "cancelled") continue;
        if (!DateTimeOffset.TryParse(WaveAHelpers.ReadString(b["startTime"]) ?? "", CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var bStart)) continue;
        if (!DateTimeOffset.TryParse(WaveAHelpers.ReadString(b["endTime"]) ?? "", CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var bEnd)) continue;
        if (slotStart.ToUniversalTime() < bEnd.ToUniversalTime() && slotEnd.ToUniversalTime() > bStart.ToUniversalTime())
        {
          overlaps = true;
          break;
        }
      }
      slots.Add(new JsonObject
      {
        ["startTime"] = WaveAHelpers.IsoUtc(slotStart),
        ["endTime"] = WaveAHelpers.IsoUtc(slotEnd),
        ["available"] = !overlaps,
      });
    }
    return slots;
  }

  public async Task<ResourceHttpResult> BookAsync(string? userId, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "booking.error.unauthorized");
    var body = input ?? new JsonObject();
    var resourceType = WaveAHelpers.ReadString(body["resourceType"]);
    var resourceId = WaveAHelpers.ReadString(body["resourceId"]);
    var startTime = WaveAHelpers.ReadString(body["startTime"]);

    if (string.IsNullOrEmpty(resourceType) || string.IsNullOrEmpty(resourceId) || !IsValidDateString(startTime) || body["duration"] is null)
      return new(400, "booking.error.fieldsRequired");

    if (!WaveAHelpers.TryReadStrictInt(body["duration"], out var duration) || duration < 1 || duration > MaxBookingDurationMinutes)
      return new(400, "booking.error.invalidDuration");

    var endTime = ComputeEndTime(startTime!, duration);
    var existingRows = await database.FindMany(Table, WaveAHelpers.ToElement(new
    {
      where = new object[]
      {
        new { field = "resourceType", @operator = "=", value = resourceType },
        new { field = "resourceId", @operator = "=", value = resourceId },
        new { field = "startTime", @operator = "<", value = endTime },
        new { field = "endTime", @operator = ">", value = startTime! },
      },
    }));

    if (existingRows.OfType<JsonObject>().Any(b => WaveAHelpers.ReadString(b["status"]) != "cancelled"))
      return new(409, "booking.error.conflict");

    var created = await database.Create(Table, new JsonObject
    {
      ["userId"] = userId,
      ["resourceType"] = resourceType,
      ["resourceId"] = resourceId,
      ["status"] = "pending",
      ["startTime"] = startTime,
      ["endTime"] = endTime,
      ["duration"] = duration,
      ["notes"] = body["notes"]?.DeepClone(),
      ["metadata"] = body["metadata"] is JsonObject mo ? mo.ToJsonString() : null,
    });
    return new(201, null, ToBooking(created.Data!));
  }

  public async Task<ResourceHttpResult> CancelAsync(string? userId, string bookingId, JsonObject? input = null)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "booking.error.unauthorized");
    var row = await database.FindById(Table, bookingId);
    if (row is null) return new(404, "booking.error.notFound");
    if (row["userId"]?.ToString() != userId) return new(403, "booking.error.forbidden");

    var status = row["status"]?.ToString() ?? "";
    if (!StatusTransitions.TryGetValue(status, out var allowed) || !allowed.Contains("cancelled", StringComparer.Ordinal))
      return new(409, "booking.error.cannotCancel");

    var now = WaveAHelpers.IsoUtc(time.GetUtcNow());
    var metadata = ToBooking(row)["metadata"] is JsonObject existingMeta
      ? existingMeta.DeepClone().AsObject()
      : new JsonObject();
    var reason = WaveAHelpers.ReadString(input?["reason"]);
    if (!string.IsNullOrEmpty(reason)) metadata["cancellationReason"] = reason;
    var savedMeta = metadata.Count > 0 ? metadata.ToJsonString() : null;

    await database.UpdateById(Table, bookingId, new JsonObject
    {
      ["status"] = "cancelled",
      ["metadata"] = savedMeta,
      ["updatedAt"] = now,
    });
    var updated = row.DeepClone().AsObject();
    updated["status"] = "cancelled";
    updated["metadata"] = savedMeta;
    updated["updatedAt"] = now;
    return new(200, null, ToBooking(updated));
  }

  public async Task<ResourceHttpResult> ConfirmAsync(string? userId, string bookingId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "booking.error.unauthorized");
    var row = await database.FindById(Table, bookingId);
    if (row is null) return new(404, "booking.error.notFound");
    if (row["userId"]?.ToString() != userId) return new(403, "booking.error.forbidden");

    var status = row["status"]?.ToString() ?? "";
    if (!StatusTransitions.TryGetValue(status, out var allowed) || !allowed.Contains("confirmed", StringComparer.Ordinal))
      return new(409, "booking.error.cannotConfirm");

    var now = WaveAHelpers.IsoUtc(time.GetUtcNow());
    await database.UpdateById(Table, bookingId, new JsonObject { ["status"] = "confirmed", ["updatedAt"] = now });
    var updated = row.DeepClone().AsObject();
    updated["status"] = "confirmed";
    updated["updatedAt"] = now;
    return new(200, null, ToBooking(updated));
  }

  public async Task<ResourceHttpResult> CompleteAsync(string? userId, string bookingId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "booking.error.unauthorized");
    var row = await database.FindById(Table, bookingId);
    if (row is null) return new(404, "booking.error.notFound");
    if (row["userId"]?.ToString() != userId) return new(403, "booking.error.forbidden");

    var status = row["status"]?.ToString() ?? "";
    if (!StatusTransitions.TryGetValue(status, out var allowed) || !allowed.Contains("completed", StringComparer.Ordinal))
      return new(409, "booking.error.cannotComplete");

    var now = WaveAHelpers.IsoUtc(time.GetUtcNow());
    await database.UpdateById(Table, bookingId, new JsonObject { ["status"] = "completed", ["updatedAt"] = now });
    var updated = row.DeepClone().AsObject();
    updated["status"] = "completed";
    updated["updatedAt"] = now;
    return new(200, null, ToBooking(updated));
  }

  public async Task<ResourceHttpResult> RescheduleAsync(string? userId, string bookingId, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "booking.error.unauthorized");
    var body = input ?? new JsonObject();
    var startTime = WaveAHelpers.ReadString(body["startTime"]);
    if (!IsValidDateString(startTime)) return new(400, "booking.error.startTimeRequired");

    int? inputDuration = null;
    if (body.ContainsKey("duration") && body["duration"] is not null)
    {
      if (!WaveAHelpers.TryReadStrictInt(body["duration"], out var dur) || dur < 1 || dur > MaxBookingDurationMinutes)
        return new(400, "booking.error.invalidDuration");
      inputDuration = dur;
    }

    var row = await database.FindById(Table, bookingId);
    if (row is null) return new(404, "booking.error.notFound");
    if (row["userId"]?.ToString() != userId) return new(403, "booking.error.forbidden");

    var status = row["status"]?.ToString() ?? "";
    if (status is not ("pending" or "confirmed"))
      return new(409, "booking.error.cannotReschedule");

    var newDuration = inputDuration ?? WaveAHelpers.ReadInt(row["duration"]);
    var newEndTime = ComputeEndTime(startTime!, newDuration);

    var existingRows = await database.FindMany(Table, WaveAHelpers.ToElement(new
    {
      where = new object[]
      {
        new { field = "resourceType", @operator = "=", value = row["resourceType"]?.ToString() ?? "" },
        new { field = "resourceId", @operator = "=", value = row["resourceId"]?.ToString() ?? "" },
        new { field = "startTime", @operator = "<", value = newEndTime },
        new { field = "endTime", @operator = ">", value = startTime! },
      },
    }));

    if (existingRows.OfType<JsonObject>().Any(b => b["id"]?.ToString() != bookingId && WaveAHelpers.ReadString(b["status"]) != "cancelled"))
      return new(409, "booking.error.conflict");

    var now = WaveAHelpers.IsoUtc(time.GetUtcNow());
    await database.UpdateById(Table, bookingId, new JsonObject
    {
      ["startTime"] = startTime,
      ["endTime"] = newEndTime,
      ["duration"] = newDuration,
      ["updatedAt"] = now,
    });
    var updated = row.DeepClone().AsObject();
    updated["startTime"] = startTime;
    updated["endTime"] = newEndTime;
    updated["duration"] = newDuration;
    updated["updatedAt"] = now;
    return new(200, null, ToBooking(updated));
  }

  public async Task<ResourceHttpResult> CheckAvailabilityAsync(
    string? userId,
    string resourceType,
    string resourceId,
    string? date,
    int? duration = null)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "booking.error.unauthorized");
    if (!IsValidDateString(date)) return new(400, "booking.error.dateRequired");

    var effectiveDuration = duration is > 0 ? Math.Min(duration.Value, MaxBookingDurationMinutes) : 60;
    var parsedDay = DateTimeOffset.Parse(date!, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal);
    var dayStart = new DateTimeOffset(parsedDay.Year, parsedDay.Month, parsedDay.Day, 0, 0, 0, TimeSpan.Zero);
    var dayEnd = new DateTimeOffset(parsedDay.Year, parsedDay.Month, parsedDay.Day, 23, 59, 59, 999, TimeSpan.Zero);

    var bookingRows = await database.FindMany(Table, WaveAHelpers.ToElement(new
    {
      where = new object[]
      {
        new { field = "resourceType", @operator = "=", value = resourceType },
        new { field = "resourceId", @operator = "=", value = resourceId },
        new { field = "startTime", @operator = ">=", value = WaveAHelpers.IsoUtc(dayStart) },
        new { field = "startTime", @operator = "<=", value = WaveAHelpers.IsoUtc(dayEnd) },
      },
    }));

    return new(200, null, GenerateTimeSlots(date!, effectiveDuration, bookingRows.OfType<JsonObject>()));
  }

  public async Task<ResourceHttpResult> GetBookingsAsync(
    string? userId,
    string? status = null,
    string? from = null,
    string? to = null,
    int page = 1,
    int limit = 20)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "booking.error.unauthorized");
    var safePage = Math.Max(1, page);
    var safeLimit = Math.Min(100, Math.Max(1, limit));

    var where = new List<object> { new { field = "userId", @operator = "=", value = userId } };
    if (!string.IsNullOrEmpty(status) && BookingStatuses.Contains(status, StringComparer.Ordinal))
      where.Add(new { field = "status", @operator = "=", value = status });
    if (!string.IsNullOrEmpty(from))
      where.Add(new { field = "startTime", @operator = ">=", value = from });
    if (!string.IsNullOrEmpty(to))
      where.Add(new { field = "startTime", @operator = "<=", value = to });

    var total = await database.Count(Table, WaveAHelpers.ToElement(where));
    var rows = await database.FindMany(Table, WaveAHelpers.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "startTime", direction = "desc" } },
      limit = safeLimit,
      offset = (safePage - 1) * safeLimit,
    }));

    var data = new JsonArray();
    foreach (var r in rows.OfType<JsonObject>()) data.Add(ToBooking(r));
    return new(200, null, new JsonObject
    {
      ["data"] = data,
      ["total"] = total,
      ["page"] = safePage,
      ["limit"] = safeLimit,
    });
  }

  public async Task<ResourceHttpResult> GetByIdAsync(string? userId, string bookingId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "booking.error.unauthorized");
    var row = await database.FindById(Table, bookingId);
    if (row is null) return new(404, "booking.error.notFound");
    if (row["userId"]?.ToString() != userId) return new(403, "booking.error.forbidden");
    return new(200, null, ToBooking(row));
  }
}

// =========================================================================
// @molecule/api-resource-cart
// =========================================================================

public sealed class CartResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string CartsTable = "carts";
  public const string CartItemsTable = "cart_items";
  public const string CouponsTable = "coupons";

  readonly TimeProvider time = clock ?? TimeProvider.System;
  readonly SemaphoreSlim ownerGate = new(1, 1);

  static decimal SubtotalDecimal(IEnumerable<JsonObject> items)
  {
    decimal sum = 0m;
    foreach (var item in items)
    {
      var price = Convert.ToDecimal(WaveAHelpers.ReadDouble(item["price"]), CultureInfo.InvariantCulture);
      var qty = WaveAHelpers.ReadInt(item["quantity"]);
      sum += price * qty;
    }
    return sum;
  }

  static decimal DiscountDecimal(JsonObject? coupon, decimal subtotal)
  {
    if (coupon is null) return 0m;
    if (!WaveAHelpers.TryReadNumberOrNumericString(coupon["value"], out var rawVal) || rawVal < 0)
      return 0m;
    var val = Convert.ToDecimal(rawVal, CultureInfo.InvariantCulture);
    var type = WaveAHelpers.ReadString(coupon["type"]);
    var discount = type == "percentage"
      ? Math.Round(subtotal * val / 100m, 2, MidpointRounding.AwayFromZero)
      : val;
    return Math.Min(subtotal, discount);
  }

  public static JsonObject ToCartItem(JsonObject row)
  {
    var item = new JsonObject
    {
      ["id"] = row["id"]?.ToString() ?? "",
      ["productId"] = row["productId"]?.ToString() ?? "",
      ["name"] = row["name"]?.ToString() ?? "",
      ["price"] = WaveAHelpers.Num(WaveAHelpers.ReadDouble(row["price"])),
      ["quantity"] = WaveAHelpers.ReadInt(row["quantity"]),
    };
    var variantId = WaveAHelpers.ReadString(row["variantId"]);
    if (!string.IsNullOrEmpty(variantId)) item["variantId"] = variantId;
    var image = WaveAHelpers.ReadString(row["image"]);
    if (!string.IsNullOrEmpty(image)) item["image"] = image;
    var meta = WaveAHelpers.ParseStoredObject(row["metadata"]);
    if (meta is not null) item["metadata"] = meta;
    return item;
  }

  public static double ComputeSubtotal(IEnumerable<JsonObject> items) =>
    (double)SubtotalDecimal(items);

  public static double ComputeDiscount(JsonObject? coupon, double subtotal) =>
    (double)DiscountDecimal(coupon, Convert.ToDecimal(subtotal, CultureInfo.InvariantCulture));

  public static double ComputeTax(double taxableAmount) =>
    Math.Round(taxableAmount * 0.0, MidpointRounding.AwayFromZero) / 100.0;

  public static JsonObject AssembleCart(JsonObject cartRow, IEnumerable<JsonObject> itemRows)
  {
    var items = itemRows.Select(ToCartItem).ToList();
    var coupon = WaveAHelpers.ParseStoredObject(cartRow["coupon"]);
    var subtotal = SubtotalDecimal(items);
    var discount = DiscountDecimal(coupon, subtotal);
    var taxable = subtotal - discount;
    var tax = Convert.ToDecimal(ComputeTax((double)taxable), CultureInfo.InvariantCulture);
    var total = taxable + tax;

    var arr = new JsonArray();
    foreach (var i in items) arr.Add(i);

    var cart = new JsonObject
    {
      ["id"] = cartRow["id"]?.ToString() ?? "",
      ["userId"] = cartRow["userId"]?.ToString() ?? "",
      ["items"] = arr,
    };
    if (coupon is not null) cart["coupon"] = coupon;
    cart["subtotal"] = WaveAHelpers.Num(subtotal);
    cart["discount"] = WaveAHelpers.Num(discount);
    cart["tax"] = WaveAHelpers.Num(tax);
    cart["total"] = WaveAHelpers.Num(total);
    cart["updatedAt"] = cartRow["updatedAt"]?.ToString() ?? "";
    return cart;
  }

  Task<JsonObject?> FindCartAsync(string userId) =>
    database.FindOne(CartsTable, WaveAHelpers.ToElement(new[]
    {
      new { field = "userId", @operator = "=", value = userId },
    }));

  async Task<JsonObject> RequireCartAsync(string userId)
  {
    var existing = await FindCartAsync(userId);
    if (existing is not null) return existing;
    var created = await database.Create(CartsTable, new JsonObject { ["userId"] = userId });
    return created.Data!;
  }

  async Task<JsonObject> ReadCartAsync(JsonObject cartRow)
  {
    var items = await database.FindMany(CartItemsTable, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "cartId", @operator = "=", value = cartRow["id"]!.ToString() } },
      orderBy = new[]
      {
        new { field = "createdAt", direction = "asc" },
        new { field = "id", direction = "asc" },
      },
    }));
    return AssembleCart(cartRow, items.OfType<JsonObject>());
  }

  async Task<JsonObject> UpdateCartAsync(JsonObject cartRow, JsonObject? fields = null)
  {
    var patch = fields?.DeepClone().AsObject() ?? new JsonObject();
    patch["updatedAt"] = WaveAHelpers.IsoUtc(time.GetUtcNow());
    var id = cartRow["id"]!.ToString();
    await database.UpdateById(CartsTable, id, patch);
    var current = await database.FindOne(CartsTable, WaveAHelpers.ToElement(new[]
    {
      new { field = "id", @operator = "=", value = id },
    }));
    return await ReadCartAsync(current!);
  }

  public async Task<ResourceHttpResult> GetCartAsync(string? userId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "cart.error.unauthorized");
    await ownerGate.WaitAsync();
    try
    {
      var cart = await RequireCartAsync(userId);
      return new(200, null, await ReadCartAsync(cart));
    }
    finally
    {
      ownerGate.Release();
    }
  }

  public async Task<ResourceHttpResult> GetCartSummaryAsync(string? userId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "cart.error.unauthorized");
    await ownerGate.WaitAsync();
    try
    {
      var existing = await FindCartAsync(userId);
      if (existing is null)
      {
        return new(200, null, new JsonObject
        {
          ["itemCount"] = 0,
          ["uniqueItems"] = 0,
          ["subtotal"] = 0,
          ["total"] = 0,
        });
      }
      var cart = await ReadCartAsync(existing);
      var items = cart["items"]!.AsArray().OfType<JsonObject>().ToList();
      var itemCount = items.Sum(i => WaveAHelpers.ReadInt(i["quantity"]));
      return new(200, null, new JsonObject
      {
        ["itemCount"] = itemCount,
        ["uniqueItems"] = items.Count,
        ["subtotal"] = cart["subtotal"]!.DeepClone(),
        ["total"] = cart["total"]!.DeepClone(),
      });
    }
    finally
    {
      ownerGate.Release();
    }
  }

  public async Task<ResourceHttpResult> AddItemAsync(string? userId, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "cart.error.unauthorized");
    var body = input ?? new JsonObject();
    var productId = WaveAHelpers.ReadString(body["productId"]);
    var name = WaveAHelpers.ReadString(body["name"]);

    if (string.IsNullOrEmpty(productId) || string.IsNullOrEmpty(name)
      || body["price"] is null || body["quantity"] is null
      || (body.ContainsKey("variantId") && body["variantId"] is not null && WaveAHelpers.ReadString(body["variantId"]) is null)
      || (body.ContainsKey("image") && body["image"] is not null && WaveAHelpers.ReadString(body["image"]) is null)
      || (body.ContainsKey("metadata") && body["metadata"] is not null && body["metadata"] is not JsonObject))
    {
      return new(400, "cart.error.itemRequired");
    }

    if (!WaveAHelpers.TryReadDouble(body["price"], out var rawPrice) || rawPrice < 0 || rawPrice > 99_999_999.99)
      return new(400, "cart.error.invalidPrice");

    if (!WaveAHelpers.TryReadStrictInt(body["quantity"], out var qty) || qty < 1)
      return new(400, "cart.error.invalidQuantity");

    var variantRaw = WaveAHelpers.ReadString(body["variantId"]);
    var variant = string.IsNullOrEmpty(variantRaw) ? null : variantRaw;

    await ownerGate.WaitAsync();
    try
    {
      var cart = await RequireCartAsync(userId);
      var cartId = cart["id"]!.ToString();
      var where = new List<object>
      {
        new { field = "cartId", @operator = "=", value = cartId },
        new { field = "productId", @operator = "=", value = productId },
      };
      if (variant is null)
        where.Add(new { field = "variantId", @operator = "is_null" });
      else
        where.Add(new { field = "variantId", @operator = "=", value = variant });

      var existing = await database.FindOne(CartItemsTable, WaveAHelpers.ToElement(where));
      if (existing is not null)
      {
        long nextQty = (long)WaveAHelpers.ReadInt(existing["quantity"]) + qty;
        if (nextQty > int.MaxValue) return new(400, "cart.error.invalidQuantity");
        await database.UpdateById(CartItemsTable, existing["id"]!.ToString(), new JsonObject { ["quantity"] = (int)nextQty });
      }
      else
      {
        var roundedPrice = Math.Round(Convert.ToDecimal(rawPrice, CultureInfo.InvariantCulture), 2, MidpointRounding.AwayFromZero);
        await database.Create(CartItemsTable, new JsonObject
        {
          ["cartId"] = cartId,
          ["productId"] = productId,
          ["variantId"] = variant,
          ["name"] = name,
          ["price"] = WaveAHelpers.Num(roundedPrice),
          ["quantity"] = qty,
          ["image"] = WaveAHelpers.ReadString(body["image"]),
          ["metadata"] = body["metadata"] is JsonObject mo ? mo.ToJsonString() : null,
        });
      }
      return new(201, null, await UpdateCartAsync(cart));
    }
    finally
    {
      ownerGate.Release();
    }
  }

  public async Task<ResourceHttpResult> UpdateQuantityAsync(string? userId, string itemId, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "cart.error.unauthorized");
    var body = input ?? new JsonObject();
    if (!WaveAHelpers.TryReadStrictInt(body["quantity"], out var qty) || qty < 1)
      return new(400, "cart.error.invalidQuantity");

    await ownerGate.WaitAsync();
    try
    {
      var cart = await FindCartAsync(userId);
      if (cart is null) return new(404, "cart.error.notFound");
      var item = await database.FindById(CartItemsTable, itemId);
      if (item is null || item["cartId"]?.ToString() != cart["id"]?.ToString())
        return new(404, "cart.error.itemNotFound");

      await database.UpdateById(CartItemsTable, itemId, new JsonObject { ["quantity"] = qty });
      return new(200, null, await UpdateCartAsync(cart));
    }
    finally
    {
      ownerGate.Release();
    }
  }

  public async Task<ResourceHttpResult> RemoveItemAsync(string? userId, string itemId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "cart.error.unauthorized");
    await ownerGate.WaitAsync();
    try
    {
      var cart = await FindCartAsync(userId);
      if (cart is null) return new(404, "cart.error.notFound");
      var item = await database.FindById(CartItemsTable, itemId);
      if (item is null || item["cartId"]?.ToString() != cart["id"]?.ToString())
        return new(404, "cart.error.itemNotFound");

      await database.DeleteById(CartItemsTable, itemId);
      return new(200, null, await UpdateCartAsync(cart));
    }
    finally
    {
      ownerGate.Release();
    }
  }

  public async Task<ResourceHttpResult> ApplyCouponAsync(string? userId, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "cart.error.unauthorized");
    var code = WaveAHelpers.ReadString(input?["code"]);
    if (string.IsNullOrEmpty(code)) return new(400, "cart.error.couponCodeRequired");

    await ownerGate.WaitAsync();
    try
    {
      var coupon = await database.FindOne(CouponsTable, WaveAHelpers.ToElement(new object[]
      {
        new { field = "code", @operator = "=", value = code },
        new { field = "active", @operator = "=", value = true },
      }));
      if (coupon is null) return new(404, "cart.error.couponNotFound");

      var applied = new JsonObject
      {
        ["code"] = coupon["code"]?.ToString() ?? code,
        ["type"] = coupon["type"]?.ToString() ?? "fixed",
        ["value"] = WaveAHelpers.Num(WaveAHelpers.ReadDouble(coupon["value"])),
      };
      var cart = await RequireCartAsync(userId);
      return new(200, null, await UpdateCartAsync(cart, new JsonObject { ["coupon"] = applied.ToJsonString() }));
    }
    finally
    {
      ownerGate.Release();
    }
  }

  public async Task<ResourceHttpResult> RemoveCouponAsync(string? userId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "cart.error.unauthorized");
    await ownerGate.WaitAsync();
    try
    {
      var cart = await FindCartAsync(userId);
      if (cart is null) return new(404, "cart.error.notFound");
      return new(200, null, await UpdateCartAsync(cart, new JsonObject { ["coupon"] = null }));
    }
    finally
    {
      ownerGate.Release();
    }
  }

  public async Task<ResourceHttpResult> ClearCartAsync(string? userId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "cart.error.unauthorized");
    await ownerGate.WaitAsync();
    try
    {
      var cart = await FindCartAsync(userId);
      if (cart is not null)
      {
        var items = await database.FindMany(CartItemsTable, WaveAHelpers.ToElement(new
        {
          where = new[] { new { field = "cartId", @operator = "=", value = cart["id"]!.ToString() } },
        }));
        foreach (var item in items.OfType<JsonObject>())
          await database.DeleteById(CartItemsTable, item["id"]!.ToString());
        await database.UpdateById(CartsTable, cart["id"]!.ToString(), new JsonObject
        {
          ["coupon"] = null,
          ["updatedAt"] = WaveAHelpers.IsoUtc(time.GetUtcNow()),
        });
      }
      return new(204);
    }
    finally
    {
      ownerGate.Release();
    }
  }
}

// =========================================================================
// @molecule/api-resource-grade
// =========================================================================

public sealed record GradeScaleRung(string Letter, double MinPercent, double GpaPoints);
public sealed record GradeScale(string Name, IReadOnlyList<GradeScaleRung> Rungs);

public sealed class GradeResourceService(
  DatabaseApi database,
  TimeProvider? clock = null,
  Func<string, Task<bool>>? permissionCheck = null)
{
  public const string Table = "grades";
  public const string PermissionAction = "manage";
  public const string PermissionResource = "grade";
  public const string AdminPermission = "grade:manage";

  public static readonly GradeScale DefaultGradeScale = new("US 4.0 plus/minus",
  [
    new("A", 93, 4.0),
    new("A-", 90, 3.7),
    new("B+", 87, 3.3),
    new("B", 83, 3.0),
    new("B-", 80, 2.7),
    new("C+", 77, 2.3),
    new("C", 73, 2.0),
    new("C-", 70, 1.7),
    new("D+", 67, 1.3),
    new("D", 60, 1.0),
    new("F", 0, 0.0),
  ]);

  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static GradeScaleRung? ResolveRung(double percent, GradeScale scale)
  {
    foreach (var rung in scale.Rungs.OrderByDescending(r => r.MinPercent))
    {
      if (percent >= rung.MinPercent) return rung;
    }
    return null;
  }

  public static string? ResolveLetter(double percent, GradeScale scale) =>
    ResolveRung(percent, scale)?.Letter;

  public static double? ToPercent(double scorePoints, double maxPoints) =>
    maxPoints <= 0 ? null : (scorePoints / maxPoints) * 100.0;

  public static GradeScale? ParseGradeScale(JsonObject? node)
  {
    if (node is null || node["rungs"] is not JsonArray rungsArr) return null;
    var rungs = new List<GradeScaleRung>();
    foreach (var item in rungsArr.OfType<JsonObject>())
    {
      var letter = WaveAHelpers.ReadString(item["letter"]);
      if (letter is null || !WaveAHelpers.TryReadDouble(item["minPercent"], out var minPct) || !WaveAHelpers.TryReadDouble(item["gpaPoints"], out var gpa))
        continue;
      rungs.Add(new GradeScaleRung(letter, minPct, gpa));
    }
    return new GradeScale(WaveAHelpers.ReadString(node["name"]) ?? "", rungs);
  }

  public async Task<bool> IsGradeAdminAsync(ResourceSession? session)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return false;
    if (session.IsAdmin || session.Role == "admin") return true;
    if (session.Roles is not null && session.Roles.Contains("admin", StringComparer.Ordinal)) return true;
    if (session.Permissions is not null &&
        (session.Permissions.Contains("admin", StringComparer.Ordinal) || session.Permissions.Contains(AdminPermission, StringComparer.Ordinal)))
      return true;
    if (permissionCheck is not null)
    {
      try { return await permissionCheck(session.UserId); }
      catch { return false; }
    }
    return false;
  }

  public async Task<JsonObject?> GetCourseAverageAsync(string enrollmentId, GradeScale? scale = null)
  {
    var grades = await database.FindMany(Table, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "enrollmentId", @operator = "=", value = enrollmentId } },
    }));
    var list = grades.OfType<JsonObject>().ToList();
    if (list.Count == 0) return null;

    double earned = 0;
    double possible = 0;
    foreach (var g in list)
    {
      earned += WaveAHelpers.ReadDouble(g["scorePoints"]);
      possible += WaveAHelpers.ReadDouble(g["maxPoints"]);
    }
    double? avg = possible > 0 ? (earned / possible) * 100.0 : null;
    var letter = avg.HasValue && scale is not null ? ResolveLetter(avg.Value, scale) : null;

    return new JsonObject
    {
      ["enrollmentId"] = enrollmentId,
      ["userId"] = list[0]["userId"]?.ToString() ?? "",
      ["courseId"] = list[0]["courseId"]?.ToString() ?? "",
      ["earnedPoints"] = WaveAHelpers.Num(earned),
      ["possiblePoints"] = WaveAHelpers.Num(possible),
      ["averagePercent"] = avg.HasValue ? WaveAHelpers.Num(avg.Value) : null,
      ["letter"] = letter,
      ["gradeCount"] = list.Count,
    };
  }

  public async Task<JsonObject?> GetGpaAsync(string userId, GradeScale scale)
  {
    var grades = await database.FindMany(Table, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "userId", @operator = "=", value = userId } },
    }));
    var list = grades.OfType<JsonObject>().ToList();
    if (list.Count == 0) return null;

    var buckets = new Dictionary<string, (double Earned, double Possible)>(StringComparer.Ordinal);
    var order = new List<string>();
    foreach (var g in list)
    {
      var cid = g["courseId"]?.ToString() ?? "";
      if (!buckets.TryGetValue(cid, out var b))
      {
        b = (0, 0);
        order.Add(cid);
      }
      buckets[cid] = (b.Earned + WaveAHelpers.ReadDouble(g["scorePoints"]), b.Possible + WaveAHelpers.ReadDouble(g["maxPoints"]));
    }

    double totalPoints = 0;
    var courseCount = 0;
    foreach (var cid in order)
    {
      var (earned, possible) = buckets[cid];
      if (possible <= 0) continue;
      var rung = ResolveRung((earned / possible) * 100.0, scale);
      if (rung is null) continue;
      totalPoints += rung.GpaPoints;
      courseCount++;
    }
    if (courseCount == 0) return null;

    return new JsonObject
    {
      ["userId"] = userId,
      ["gpa"] = WaveAHelpers.Num(totalPoints / courseCount),
      ["courseCount"] = courseCount,
    };
  }

  public async Task<JsonObject?> GetTranscriptAsync(string userId, GradeScale? scale = null)
  {
    var grades = await database.FindMany(Table, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "userId", @operator = "=", value = userId } },
      orderBy = new[] { new { field = "postedAt", direction = "asc" } },
    }));
    var list = grades.OfType<JsonObject>().ToList();
    if (list.Count == 0) return null;

    var byCourse = new Dictionary<string, (double Earned, double Possible, int Count, string EnrollmentId)>(StringComparer.Ordinal);
    var order = new List<string>();
    foreach (var g in list)
    {
      var cid = g["courseId"]?.ToString() ?? "";
      if (!byCourse.TryGetValue(cid, out var b))
      {
        b = (0, 0, 0, g["enrollmentId"]?.ToString() ?? "");
        order.Add(cid);
      }
      byCourse[cid] = (
        b.Earned + WaveAHelpers.ReadDouble(g["scorePoints"]),
        b.Possible + WaveAHelpers.ReadDouble(g["maxPoints"]),
        b.Count + 1,
        b.EnrollmentId);
    }

    var lines = new JsonArray();
    double totalGpaPoints = 0;
    var gpaCourseCount = 0;
    foreach (var cid in order)
    {
      var (earned, possible, count, enrollmentId) = byCourse[cid];
      double? avg = possible > 0 ? (earned / possible) * 100.0 : null;
      var rung = avg.HasValue && scale is not null ? ResolveRung(avg.Value, scale) : null;
      lines.Add(new JsonObject
      {
        ["courseId"] = cid,
        ["enrollmentId"] = enrollmentId,
        ["averagePercent"] = avg.HasValue ? WaveAHelpers.Num(avg.Value) : null,
        ["letter"] = rung?.Letter,
        ["gradeCount"] = count,
      });
      if (rung is not null)
      {
        totalGpaPoints += rung.GpaPoints;
        gpaCourseCount++;
      }
    }

    return new JsonObject
    {
      ["userId"] = userId,
      ["lines"] = lines,
      ["gpa"] = gpaCourseCount > 0 ? WaveAHelpers.Num(totalGpaPoints / gpaCourseCount) : null,
    };
  }

  public async Task<ResourceHttpResult> CreateAsync(ResourceSession? session, JsonObject? input)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    if (!await IsGradeAdminAsync(session)) return new(403, "grade.error.forbidden");

    var body = input ?? new JsonObject();
    var enrollmentId = WaveAHelpers.CanonicalUuid(WaveAHelpers.ReadString(body["enrollmentId"]));
    var assignmentId = WaveAHelpers.CanonicalUuid(WaveAHelpers.ReadString(body["assignmentId"]));
    var studentId = WaveAHelpers.CanonicalUuid(WaveAHelpers.ReadString(body["userId"]));
    var courseId = WaveAHelpers.CanonicalUuid(WaveAHelpers.ReadString(body["courseId"]));

    if (enrollmentId.Length == 0 || assignmentId.Length == 0 || studentId.Length == 0 || courseId.Length == 0)
      return new(400, "grade.error.foreignKeysRequired");

    if (!WaveAHelpers.TryReadDouble(body["scorePoints"], out var scorePoints) ||
        !WaveAHelpers.TryReadDouble(body["maxPoints"], out var maxPoints))
      return new(400, "grade.error.scoreNumeric");

    if (maxPoints <= 0) return new(400, "grade.error.maxPointsPositive");
    if (scorePoints < 0 || scorePoints > maxPoints) return new(400, "grade.error.scoreOutOfRange");

    var existing = await database.FindOne(Table, WaveAHelpers.ToElement(new[]
    {
      new { field = "enrollmentId", @operator = "=", value = enrollmentId },
    }));
    if (existing is not null && (existing["userId"]?.ToString() != studentId || existing["courseId"]?.ToString() != courseId))
      return new(400, "grade.error.invalidEnrollment");

    var duplicate = await database.FindOne(Table, WaveAHelpers.ToElement(new[]
    {
      new { field = "enrollmentId", @operator = "=", value = enrollmentId },
      new { field = "assignmentId", @operator = "=", value = assignmentId },
    }));
    if (duplicate is not null) return new(409, "grade.error.duplicate");

    var scale = ParseGradeScale(body["scale"] as JsonObject);
    var pct = ToPercent(scorePoints, maxPoints);
    var letter = pct.HasValue && scale is not null ? ResolveLetter(pct.Value, scale) : null;
    var now = WaveAHelpers.IsoUtc(time.GetUtcNow());

    var created = await database.Create(Table, new JsonObject
    {
      ["enrollmentId"] = enrollmentId,
      ["assignmentId"] = assignmentId,
      ["userId"] = studentId,
      ["courseId"] = courseId,
      ["scorePoints"] = WaveAHelpers.Num(scorePoints),
      ["maxPoints"] = WaveAHelpers.Num(maxPoints),
      ["letter"] = letter,
      ["comment"] = body["comment"]?.DeepClone(),
      ["postedAt"] = now,
    });
    return new(201, null, created.Data);
  }

  public async Task<ResourceHttpResult> UpdateAsync(ResourceSession? session, string id, JsonObject? input)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    if (!await IsGradeAdminAsync(session)) return new(403, "grade.error.forbidden");

    var grade = await database.FindById(Table, id);
    if (grade is null) return new(404, "grade.error.notFound");

    var body = input ?? new JsonObject();
    double nextScore = WaveAHelpers.ReadDouble(grade["scorePoints"]);
    double nextMax = WaveAHelpers.ReadDouble(grade["maxPoints"]);
    if (body.ContainsKey("scorePoints") && body["scorePoints"] is not null)
    {
      if (!WaveAHelpers.TryReadDouble(body["scorePoints"], out nextScore))
        return new(400, "grade.error.scoreNumeric");
    }
    if (body.ContainsKey("maxPoints") && body["maxPoints"] is not null)
    {
      if (!WaveAHelpers.TryReadDouble(body["maxPoints"], out nextMax))
        return new(400, "grade.error.scoreNumeric");
    }

    if (nextMax <= 0) return new(400, "grade.error.maxPointsPositive");
    if (nextScore < 0 || nextScore > nextMax) return new(400, "grade.error.scoreOutOfRange");

    var patch = new JsonObject { ["updatedAt"] = WaveAHelpers.IsoUtc(time.GetUtcNow()) };
    if (body.ContainsKey("scorePoints") && body["scorePoints"] is not null) patch["scorePoints"] = WaveAHelpers.Num(nextScore);
    if (body.ContainsKey("maxPoints") && body["maxPoints"] is not null) patch["maxPoints"] = WaveAHelpers.Num(nextMax);
    if (body.ContainsKey("comment")) patch["comment"] = body["comment"]?.DeepClone();

    var scale = ParseGradeScale(body["scale"] as JsonObject);
    if (scale is not null)
    {
      var pct = ToPercent(nextScore, nextMax);
      patch["letter"] = pct.HasValue ? ResolveLetter(pct.Value, scale) : null;
    }

    var updated = await database.UpdateById(Table, id, patch);
    return new(200, null, updated.Data);
  }

  public async Task<ResourceHttpResult> DeleteAsync(ResourceSession? session, string id)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    if (!await IsGradeAdminAsync(session)) return new(403, "grade.error.forbidden");
    var res = await database.DeleteById(Table, id);
    return res.Affected == 0 ? new(404, "grade.error.notFound") : new(204);
  }

  public async Task<ResourceHttpResult> ListAsync(
    ResourceSession? session,
    string? enrollmentId = null,
    string? userId = null,
    string? courseId = null,
    string? assignmentId = null,
    int page = 1,
    int perPage = 20)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    var safePage = Math.Max(1, page);
    var safePerPage = Math.Min(100, Math.Max(1, perPage));
    var isAdmin = await IsGradeAdminAsync(session);

    var where = new List<object>();
    if (!string.IsNullOrEmpty(enrollmentId)) where.Add(new { field = "enrollmentId", @operator = "=", value = enrollmentId });
    if (isAdmin)
    {
      if (!string.IsNullOrEmpty(userId)) where.Add(new { field = "userId", @operator = "=", value = userId });
    }
    else
    {
      where.Add(new { field = "userId", @operator = "=", value = session.UserId });
    }
    if (!string.IsNullOrEmpty(courseId)) where.Add(new { field = "courseId", @operator = "=", value = courseId });
    if (!string.IsNullOrEmpty(assignmentId)) where.Add(new { field = "assignmentId", @operator = "=", value = assignmentId });

    var grades = await database.FindMany(Table, WaveAHelpers.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "postedAt", direction = "desc" } },
      limit = safePerPage,
      offset = (safePage - 1) * safePerPage,
    }));
    return new(200, null, new JsonObject
    {
      ["data"] = grades,
      ["page"] = safePage,
      ["perPage"] = safePerPage,
    });
  }

  public async Task<ResourceHttpResult> ReadAsync(ResourceSession? session, string id)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    var grade = await database.FindById(Table, id);
    if (grade is null) return new(404, "grade.error.notFound");
    if (grade["userId"]?.ToString() != session.UserId && !await IsGradeAdminAsync(session))
      return new(403, "grade.error.forbidden");
    return new(200, null, grade);
  }

  public async Task<ResourceHttpResult> CourseAverageHandlerAsync(ResourceSession? session, string enrollmentId, bool rawScale = false)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    var avg = await GetCourseAverageAsync(enrollmentId, rawScale ? null : DefaultGradeScale);
    if (avg is null) return new(404, "grade.error.noGrades");
    if (avg["userId"]?.ToString() != session.UserId && !await IsGradeAdminAsync(session))
      return new(403, "grade.error.forbidden");
    return new(200, null, avg);
  }

  public async Task<ResourceHttpResult> GpaHandlerAsync(ResourceSession? session, string targetUserId)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    if (targetUserId != session.UserId && !await IsGradeAdminAsync(session))
      return new(403, "grade.error.forbidden");
    var gpa = await GetGpaAsync(targetUserId, DefaultGradeScale);
    return gpa is null ? new(404, "grade.error.noGrades") : new(200, null, gpa);
  }

  public async Task<ResourceHttpResult> TranscriptHandlerAsync(ResourceSession? session, string targetUserId, bool rawScale = false)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    if (targetUserId != session.UserId && !await IsGradeAdminAsync(session))
      return new(403, "grade.error.forbidden");
    var transcript = await GetTranscriptAsync(targetUserId, rawScale ? null : DefaultGradeScale);
    return transcript is null ? new(404, "grade.error.noGrades") : new(200, null, transcript);
  }
}

// =========================================================================
// @molecule/api-resource-inventory
// =========================================================================

public sealed class InventoryStockAdjustmentException(int status, string key, string message) : Exception(message)
{
  public int Status { get; } = status;
  public string Key { get; } = key;
}

public sealed class InventoryResourceService(DatabaseApi database)
{
  public const string StockTable = "inventory_stock";
  public const string ReservationsTable = "inventory_reservations";
  public const string MovementsTable = "inventory_movements";
  public const string PermissionAction = "manage";
  public const string PermissionResource = "inventory";
  public const string AdminPermission = "inventory:manage";
  public const int MaxStock = int.MaxValue;

  readonly SemaphoreSlim writeGate = new(1, 1);

  public static bool IsInventoryAdmin(ResourceSession? session)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return false;
    if (session.IsAdmin || session.Role == "admin") return true;
    if (session.Roles is not null && session.Roles.Contains("admin", StringComparer.Ordinal)) return true;
    if (session.Permissions is not null &&
        (session.Permissions.Contains("admin", StringComparer.Ordinal) || session.Permissions.Contains(AdminPermission, StringComparer.Ordinal)))
      return true;
    return false;
  }

  public static bool ValidAdjustment(JsonObject? input)
  {
    if (input is null) return false;
    if (!WaveAHelpers.TryReadStrictLong(input["quantity"], out var qty) || Math.Abs(qty) > MaxStock) return false;
    var type = WaveAHelpers.ReadString(input["type"]);
    if (type is not ("add" or "remove" or "set")) return false;
    if (input.ContainsKey("variantId") && input["variantId"] is not null && WaveAHelpers.ReadString(input["variantId"]) is null) return false;
    if (input.ContainsKey("reason") && input["reason"] is not null && WaveAHelpers.ReadString(input["reason"]) is null) return false;
    return true;
  }

  public static JsonObject ToStockInfo(JsonObject row)
  {
    var total = WaveAHelpers.ReadInt(row["total"]);
    var reserved = WaveAHelpers.ReadInt(row["reserved"]);
    var threshold = WaveAHelpers.ReadInt(row["lowStockThreshold"]);
    var available = total - reserved;
    var info = new JsonObject
    {
      ["productId"] = row["productId"]?.ToString() ?? "",
      ["available"] = available,
      ["reserved"] = reserved,
      ["total"] = total,
      ["lowStockThreshold"] = threshold,
      ["isLowStock"] = available <= threshold,
    };
    var variantId = WaveAHelpers.ReadString(row["variantId"]);
    if (!string.IsNullOrEmpty(variantId)) info["variantId"] = variantId;
    return info;
  }

  public static JsonObject ToReservation(JsonObject row)
  {
    var res = new JsonObject
    {
      ["id"] = row["id"]?.ToString() ?? "",
      ["productId"] = row["productId"]?.ToString() ?? "",
      ["quantity"] = WaveAHelpers.ReadInt(row["quantity"]),
      ["orderId"] = row["orderId"]?.ToString() ?? "",
      ["createdAt"] = row["createdAt"]?.ToString() ?? "",
    };
    var variantId = WaveAHelpers.ReadString(row["variantId"]);
    if (!string.IsNullOrEmpty(variantId)) res["variantId"] = variantId;
    var userId = WaveAHelpers.ReadString(row["userId"]);
    if (!string.IsNullOrEmpty(userId)) res["userId"] = userId;
    return res;
  }

  public static JsonObject ToStockMovement(JsonObject row)
  {
    var m = new JsonObject
    {
      ["id"] = row["id"]?.ToString() ?? "",
      ["productId"] = row["productId"]?.ToString() ?? "",
      ["type"] = row["type"]?.ToString() ?? "",
      ["quantity"] = WaveAHelpers.ReadInt(row["quantity"]),
      ["createdAt"] = row["createdAt"]?.ToString() ?? "",
    };
    var variantId = WaveAHelpers.ReadString(row["variantId"]);
    if (!string.IsNullOrEmpty(variantId)) m["variantId"] = variantId;
    var reason = WaveAHelpers.ReadString(row["reason"]);
    if (!string.IsNullOrEmpty(reason)) m["reason"] = reason;
    var referenceId = WaveAHelpers.ReadString(row["referenceId"]);
    if (!string.IsNullOrEmpty(referenceId)) m["referenceId"] = referenceId;
    return m;
  }

  public static JsonObject ToLowStockAlert(JsonObject row)
  {
    var alert = new JsonObject
    {
      ["productId"] = row["productId"]?.ToString() ?? "",
      ["available"] = WaveAHelpers.ReadInt(row["total"]) - WaveAHelpers.ReadInt(row["reserved"]),
      ["threshold"] = WaveAHelpers.ReadInt(row["lowStockThreshold"]),
    };
    var variantId = WaveAHelpers.ReadString(row["variantId"]);
    if (!string.IsNullOrEmpty(variantId)) alert["variantId"] = variantId;
    return alert;
  }

  static JsonElement StockWhere(string productId, string? variantId)
  {
    var conds = new List<object> { new { field = "productId", @operator = "=", value = productId } };
    if (variantId is null)
      conds.Add(new { field = "variantId", @operator = "is_null" });
    else
      conds.Add(new { field = "variantId", @operator = "=", value = variantId });
    return WaveAHelpers.ToElement(conds);
  }

  public async Task<JsonObject> AdjustStockAsync(string productId, JsonObject input)
  {
    var variantId = WaveAHelpers.ReadString(input["variantId"]);
    var type = WaveAHelpers.ReadString(input["type"])!;
    var count = WaveAHelpers.ReadInt(input["quantity"]);
    var reason = WaveAHelpers.ReadString(input["reason"]);

    await writeGate.WaitAsync();
    try
    {
      var row = await database.FindOne(StockTable, StockWhere(productId, variantId));
      long previous = row is not null ? WaveAHelpers.ReadInt(row["total"]) : 0L;
      long total = type switch
      {
        "add" => previous + count,
        "remove" => row is not null ? previous - count : 0L,
        _ => count,
      };
      if (total > MaxStock)
        throw new InventoryStockAdjustmentException(400, "inventory.error.invalidAdjustment", "Stock exceeds the supported quantity");

      if (row is not null && total < WaveAHelpers.ReadInt(row["reserved"]))
      {
        if (type == "set")
          throw new InventoryStockAdjustmentException(409, "inventory.error.insufficientStockSet", "Cannot set: value is below reserved quantity");
        throw new InventoryStockAdjustmentException(409, "inventory.error.insufficientStock", "Cannot remove: would drop below reserved quantity");
      }

      if (row is not null)
      {
        var updated = await database.UpdateById(StockTable, row["id"]!.ToString(), new JsonObject { ["total"] = (int)total });
        row = updated.Data ?? row.DeepClone().AsObject();
        row["total"] = (int)total;
      }
      else
      {
        var created = await database.Create(StockTable, new JsonObject
        {
          ["productId"] = productId,
          ["variantId"] = variantId,
          ["total"] = (int)total,
          ["reserved"] = 0,
          ["lowStockThreshold"] = 10,
        });
        row = created.Data!;
      }

      var movementQty = type == "add" ? count : type == "remove" ? -count : (int)total;
      await database.Create(MovementsTable, new JsonObject
      {
        ["productId"] = productId,
        ["variantId"] = variantId,
        ["type"] = "adjustment",
        ["quantity"] = movementQty,
        ["reason"] = reason,
        ["referenceId"] = null,
      });

      return ToStockInfo(row);
    }
    finally
    {
      writeGate.Release();
    }
  }

  public async Task<ResourceHttpResult> GetStockAsync(ResourceSession? session, string productId, string? variantId = null)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    var row = await database.FindOne(StockTable, StockWhere(productId, variantId));
    return row is null ? new(404, "inventory.error.stockNotFound") : new(200, null, ToStockInfo(row));
  }

  public async Task<ResourceHttpResult> UpdateStockAsync(ResourceSession? session, string productId, JsonObject? input)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    if (!IsInventoryAdmin(session)) return new(403, "inventory.error.forbidden");
    if (!ValidAdjustment(input)) return new(400, "inventory.error.invalidAdjustment");
    if (WaveAHelpers.ReadInt(input!["quantity"]) < 0) return new(400, "inventory.error.negativeQuantity");

    try
    {
      return new(200, null, await AdjustStockAsync(productId, input!));
    }
    catch (InventoryStockAdjustmentException ex)
    {
      return new(ex.Status, ex.Key);
    }
  }

  public async Task<ResourceHttpResult> BulkUpdateAsync(ResourceSession? session, JsonObject? input)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    if (!IsInventoryAdmin(session)) return new(403, "inventory.error.forbidden");
    if (input?["adjustments"] is not JsonArray adjustments || adjustments.Count == 0)
      return new(400, "inventory.error.adjustmentsRequired");

    var results = new JsonArray();
    var succeeded = 0;
    foreach (var node in adjustments)
    {
      var adj = node as JsonObject;
      var pid = WaveAHelpers.ReadString(adj?["productId"]) ?? "unknown";
      var vid = WaveAHelpers.ReadString(adj?["variantId"]);
      var entry = new JsonObject { ["productId"] = pid };
      if (vid is not null) entry["variantId"] = vid;

      if (!ValidAdjustment(adj) || string.IsNullOrEmpty(WaveAHelpers.ReadString(adj?["productId"])) || WaveAHelpers.ReadInt(adj!["quantity"]) < 0)
      {
        entry["success"] = false;
        entry["error"] = "Invalid adjustment parameters";
        results.Add(entry);
        continue;
      }

      try
      {
        var stock = await AdjustStockAsync(pid, adj!);
        entry["success"] = true;
        entry["stock"] = stock;
        succeeded++;
        results.Add(entry);
      }
      catch (InventoryStockAdjustmentException ex)
      {
        entry["success"] = false;
        entry["error"] = ex.Key switch
        {
          "inventory.error.insufficientStock" => "Would drop below reserved quantity",
          "inventory.error.insufficientStockSet" => "Value is below reserved quantity",
          _ => "Invalid adjustment parameters",
        };
        results.Add(entry);
      }
    }

    return new(200, null, new JsonObject
    {
      ["total"] = adjustments.Count,
      ["succeeded"] = succeeded,
      ["failed"] = adjustments.Count - succeeded,
      ["results"] = results,
    });
  }

  public async Task<ResourceHttpResult> ReserveAsync(ResourceSession? session, string productId, JsonObject? input, string? variantId = null)
  {
    var userId = session?.UserId;
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    var body = input ?? new JsonObject();
    if (!WaveAHelpers.TryReadStrictInt(body["quantity"], out var qty) || qty < 1)
      return new(400, "inventory.error.invalidQuantity");
    var orderId = WaveAHelpers.ReadString(body["orderId"]);
    if (string.IsNullOrEmpty(orderId)) return new(400, "inventory.error.orderIdRequired");

    await writeGate.WaitAsync();
    try
    {
      var row = await database.FindOne(StockTable, StockWhere(productId, variantId));
      if (row is null) return new(404, "inventory.error.stockNotFound");
      var total = WaveAHelpers.ReadInt(row["total"]);
      var reserved = WaveAHelpers.ReadInt(row["reserved"]);
      if (qty > total - reserved) return new(409, "inventory.error.insufficientAvailable");

      var reservation = await database.Create(ReservationsTable, new JsonObject
      {
        ["productId"] = productId,
        ["variantId"] = variantId,
        ["quantity"] = qty,
        ["orderId"] = orderId,
        ["userId"] = userId,
      });
      await database.UpdateById(StockTable, row["id"]!.ToString(), new JsonObject { ["reserved"] = reserved + qty });
      await database.Create(MovementsTable, new JsonObject
      {
        ["productId"] = productId,
        ["variantId"] = variantId,
        ["type"] = "reservation",
        ["quantity"] = -qty,
        ["reason"] = null,
        ["referenceId"] = orderId,
      });
      return new(201, null, ToReservation(reservation.Data!));
    }
    finally
    {
      writeGate.Release();
    }
  }

  async Task<ResourceHttpResult> SettleAsync(ResourceSession? session, string reservationId, bool confirm)
  {
    var actor = session?.UserId;
    if (string.IsNullOrEmpty(actor)) return new(401, "resource.error.unauthorized");
    var isAdmin = IsInventoryAdmin(session);

    await writeGate.WaitAsync();
    try
    {
      var reservation = await database.FindById(ReservationsTable, reservationId);
      if (reservation is null) return new(404, "inventory.error.reservationNotFound");
      var owner = WaveAHelpers.ReadString(reservation["userId"]);
      if (owner != actor && !isAdmin) return new(403, "inventory.error.reservationForbidden");

      var productId = reservation["productId"]!.ToString();
      var variantId = WaveAHelpers.ReadString(reservation["variantId"]);
      var qty = WaveAHelpers.ReadInt(reservation["quantity"]);

      var stock = await database.FindOne(StockTable, StockWhere(productId, variantId));
      if (stock is not null)
      {
        var nextReserved = Math.Max(0, WaveAHelpers.ReadInt(stock["reserved"]) - qty);
        var patch = new JsonObject { ["reserved"] = nextReserved };
        if (confirm) patch["total"] = Math.Max(nextReserved, WaveAHelpers.ReadInt(stock["total"]) - qty);
        await database.UpdateById(StockTable, stock["id"]!.ToString(), patch);
      }

      await database.Create(MovementsTable, new JsonObject
      {
        ["productId"] = productId,
        ["variantId"] = variantId,
        ["type"] = confirm ? "confirmation" : "release",
        ["quantity"] = confirm ? -qty : qty,
        ["reason"] = null,
        ["referenceId"] = reservationId,
      });
      await database.DeleteById(ReservationsTable, reservationId);
      return new(204);
    }
    finally
    {
      writeGate.Release();
    }
  }

  public Task<ResourceHttpResult> ConfirmAsync(ResourceSession? session, string reservationId) =>
    SettleAsync(session, reservationId, confirm: true);

  public Task<ResourceHttpResult> ReleaseAsync(ResourceSession? session, string reservationId) =>
    SettleAsync(session, reservationId, confirm: false);

  public async Task<ResourceHttpResult> GetAlertsAsync(ResourceSession? session, double? customThreshold = null)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    var rows = await database.FindMany(StockTable, WaveAHelpers.ToElement(new { }));
    var alerts = new JsonArray();
    foreach (var row in rows.OfType<JsonObject>())
    {
      var available = WaveAHelpers.ReadInt(row["total"]) - WaveAHelpers.ReadInt(row["reserved"]);
      var threshold = customThreshold ?? WaveAHelpers.ReadInt(row["lowStockThreshold"]);
      if (available <= threshold) alerts.Add(ToLowStockAlert(row));
    }
    return new(200, null, alerts);
  }

  public async Task<ResourceHttpResult> GetMovementsAsync(ResourceSession? session, string productId, int page = 1, int limit = 20)
  {
    if (session is null || string.IsNullOrEmpty(session.UserId)) return new(401, "resource.error.unauthorized");
    var safePage = Math.Max(1, page);
    var safeLimit = Math.Min(100, Math.Max(1, limit));
    var where = new[] { new { field = "productId", @operator = "=", value = productId } };

    var rows = await database.FindMany(MovementsTable, WaveAHelpers.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "createdAt", direction = "desc" } },
      limit = safeLimit,
      offset = (safePage - 1) * safeLimit,
    }));
    var total = await database.Count(MovementsTable, WaveAHelpers.ToElement(where));
    var data = new JsonArray();
    foreach (var r in rows.OfType<JsonObject>()) data.Add(ToStockMovement(r));
    return new(200, null, new JsonObject
    {
      ["data"] = data,
      ["total"] = total,
      ["page"] = safePage,
      ["limit"] = safeLimit,
    });
  }
}

// =========================================================================
// @molecule/api-resource-message
// =========================================================================

public sealed class MessageResourceService(DatabaseApi database, TimeProvider? clock = null, IRealtime? realtime = null)
{
  public const string ThreadsTable = "message_threads";
  public const string MessagesTable = "messages";
  public const string EventMessageSent = "message:sent";
  public const string EventMessageRead = "message:read";
  public const int DefaultPageSize = 50;
  public const int MaxPageSize = 200;

  readonly TimeProvider time = clock ?? TimeProvider.System;

  public static string ThreadRoomId(string threadId) => $"thread:{threadId}";

  public static (string ParticipantAId, string ParticipantBId) CanonicaliseParticipants(string a, string b)
  {
    if (string.Equals(a, b, StringComparison.Ordinal))
      throw new InvalidOperationException("Cannot create a 1:1 thread with the same participant on both sides");
    return string.CompareOrdinal(a, b) < 0 ? (a, b) : (b, a);
  }

  public static bool ValidateCreateThread(JsonObject? input)
  {
    var pid = WaveAHelpers.ReadString(input?["participantId"]);
    return !string.IsNullOrEmpty(pid) && pid.Length <= 255;
  }

  static bool IsValidMessageBody(JsonNode? node)
  {
    var s = WaveAHelpers.ReadString(node);
    return !string.IsNullOrEmpty(s) && s.Length <= 10_000 && !string.IsNullOrWhiteSpace(s);
  }

  public static bool ValidateSendMessage(JsonObject? input)
  {
    if (input is null || !IsValidMessageBody(input["body"])) return false;
    if (input.ContainsKey("attachments") && input["attachments"] is not null)
    {
      if (input["attachments"] is not JsonArray arr || arr.Count > 20) return false;
      foreach (var item in arr)
      {
        if (item is not JsonObject att) return false;
        var url = WaveAHelpers.ReadString(att["url"]);
        var mime = WaveAHelpers.ReadString(att["mime"]);
        if (string.IsNullOrEmpty(url) || url.Length > 2048 || !Uri.TryCreate(url, UriKind.Absolute, out _)) return false;
        if (string.IsNullOrEmpty(mime) || mime.Length > 255) return false;
      }
    }
    return true;
  }

  public static bool ValidateEditMessage(JsonObject? input) =>
    input is not null && IsValidMessageBody(input["body"]);

  static JsonObject NormalizeMessage(JsonObject msg)
  {
    var copy = msg.DeepClone().AsObject();
    if (copy["attachments"] is JsonValue jv && jv.TryGetValue<string>(out var raw))
    {
      try { copy["attachments"] = JsonNode.Parse(raw) as JsonArray ?? new JsonArray(); }
      catch { copy["attachments"] = new JsonArray(); }
    }
    else if (copy["attachments"] is null)
    {
      copy["attachments"] = new JsonArray();
    }
    return copy;
  }

  static int ClampLimit(int? value, int fallback) =>
    value is null or <= 0 ? fallback : Math.Min(value.Value, MaxPageSize);

  public async Task<JsonObject> GetOrCreateThreadAsync(string a, string b)
  {
    var (pa, pb) = CanonicaliseParticipants(a, b);
    var existing = await database.FindOne(ThreadsTable, WaveAHelpers.ToElement(new[]
    {
      new { field = "participantAId", @operator = "=", value = pa },
      new { field = "participantBId", @operator = "=", value = pb },
    }));
    if (existing is not null) return existing;

    var created = await database.Create(ThreadsTable, new JsonObject
    {
      ["participantAId"] = pa,
      ["participantBId"] = pb,
      ["lastMessageAt"] = null,
      ["unreadCountA"] = 0,
      ["unreadCountB"] = 0,
    });
    return created.Data ?? throw new InvalidOperationException("Failed to create message thread");
  }

  public Task<JsonObject?> GetThreadByIdAsync(string threadId) =>
    database.FindById(ThreadsTable, threadId);

  public async Task<JsonArray> ListThreadsForParticipantAsync(string participantId, int? limit = null, int? offset = null)
  {
    var lim = ClampLimit(limit, DefaultPageSize);
    var off = Math.Max(0, offset ?? 0);

    var asA = await database.FindMany(ThreadsTable, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "participantAId", @operator = "=", value = participantId } },
      orderBy = new[] { new { field = "lastMessageAt", direction = "desc" } },
      limit = lim + off,
    }));
    var asB = await database.FindMany(ThreadsTable, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "participantBId", @operator = "=", value = participantId } },
      orderBy = new[] { new { field = "lastMessageAt", direction = "desc" } },
      limit = lim + off,
    }));

    var merged = asA.OfType<JsonObject>().Concat(asB.OfType<JsonObject>()).ToList();
    merged.Sort((x, y) =>
    {
      var xt = WaveAHelpers.ReadString(x["lastMessageAt"]) ?? "";
      var yt = WaveAHelpers.ReadString(y["lastMessageAt"]) ?? "";
      if (xt == yt) return string.CompareOrdinal(y["id"]?.ToString() ?? "", x["id"]?.ToString() ?? "");
      return string.CompareOrdinal(yt, xt);
    });

    var outArr = new JsonArray();
    foreach (var item in merged.Skip(off).Take(lim)) outArr.Add(item.DeepClone());
    return outArr;
  }

  public async Task<JsonObject> SendMessageAsync(string threadId, string senderId, string body, JsonArray? attachments = null)
  {
    if (string.IsNullOrWhiteSpace(body)) throw new ArgumentException("Message body must be non-empty", nameof(body));
    var thread = await database.FindById(ThreadsTable, threadId)
      ?? throw new KeyNotFoundException($"Thread not found: {threadId}");

    var pa = thread["participantAId"]?.ToString() ?? "";
    var pb = thread["participantBId"]?.ToString() ?? "";
    if (senderId != pa && senderId != pb)
      throw new UnauthorizedAccessException("Sender is not a participant in this thread");

    var now = WaveAHelpers.IsoUtc(time.GetUtcNow());
    var created = await database.Create(MessagesTable, new JsonObject
    {
      ["threadId"] = threadId,
      ["senderId"] = senderId,
      ["body"] = body,
      ["attachments"] = attachments?.DeepClone() ?? new JsonArray(),
      ["createdAt"] = now,
      ["editedAt"] = null,
      ["deletedAt"] = null,
    });
    var msg = NormalizeMessage(created.Data ?? throw new InvalidOperationException("Failed to persist message"));

    var recipientField = senderId == pa ? "unreadCountB" : "unreadCountA";
    var nextUnread = WaveAHelpers.ReadInt(thread[recipientField]) + 1;
    await database.UpdateById(ThreadsTable, threadId, new JsonObject
    {
      ["lastMessageAt"] = now,
      [recipientField] = nextUnread,
      ["updatedAt"] = now,
    });

    if (realtime is not null)
    {
      try { await realtime.Broadcast(ThreadRoomId(threadId), EventMessageSent, msg.DeepClone()); }
      catch { }
    }
    return msg;
  }

  public async Task MarkReadAsync(string threadId, string readerId)
  {
    var thread = await database.FindById(ThreadsTable, threadId)
      ?? throw new KeyNotFoundException($"Thread not found: {threadId}");

    var pa = thread["participantAId"]?.ToString() ?? "";
    var pb = thread["participantBId"]?.ToString() ?? "";
    if (readerId != pa && readerId != pb)
      throw new UnauthorizedAccessException("Reader is not a participant in this thread");

    var readAt = WaveAHelpers.IsoUtc(time.GetUtcNow());
    var counterField = readerId == pa ? "unreadCountA" : "unreadCountB";
    await database.UpdateById(ThreadsTable, threadId, new JsonObject
    {
      [counterField] = 0,
      ["updatedAt"] = readAt,
    });

    if (realtime is not null)
    {
      try
      {
        await realtime.Broadcast(ThreadRoomId(threadId), EventMessageRead, new JsonObject
        {
          ["threadId"] = threadId,
          ["readerId"] = readerId,
          ["readAt"] = readAt,
        });
      }
      catch { }
    }
  }

  public async Task<JsonArray> ListMessagesAsync(string threadId, string? before = null, int? limit = null)
  {
    var lim = ClampLimit(limit, DefaultPageSize);
    var where = new List<object> { new { field = "threadId", @operator = "=", value = threadId } };
    if (!string.IsNullOrEmpty(before))
      where.Add(new { field = "createdAt", @operator = "<", value = before });

    var rows = await database.FindMany(MessagesTable, WaveAHelpers.ToElement(new
    {
      where,
      orderBy = new[]
      {
        new { field = "createdAt", direction = "desc" },
        new { field = "id", direction = "desc" },
      },
      limit = lim,
    }));
    var outArr = new JsonArray();
    foreach (var r in rows.OfType<JsonObject>()) outArr.Add(NormalizeMessage(r));
    return outArr;
  }

  public async Task<JsonObject?> EditMessageAsync(string messageId, string senderId, string body)
  {
    if (string.IsNullOrWhiteSpace(body)) throw new ArgumentException("Message body must be non-empty", nameof(body));
    var existing = await database.FindById(MessagesTable, messageId);
    if (existing is null || existing["senderId"]?.ToString() != senderId || existing["deletedAt"] is not null)
      return null;

    var res = await database.UpdateById(MessagesTable, messageId, new JsonObject
    {
      ["body"] = body,
      ["editedAt"] = WaveAHelpers.IsoUtc(time.GetUtcNow()),
    });
    return res.Data is not null ? NormalizeMessage(res.Data) : null;
  }

  public async Task<bool> DeleteMessageAsync(string messageId, string senderId)
  {
    var existing = await database.FindById(MessagesTable, messageId);
    if (existing is null || existing["senderId"]?.ToString() != senderId || existing["deletedAt"] is not null)
      return false;

    await database.UpdateById(MessagesTable, messageId, new JsonObject
    {
      ["deletedAt"] = WaveAHelpers.IsoUtc(time.GetUtcNow()),
      ["body"] = "",
      ["attachments"] = new JsonArray(),
    });
    return true;
  }

  public async Task<int> GetTotalUnreadCountAsync(string participantId)
  {
    var asA = await database.FindMany(ThreadsTable, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "participantAId", @operator = "=", value = participantId } },
      limit = 1000,
    }));
    var asB = await database.FindMany(ThreadsTable, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "participantBId", @operator = "=", value = participantId } },
      limit = 1000,
    }));
    return asA.OfType<JsonObject>().Sum(t => WaveAHelpers.ReadInt(t["unreadCountA"]))
      + asB.OfType<JsonObject>().Sum(t => WaveAHelpers.ReadInt(t["unreadCountB"]));
  }

  public Task<long> CountMessagesAsync(string threadId) =>
    database.Count(MessagesTable, WaveAHelpers.ToElement(new[]
    {
      new { field = "threadId", @operator = "=", value = threadId },
    }));

  public async Task<ResourceHttpResult> CreateThreadHandlerAsync(string? userId, JsonObject? body)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (!ValidateCreateThread(body)) return new(400, "message.error.validationFailed");
    var participantId = WaveAHelpers.ReadString(body!["participantId"])!;
    if (participantId == userId) return new(400, "message.error.selfThread");
    return new(201, null, await GetOrCreateThreadAsync(userId, participantId));
  }

  public async Task<ResourceHttpResult> ListThreadsHandlerAsync(string? userId, int? limit = null, int? offset = null)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    var lim = Math.Min(500, Math.Max(1, limit ?? 50));
    var off = Math.Max(0, offset ?? 0);
    return new(200, null, new JsonObject
    {
      ["data"] = await ListThreadsForParticipantAsync(userId, lim, off),
      ["limit"] = lim,
      ["offset"] = off,
    });
  }

  public async Task<ResourceHttpResult> ReadThreadHandlerAsync(string? userId, string? threadId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (string.IsNullOrEmpty(threadId)) return new(400, "message.error.missingThreadId");
    var thread = await GetThreadByIdAsync(threadId);
    if (thread is null) return new(404, "message.error.threadNotFound");
    if (thread["participantAId"]?.ToString() != userId && thread["participantBId"]?.ToString() != userId)
      return new(403, "message.error.notParticipant");
    return new(200, null, thread);
  }

  public async Task<ResourceHttpResult> ListMessagesHandlerAsync(string? userId, string? threadId, string? before = null, int? limit = null)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (string.IsNullOrEmpty(threadId)) return new(400, "message.error.missingThreadId");
    var thread = await GetThreadByIdAsync(threadId);
    if (thread is null) return new(404, "message.error.threadNotFound");
    if (thread["participantAId"]?.ToString() != userId && thread["participantBId"]?.ToString() != userId)
      return new(403, "message.error.notParticipant");

    string? beforeIso = null;
    if (!string.IsNullOrEmpty(before))
    {
      if (!DateTimeOffset.TryParse(before, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var cursor))
        return new(400, "message.error.validationFailed");
      beforeIso = WaveAHelpers.IsoUtc(cursor);
    }
    var lim = Math.Min(500, Math.Max(1, limit ?? 50));
    return new(200, null, new JsonObject
    {
      ["data"] = await ListMessagesAsync(threadId, beforeIso, lim),
      ["limit"] = lim,
    });
  }

  public async Task<ResourceHttpResult> SendMessageHandlerAsync(string? userId, string? threadId, JsonObject? body)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (string.IsNullOrEmpty(threadId)) return new(400, "message.error.missingThreadId");
    if (!ValidateSendMessage(body)) return new(400, "message.error.validationFailed");
    try
    {
      var msg = await SendMessageAsync(threadId, userId, WaveAHelpers.ReadString(body!["body"])!, body!["attachments"] as JsonArray);
      return new(201, null, msg);
    }
    catch (KeyNotFoundException) { return new(404, "message.error.threadNotFound"); }
    catch (UnauthorizedAccessException) { return new(403, "message.error.notParticipant"); }
  }

  public async Task<ResourceHttpResult> MarkReadHandlerAsync(string? userId, string? threadId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (string.IsNullOrEmpty(threadId)) return new(400, "message.error.missingThreadId");
    try
    {
      await MarkReadAsync(threadId, userId);
      return new(204);
    }
    catch (KeyNotFoundException) { return new(404, "message.error.threadNotFound"); }
    catch (UnauthorizedAccessException) { return new(403, "message.error.notParticipant"); }
  }

  public async Task<ResourceHttpResult> EditMessageHandlerAsync(string? userId, string? messageId, JsonObject? body)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (string.IsNullOrEmpty(messageId)) return new(400, "message.error.missingMessageId");
    if (!ValidateEditMessage(body)) return new(400, "message.error.validationFailed");
    var updated = await EditMessageAsync(messageId, userId, WaveAHelpers.ReadString(body!["body"])!);
    return updated is null ? new(404, "message.error.messageNotFound") : new(200, null, updated);
  }

  public async Task<ResourceHttpResult> DeleteMessageHandlerAsync(string? userId, string? messageId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    if (string.IsNullOrEmpty(messageId)) return new(400, "message.error.missingMessageId");
    var deleted = await DeleteMessageAsync(messageId, userId);
    return deleted ? new(204) : new(404, "message.error.messageNotFound");
  }

  public async Task<ResourceHttpResult> UnreadCountHandlerAsync(string? userId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "resource.error.unauthorized");
    return new(200, null, new JsonObject { ["unreadCount"] = await GetTotalUnreadCountAsync(userId) });
  }
}

// =========================================================================
// @molecule/api-resource-order
// =========================================================================

public delegate ValueTask<bool> OrderMerchantAuthorizer(JsonObject orderRow, string userId);

public sealed class OrderResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string OrdersTable = "orders";
  public const string OrderItemsTable = "order_items";
  public const string OrderEventsTable = "order_events";
  public const long MaxOrderCents = 999_999_999_999L;

  public static readonly string[] OrderStatuses =
    ["pending", "confirmed", "processing", "shipped", "delivered", "cancelled", "refunded"];

  public static readonly IReadOnlyDictionary<string, string[]> StatusTransitions = new Dictionary<string, string[]>(StringComparer.Ordinal)
  {
    ["pending"] = ["confirmed", "cancelled"],
    ["confirmed"] = ["processing", "cancelled"],
    ["processing"] = ["shipped", "cancelled"],
    ["shipped"] = ["delivered"],
    ["delivered"] = ["refunded"],
    ["cancelled"] = [],
    ["refunded"] = [],
  };

  public static readonly string[] MerchantStates = ["confirmed", "processing", "shipped", "delivered", "refunded"];

  public static readonly IReadOnlyDictionary<string, string[]> BuyerAllowedTransitions = new Dictionary<string, string[]>(StringComparer.Ordinal)
  {
    ["pending"] = ["cancelled"],
    ["confirmed"] = [],
    ["processing"] = [],
    ["shipped"] = [],
    ["delivered"] = [],
    ["cancelled"] = [],
    ["refunded"] = [],
  };

  static readonly Regex NumericStringRegex = new(@"^\d+(?:\.\d+)?$", RegexOptions.CultureInvariant);

  readonly TimeProvider time = clock ?? TimeProvider.System;
  OrderMerchantAuthorizer? merchantAuthorizer;

  public void SetMerchantAuthorizer(OrderMerchantAuthorizer? authorizer) => merchantAuthorizer = authorizer;
  public OrderMerchantAuthorizer? GetMerchantAuthorizer() => merchantAuthorizer;

  public async Task<bool> CanDriveOrderLifecycleAsync(JsonObject orderRow, string userId) =>
    merchantAuthorizer is not null && await merchantAuthorizer(orderRow, userId);

  public static long? OrderCents(JsonNode? value)
  {
    if (!WaveAHelpers.TryReadDouble(value, out var d)) return null;
    return OrderCents(d);
  }

  public static long? OrderCents(double value)
  {
    if (!double.IsFinite(value) || value < 0 || value > MaxOrderCents / 100.0) return null;
    var dec = Convert.ToDecimal(value, CultureInfo.InvariantCulture);
    return (long)Math.Round(dec * 100m, 0, MidpointRounding.AwayFromZero);
  }

  public static double ComputeSubtotal(IEnumerable<(double Price, int Quantity)> items) =>
    items.Sum(i => i.Price * i.Quantity);

  public static JsonObject ToOrderItem(JsonObject row)
  {
    var item = new JsonObject
    {
      ["id"] = row["id"]?.ToString() ?? "",
      ["productId"] = row["productId"]?.ToString() ?? "",
      ["name"] = row["name"]?.ToString() ?? "",
      ["price"] = WaveAHelpers.Num(WaveAHelpers.ReadDouble(row["price"])),
      ["quantity"] = WaveAHelpers.ReadInt(row["quantity"]),
    };
    var vid = WaveAHelpers.ReadString(row["variantId"]);
    if (!string.IsNullOrEmpty(vid)) item["variantId"] = vid;
    var img = WaveAHelpers.ReadString(row["image"]);
    if (!string.IsNullOrEmpty(img)) item["image"] = img;
    return item;
  }

  public static JsonObject ToOrderEvent(JsonObject row)
  {
    var ev = new JsonObject
    {
      ["id"] = row["id"]?.ToString() ?? "",
      ["orderId"] = row["orderId"]?.ToString() ?? "",
      ["status"] = row["status"]?.ToString() ?? "",
      ["createdAt"] = row["createdAt"]?.ToString() ?? "",
    };
    var meta = WaveAHelpers.ParseStoredObject(row["metadata"]);
    if (meta is not null) ev["metadata"] = meta;
    return ev;
  }

  public static JsonObject AssembleOrder(JsonObject orderRow, IEnumerable<JsonObject> itemRows)
  {
    var itemsArr = new JsonArray();
    foreach (var r in itemRows) itemsArr.Add(ToOrderItem(r));

    var order = new JsonObject
    {
      ["id"] = orderRow["id"]?.ToString() ?? "",
      ["userId"] = orderRow["userId"]?.ToString() ?? "",
      ["status"] = orderRow["status"]?.ToString() ?? "",
      ["items"] = itemsArr,
      ["subtotal"] = WaveAHelpers.Num(WaveAHelpers.ReadDouble(orderRow["subtotal"])),
      ["tax"] = WaveAHelpers.Num(WaveAHelpers.ReadDouble(orderRow["tax"])),
      ["shipping"] = WaveAHelpers.Num(WaveAHelpers.ReadDouble(orderRow["shipping"])),
      ["discount"] = WaveAHelpers.Num(WaveAHelpers.ReadDouble(orderRow["discount"])),
      ["total"] = WaveAHelpers.Num(WaveAHelpers.ReadDouble(orderRow["total"])),
      ["createdAt"] = orderRow["createdAt"]?.ToString() ?? "",
      ["updatedAt"] = orderRow["updatedAt"]?.ToString() ?? "",
    };
    var shippingAddr = WaveAHelpers.ParseStoredObject(orderRow["shippingAddress"]);
    if (shippingAddr is not null) order["shippingAddress"] = shippingAddr;
    var billingAddr = WaveAHelpers.ParseStoredObject(orderRow["billingAddress"]);
    if (billingAddr is not null) order["billingAddress"] = billingAddr;
    var paymentId = WaveAHelpers.ReadString(orderRow["paymentId"]);
    if (!string.IsNullOrEmpty(paymentId)) order["paymentId"] = paymentId;
    var notes = WaveAHelpers.ReadString(orderRow["notes"]);
    if (!string.IsNullOrEmpty(notes)) order["notes"] = notes;
    return order;
  }

  static bool IsMissingCatalogTable(Exception ex)
  {
    var code = ex.Data["code"]?.ToString();
    if (code is "42P01" or "ER_NO_SUCH_TABLE") return true;
    var msg = ex.Message;
    return msg.Contains("no such table", StringComparison.OrdinalIgnoreCase)
      || msg.Contains("relation \"products\" does not exist", StringComparison.OrdinalIgnoreCase)
      || msg.Contains("relation \"product_variants\" does not exist", StringComparison.OrdinalIgnoreCase);
  }

  static double? CatalogPrice(JsonNode? node)
  {
    if (node is JsonValue jv && jv.TryGetValue<string>(out var s))
    {
      if (!NumericStringRegex.IsMatch(s) || !double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed))
        return null;
      var c = OrderCents(parsed);
      return c.HasValue ? c.Value / 100.0 : null;
    }
    var cents = OrderCents(node);
    return cents.HasValue ? cents.Value / 100.0 : null;
  }

  sealed class UnknownCatalogProductException(string message) : Exception(message);

  async Task<double[]?> ResolveServerUnitPricesAsync(IReadOnlyList<JsonObject> items)
  {
    var productCache = new Dictionary<string, JsonObject?>(StringComparer.Ordinal);
    var variantCache = new Dictionary<string, JsonObject?>(StringComparer.Ordinal);
    var resolved = new double[items.Count];
    var missing = new List<string>();

    for (var i = 0; i < items.Count; i++)
    {
      var item = items[i];
      var pid = item["productId"]!.ToString();
      if (!productCache.TryGetValue(pid, out var product))
      {
        try
        {
          product = await database.FindOne("products", WaveAHelpers.ToElement(new[]
          {
            new { field = "id", @operator = "=", value = pid },
          }));
        }
        catch (Exception ex) when (IsMissingCatalogTable(ex))
        {
          return null;
        }
        catch (Exception ex) when (ex.Data["code"]?.ToString() == "22P02")
        {
          product = null;
        }
        productCache[pid] = product;
      }

      if (product is null || product["deletedAt"] is not null)
      {
        missing.Add(pid);
        continue;
      }

      JsonNode? unitPrice = product["price"];
      var vid = WaveAHelpers.ReadString(item["variantId"]);
      if (!string.IsNullOrEmpty(vid))
      {
        var vkey = $"{pid}\0{vid}";
        if (!variantCache.TryGetValue(vkey, out var variant))
        {
          try
          {
            variant = await database.FindOne("product_variants", WaveAHelpers.ToElement(new[]
            {
              new { field = "id", @operator = "=", value = vid },
              new { field = "productId", @operator = "=", value = pid },
            }));
          }
          catch (Exception ex) when (IsMissingCatalogTable(ex) || ex.Data["code"]?.ToString() == "22P02")
          {
            variant = null;
          }
          variantCache[vkey] = variant;
        }
        if (variant is not null && variant["price"] is not null)
          unitPrice = variant["price"];
      }

      var price = CatalogPrice(unitPrice);
      if (price is null)
      {
        missing.Add(pid);
        continue;
      }
      resolved[i] = price.Value;
    }

    if (missing.Count > 0)
      throw new UnknownCatalogProductException($"Order references product(s) not available in the catalog: {string.Join(", ", missing.Distinct())}");
    return resolved;
  }

  async Task<JsonObject> PersistOrderStatusAsync(JsonObject order, string nextStatus, JsonObject? metadata = null)
  {
    var nowMs = time.GetUtcNow().ToUnixTimeMilliseconds();
    var prevStr = WaveAHelpers.ReadString(order["updatedAt"]);
    if (!string.IsNullOrEmpty(prevStr) &&
        DateTimeOffset.TryParse(prevStr, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var prevDt))
    {
      nowMs = Math.Max(nowMs, prevDt.ToUnixTimeMilliseconds() + 1);
    }
    var updatedAt = WaveAHelpers.IsoUtc(DateTimeOffset.FromUnixTimeMilliseconds(nowMs));
    var id = order["id"]!.ToString();

    await database.UpdateById(OrdersTable, id, new JsonObject
    {
      ["status"] = nextStatus,
      ["updatedAt"] = updatedAt,
    });
    await database.Create(OrderEventsTable, new JsonObject
    {
      ["orderId"] = id,
      ["status"] = nextStatus,
      ["metadata"] = metadata?.ToJsonString(),
      ["createdAt"] = updatedAt,
    });

    var copy = order.DeepClone().AsObject();
    copy["status"] = nextStatus;
    copy["updatedAt"] = updatedAt;
    return copy;
  }

  Task<JsonArray> LoadOrderItemsAsync(string orderId) =>
    database.FindMany(OrderItemsTable, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "orderId", @operator = "=", value = orderId } },
      orderBy = new[]
      {
        new { field = "position", direction = "asc" },
        new { field = "id", direction = "asc" },
      },
    }));

  public async Task<ResourceHttpResult> CreateAsync(string? userId, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "order.error.unauthorized");
    var body = input ?? new JsonObject();
    if (body["items"] is not JsonArray rawItems || rawItems.Count == 0)
      return new(400, "order.error.itemsRequired");

    var items = new List<JsonObject>(rawItems.Count);
    foreach (var node in rawItems)
    {
      if (node is not JsonObject item
        || string.IsNullOrEmpty(WaveAHelpers.ReadString(item["productId"]))
        || string.IsNullOrEmpty(WaveAHelpers.ReadString(item["name"]))
        || OrderCents(item["price"]) is null
        || !WaveAHelpers.TryReadStrictInt(item["quantity"], out var qty)
        || qty < 1)
      {
        return new(400, "order.error.invalidItem");
      }
      items.Add(item);
    }

    var discount = body.ContainsKey("discount") && body["discount"] is not null ? OrderCents(body["discount"]) : 0L;
    var tax = body.ContainsKey("tax") && body["tax"] is not null ? OrderCents(body["tax"]) : 0L;
    var shipping = body.ContainsKey("shipping") && body["shipping"] is not null ? OrderCents(body["shipping"]) : 0L;
    if (discount is null || tax is null || shipping is null)
      return new(400, "order.error.invalidAmounts");

    double[]? serverPrices;
    try
    {
      serverPrices = await ResolveServerUnitPricesAsync(items);
    }
    catch (UnknownCatalogProductException)
    {
      return new(400, "order.error.unknownProduct");
    }

    var pricedCents = new long[items.Count];
    long subtotalCents = 0;
    for (var i = 0; i < items.Count; i++)
    {
      var unitCents = serverPrices is not null ? OrderCents(serverPrices[i])!.Value : OrderCents(items[i]["price"])!.Value;
      pricedCents[i] = unitCents;
      subtotalCents += unitCents * WaveAHelpers.ReadInt(items[i]["quantity"]);
    }

    var totalCents = subtotalCents - discount.Value + tax.Value + shipping.Value;
    if (subtotalCents > MaxOrderCents || Math.Abs(totalCents) > MaxOrderCents)
      return new(400, "order.error.invalidAmounts");

    var orderRes = await database.Create(OrdersTable, new JsonObject
    {
      ["userId"] = userId,
      ["status"] = "pending",
      ["subtotal"] = WaveAHelpers.Num(subtotalCents / 100.0),
      ["tax"] = WaveAHelpers.Num(tax.Value / 100.0),
      ["shipping"] = WaveAHelpers.Num(shipping.Value / 100.0),
      ["discount"] = WaveAHelpers.Num(discount.Value / 100.0),
      ["total"] = WaveAHelpers.Num(totalCents / 100.0),
      ["shippingAddress"] = body["shippingAddress"] is JsonObject sa ? sa.ToJsonString() : null,
      ["billingAddress"] = body["billingAddress"] is JsonObject ba ? ba.ToJsonString() : null,
      ["paymentId"] = WaveAHelpers.ReadString(body["paymentId"]),
      ["notes"] = WaveAHelpers.ReadString(body["notes"]),
    });
    var orderRow = orderRes.Data!;
    var orderId = orderRow["id"]!.ToString();

    var itemRows = new List<JsonObject>(items.Count);
    for (var pos = 0; pos < items.Count; pos++)
    {
      var it = items[pos];
      var createdItem = await database.Create(OrderItemsTable, new JsonObject
      {
        ["orderId"] = orderId,
        ["productId"] = it["productId"]!.ToString(),
        ["variantId"] = WaveAHelpers.ReadString(it["variantId"]),
        ["name"] = it["name"]!.ToString(),
        ["price"] = WaveAHelpers.Num(pricedCents[pos] / 100.0),
        ["quantity"] = WaveAHelpers.ReadInt(it["quantity"]),
        ["image"] = WaveAHelpers.ReadString(it["image"]),
        ["position"] = pos,
      });
      itemRows.Add(createdItem.Data!);
    }

    await database.Create(OrderEventsTable, new JsonObject
    {
      ["orderId"] = orderId,
      ["status"] = "pending",
      ["metadata"] = null,
      ["createdAt"] = orderRow["createdAt"]?.ToString() ?? WaveAHelpers.IsoUtc(time.GetUtcNow()),
    });

    return new(201, null, AssembleOrder(orderRow, itemRows));
  }

  public async Task<ResourceHttpResult> ListAsync(string? userId, string? status = null, int page = 1, int limit = 20)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "order.error.unauthorized");
    var safePage = Math.Max(1, page);
    var safeLimit = Math.Min(100, Math.Max(1, limit));

    var where = new List<object> { new { field = "userId", @operator = "=", value = userId } };
    if (!string.IsNullOrEmpty(status)) where.Add(new { field = "status", @operator = "=", value = status });

    var orderRows = await database.FindMany(OrdersTable, WaveAHelpers.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "createdAt", direction = "desc" } },
      limit = safeLimit,
      offset = (safePage - 1) * safeLimit,
    }));
    var total = await database.Count(OrdersTable, WaveAHelpers.ToElement(where));

    var data = new JsonArray();
    foreach (var o in orderRows.OfType<JsonObject>())
    {
      var items = await LoadOrderItemsAsync(o["id"]!.ToString());
      data.Add(AssembleOrder(o, items.OfType<JsonObject>()));
    }
    return new(200, null, new JsonObject
    {
      ["data"] = data,
      ["total"] = total,
      ["page"] = safePage,
      ["limit"] = safeLimit,
    });
  }

  public async Task<ResourceHttpResult> ReadAsync(string? userId, string orderId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "order.error.unauthorized");
    var orderRow = await database.FindById(OrdersTable, orderId);
    if (orderRow is null) return new(404, "order.error.notFound");
    if (orderRow["userId"]?.ToString() != userId) return new(403, "order.error.forbidden");
    var items = await LoadOrderItemsAsync(orderId);
    return new(200, null, AssembleOrder(orderRow, items.OfType<JsonObject>()));
  }

  public async Task<ResourceHttpResult> UpdateStatusAsync(string? userId, string orderId, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "order.error.unauthorized");
    var nextStatus = WaveAHelpers.ReadString(input?["status"]);
    if (string.IsNullOrEmpty(nextStatus) || !OrderStatuses.Contains(nextStatus, StringComparer.Ordinal))
      return new(400, "order.error.invalidStatus");

    var orderRow = await database.FindById(OrdersTable, orderId);
    if (orderRow is null) return new(404, "order.error.notFound");
    var currentStatus = orderRow["status"]?.ToString() ?? "";

    var buyerAllowed = BuyerAllowedTransitions.TryGetValue(currentStatus, out var bAllowed)
      && bAllowed.Contains(nextStatus, StringComparer.Ordinal);
    if (buyerAllowed)
    {
      if (orderRow["userId"]?.ToString() != userId) return new(403, "order.error.forbidden");
    }
    else if (!await CanDriveOrderLifecycleAsync(orderRow, userId))
    {
      return new(403, "order.error.merchantForbidden");
    }

    if (!StatusTransitions.TryGetValue(currentStatus, out var allowed) || !allowed.Contains(nextStatus, StringComparer.Ordinal))
      return new(409, "order.error.invalidTransition");

    var updated = await PersistOrderStatusAsync(orderRow, nextStatus, input?["metadata"] as JsonObject);
    var items = await LoadOrderItemsAsync(orderId);
    return new(200, null, AssembleOrder(updated, items.OfType<JsonObject>()));
  }

  public async Task<ResourceHttpResult> CancelAsync(string? userId, string orderId, JsonObject? input = null)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "order.error.unauthorized");
    var orderRow = await database.FindById(OrdersTable, orderId);
    if (orderRow is null) return new(404, "order.error.notFound");
    var currentStatus = orderRow["status"]?.ToString() ?? "";

    var buyerMayCancel = BuyerAllowedTransitions.TryGetValue(currentStatus, out var bAllowed)
      && bAllowed.Contains("cancelled", StringComparer.Ordinal);
    if (buyerMayCancel)
    {
      if (orderRow["userId"]?.ToString() != userId) return new(403, "order.error.forbidden");
    }
    else if (!await CanDriveOrderLifecycleAsync(orderRow, userId))
    {
      return new(403, "order.error.merchantForbidden");
    }

    if (!StatusTransitions.TryGetValue(currentStatus, out var allowed) || !allowed.Contains("cancelled", StringComparer.Ordinal))
      return new(409, "order.error.cannotCancel");

    var reason = WaveAHelpers.ReadString(input?["reason"]);
    var metadata = !string.IsNullOrEmpty(reason) ? new JsonObject { ["reason"] = reason } : null;
    var updated = await PersistOrderStatusAsync(orderRow, "cancelled", metadata);
    var items = await LoadOrderItemsAsync(orderId);
    return new(200, null, AssembleOrder(updated, items.OfType<JsonObject>()));
  }

  public async Task<ResourceHttpResult> RefundAsync(string? userId, string orderId, JsonObject? input = null)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "order.error.unauthorized");
    var orderRow = await database.FindById(OrdersTable, orderId);
    if (orderRow is null) return new(404, "order.error.notFound");
    if (!await CanDriveOrderLifecycleAsync(orderRow, userId))
      return new(403, "order.error.merchantForbidden");

    var currentStatus = orderRow["status"]?.ToString() ?? "";
    if (!StatusTransitions.TryGetValue(currentStatus, out var allowed) || !allowed.Contains("refunded", StringComparer.Ordinal))
      return new(409, "order.error.cannotRefund");

    var total = WaveAHelpers.ReadDouble(orderRow["total"]);
    long? cents = input is not null && input.ContainsKey("amount") && input["amount"] is not null
      ? OrderCents(input["amount"])
      : OrderCents(total);
    if (cents is null || cents.Value <= 0 || cents.Value / 100.0 > total)
      return new(400, "order.error.invalidRefundAmount");

    var refundAmount = cents.Value / 100.0;
    var metadata = new JsonObject { ["amount"] = WaveAHelpers.Num(refundAmount) };
    var reason = WaveAHelpers.ReadString(input?["reason"]);
    if (!string.IsNullOrEmpty(reason)) metadata["reason"] = reason;

    var updated = await PersistOrderStatusAsync(orderRow, "refunded", metadata);
    return new(200, null, new JsonObject
    {
      ["orderId"] = orderId,
      ["amount"] = WaveAHelpers.Num(refundAmount),
      ["status"] = "refunded",
      ["refundedAt"] = updated["updatedAt"]?.ToString() ?? "",
    });
  }

  public async Task<ResourceHttpResult> GetHistoryAsync(string? userId, string orderId)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "order.error.unauthorized");
    var orderRow = await database.FindById(OrdersTable, orderId);
    if (orderRow is null) return new(404, "order.error.notFound");
    if (orderRow["userId"]?.ToString() != userId) return new(403, "order.error.forbidden");

    var events = await database.FindMany(OrderEventsTable, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "orderId", @operator = "=", value = orderId } },
      orderBy = new[] { new { field = "createdAt", direction = "asc" } },
    }));
    var outArr = new JsonArray();
    foreach (var e in events.OfType<JsonObject>()) outArr.Add(ToOrderEvent(e));
    return new(200, null, outArr);
  }
}

// =========================================================================
// @molecule/api-resource-property
// =========================================================================

public sealed class PropertyResourceService(DatabaseApi database, TimeProvider? clock = null)
{
  public const string PropertiesTable = "properties";
  public const string UnitsTable = "property_units";
  public const string PhotosTable = "property_photos";
  public const string AmenitiesTable = "property_amenities";

  static readonly Regex CountryCodeRegex = new(@"^[A-Za-z]{2}$", RegexOptions.CultureInvariant);

  readonly TimeProvider time = clock ?? TimeProvider.System;

  static bool IsValidLatLng(JsonObject body)
  {
    if (body.ContainsKey("latitude") && body["latitude"] is not null)
    {
      if (!WaveAHelpers.TryReadDouble(body["latitude"], out var lat) || lat < -90 || lat > 90)
        return false;
    }
    if (body.ContainsKey("longitude") && body["longitude"] is not null)
    {
      if (!WaveAHelpers.TryReadDouble(body["longitude"], out var lng) || lng < -180 || lng > 180)
        return false;
    }
    return true;
  }

  async Task<JsonObject?> FindVisiblePropertyAsync(string propertyId, string? userId)
  {
    var prop = await database.FindById(PropertiesTable, propertyId);
    if (prop is null || prop["deletedAt"] is not null) return null;
    if (WaveAHelpers.ReadString(prop["status"]) != "active" && prop["ownerId"]?.ToString() != userId)
      return null;
    return prop;
  }

  public async Task<ResourceHttpResult> CreateAsync(string? userId, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "property.error.unauthorized");
    var body = input ?? new JsonObject();
    var name = WaveAHelpers.ReadString(body["name"]);
    if (string.IsNullOrWhiteSpace(name)) return new(400, "property.error.nameRequired");

    var addressLine1 = WaveAHelpers.ReadString(body["addressLine1"]);
    var city = WaveAHelpers.ReadString(body["city"]);
    var countryCode = WaveAHelpers.ReadString(body["countryCode"]);
    if (string.IsNullOrWhiteSpace(addressLine1) || string.IsNullOrWhiteSpace(city)
      || string.IsNullOrWhiteSpace(countryCode) || !CountryCodeRegex.IsMatch(countryCode.Trim()))
    {
      return new(400, "property.error.addressRequired");
    }

    if (!IsValidLatLng(body)) return new(400, "resource.error.badRequest");

    var baseSlug = WaveAHelpers.Slugify(name, maxLength: 255);
    if (string.IsNullOrEmpty(baseSlug)) return new(400, "property.error.invalidName");

    var slug = await WaveAHelpers.UniqueSlugAsync(name, async candidate =>
    {
      var found = await database.FindOne(PropertiesTable, WaveAHelpers.ToElement(new[]
      {
        new { field = "slug", @operator = "=", value = candidate },
      }));
      return found is not null;
    }, maxLength: 255);

    var created = await database.Create(PropertiesTable, new JsonObject
    {
      ["ownerId"] = userId,
      ["name"] = name.Trim(),
      ["slug"] = slug,
      ["description"] = body["description"]?.DeepClone(),
      ["type"] = WaveAHelpers.ReadString(body["type"]) ?? "apartment",
      ["status"] = WaveAHelpers.ReadString(body["status"]) ?? "draft",
      ["addressLine1"] = addressLine1.Trim(),
      ["addressLine2"] = body["addressLine2"]?.DeepClone(),
      ["city"] = city.Trim(),
      ["region"] = body["region"]?.DeepClone(),
      ["postalCode"] = body["postalCode"]?.DeepClone(),
      ["countryCode"] = countryCode.Trim().ToUpperInvariant(),
      ["latitude"] = body["latitude"]?.DeepClone(),
      ["longitude"] = body["longitude"]?.DeepClone(),
      ["unitCount"] = 0,
      ["coverImageUrl"] = body["coverImageUrl"]?.DeepClone(),
      ["deletedAt"] = null,
    });
    return new(201, null, created.Data);
  }

  public async Task<ResourceHttpResult> UpdateAsync(string? userId, string id, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "property.error.unauthorized");
    var body = input ?? new JsonObject();

    if (body.ContainsKey("name"))
    {
      var name = WaveAHelpers.ReadString(body["name"]);
      if (string.IsNullOrWhiteSpace(name)) return new(400, "property.error.nameRequired");
    }
    if (body.ContainsKey("countryCode"))
    {
      var cc = WaveAHelpers.ReadString(body["countryCode"]);
      if (string.IsNullOrWhiteSpace(cc) || !CountryCodeRegex.IsMatch(cc.Trim()))
        return new(400, "property.error.addressRequired");
    }
    if (!IsValidLatLng(body)) return new(400, "resource.error.badRequest");

    var prop = await database.FindById(PropertiesTable, id);
    if (prop is null || prop["deletedAt"] is not null) return new(404, "property.error.notFound");
    if (prop["ownerId"]?.ToString() != userId) return new(403, "property.error.forbidden");

    var patch = new JsonObject { ["updatedAt"] = WaveAHelpers.IsoUtc(time.GetUtcNow()) };
    foreach (var k in new[] { "name", "description", "type", "status", "addressLine1", "addressLine2", "city", "region", "postalCode", "latitude", "longitude", "coverImageUrl" })
    {
      if (body.ContainsKey(k)) patch[k] = body[k]?.DeepClone();
    }
    if (body.ContainsKey("countryCode"))
      patch["countryCode"] = WaveAHelpers.ReadString(body["countryCode"])!.ToUpperInvariant();

    var updated = await database.UpdateById(PropertiesTable, id, patch);
    return new(200, null, updated.Data);
  }

  public async Task<ResourceHttpResult> DeleteAsync(string? userId, string id)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "property.error.unauthorized");
    var prop = await database.FindById(PropertiesTable, id);
    if (prop is null || prop["deletedAt"] is not null) return new(404, "property.error.notFound");
    if (prop["ownerId"]?.ToString() != userId) return new(403, "property.error.forbidden");

    var now = WaveAHelpers.IsoUtc(time.GetUtcNow());
    await database.UpdateById(PropertiesTable, id, new JsonObject
    {
      ["deletedAt"] = now,
      ["updatedAt"] = now,
    });
    return new(204);
  }

  public async Task<ResourceHttpResult> ListAsync(
    string? userId = null,
    string? status = null,
    string? type = null,
    string? city = null,
    int page = 1,
    int perPage = 20)
  {
    var safePage = Math.Max(1, page);
    var safePerPage = Math.Min(100, Math.Max(1, perPage));
    var where = new List<object> { new { field = "deletedAt", @operator = "is_null" } };

    if (!string.IsNullOrEmpty(userId) && !string.IsNullOrEmpty(status) && status != "active")
    {
      where.Add(new { field = "status", @operator = "=", value = status });
      where.Add(new { field = "ownerId", @operator = "=", value = userId });
    }
    else
    {
      where.Add(new { field = "status", @operator = "=", value = "active" });
    }
    if (!string.IsNullOrEmpty(type)) where.Add(new { field = "type", @operator = "=", value = type });
    if (!string.IsNullOrEmpty(city)) where.Add(new { field = "city", @operator = "=", value = city });

    var props = await database.FindMany(PropertiesTable, WaveAHelpers.ToElement(new
    {
      where,
      orderBy = new[] { new { field = "createdAt", direction = "desc" } },
      limit = safePerPage,
      offset = (safePage - 1) * safePerPage,
    }));
    return new(200, null, new JsonObject
    {
      ["data"] = props,
      ["page"] = safePage,
      ["perPage"] = safePerPage,
    });
  }

  public async Task<ResourceHttpResult> ReadAsync(string? userId, string id)
  {
    var prop = await FindVisiblePropertyAsync(id, userId);
    return prop is null ? new(404, "property.error.notFound") : new(200, null, prop);
  }

  public async Task<ResourceHttpResult> CreateUnitAsync(string? userId, string propertyId, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "property.error.unauthorized");
    var prop = await database.FindById(PropertiesTable, propertyId);
    if (prop is null || prop["deletedAt"] is not null) return new(404, "property.error.notFound");
    if (prop["ownerId"]?.ToString() != userId) return new(403, "property.error.forbidden");

    var body = input ?? new JsonObject();
    var name = WaveAHelpers.ReadString(body["name"]);
    if (string.IsNullOrWhiteSpace(name)) return new(400, "property.error.unitNameRequired");

    static bool IsValidNonNegInt(JsonObject o, string key) =>
      !o.ContainsKey(key) || o[key] is null || (WaveAHelpers.TryReadStrictInt(o[key], out var v) && v >= 0);

    var validFloor = !body.ContainsKey("floor") || body["floor"] is null || WaveAHelpers.TryReadStrictInt(body["floor"], out _);
    var validArea = !body.ContainsKey("areaSquareMetres") || body["areaSquareMetres"] is null
      || (WaveAHelpers.TryReadDouble(body["areaSquareMetres"], out var area) && area >= 0);

    if (!validFloor || !IsValidNonNegInt(body, "bedrooms") || !IsValidNonNegInt(body, "bathrooms")
      || !IsValidNonNegInt(body, "maxOccupancy") || !validArea)
    {
      return new(400, "resource.error.badRequest");
    }

    var isAvailable = !body.ContainsKey("isAvailable") || body["isAvailable"] is null
      || (WaveAHelpers.TryReadBool(body["isAvailable"], out var avail) && avail);

    var created = await database.Create(UnitsTable, new JsonObject
    {
      ["propertyId"] = propertyId,
      ["name"] = name.Trim(),
      ["description"] = body["description"]?.DeepClone(),
      ["floor"] = body["floor"]?.DeepClone(),
      ["bedrooms"] = body["bedrooms"]?.DeepClone(),
      ["bathrooms"] = body["bathrooms"]?.DeepClone(),
      ["maxOccupancy"] = body["maxOccupancy"]?.DeepClone(),
      ["areaSquareMetres"] = body["areaSquareMetres"]?.DeepClone(),
      ["isAvailable"] = isAvailable,
    });

    var unitCount = await database.Count(UnitsTable, WaveAHelpers.ToElement(new[]
    {
      new { field = "propertyId", @operator = "=", value = propertyId },
    }));
    await database.UpdateById(PropertiesTable, propertyId, new JsonObject
    {
      ["unitCount"] = unitCount,
      ["updatedAt"] = WaveAHelpers.IsoUtc(time.GetUtcNow()),
    });
    return new(201, null, created.Data);
  }

  public async Task<ResourceHttpResult> ListUnitsAsync(string? userId, string propertyId)
  {
    if (await FindVisiblePropertyAsync(propertyId, userId) is null)
      return new(404, "property.error.notFound");
    var units = await database.FindMany(UnitsTable, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "propertyId", @operator = "=", value = propertyId } },
      orderBy = new[] { new { field = "createdAt", direction = "asc" } },
    }));
    return new(200, null, units);
  }

  public async Task<ResourceHttpResult> CreatePhotoAsync(string? userId, string propertyId, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "property.error.unauthorized");
    var prop = await database.FindById(PropertiesTable, propertyId);
    if (prop is null || prop["deletedAt"] is not null) return new(404, "property.error.notFound");
    if (prop["ownerId"]?.ToString() != userId) return new(403, "property.error.forbidden");

    var body = input ?? new JsonObject();
    var url = WaveAHelpers.ReadString(body["url"]);
    if (string.IsNullOrWhiteSpace(url)) return new(400, "property.error.photoUrlRequired");

    var position = body["position"] is not null ? WaveAHelpers.ReadInt(body["position"]) : 0;
    var created = await database.Create(PhotosTable, new JsonObject
    {
      ["propertyId"] = propertyId,
      ["url"] = url.Trim(),
      ["caption"] = body["caption"]?.DeepClone(),
      ["position"] = position,
    });
    return new(201, null, created.Data);
  }

  public async Task<ResourceHttpResult> ListPhotosAsync(string? userId, string propertyId)
  {
    if (await FindVisiblePropertyAsync(propertyId, userId) is null)
      return new(404, "property.error.notFound");
    var photos = await database.FindMany(PhotosTable, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "propertyId", @operator = "=", value = propertyId } },
      orderBy = new[]
      {
        new { field = "position", direction = "asc" },
        new { field = "createdAt", direction = "asc" },
      },
    }));
    return new(200, null, photos);
  }

  public async Task<ResourceHttpResult> CreateAmenityAsync(string? userId, string propertyId, JsonObject? input)
  {
    if (string.IsNullOrEmpty(userId)) return new(401, "property.error.unauthorized");
    var prop = await database.FindById(PropertiesTable, propertyId);
    if (prop is null || prop["deletedAt"] is not null) return new(404, "property.error.notFound");
    if (prop["ownerId"]?.ToString() != userId) return new(403, "property.error.forbidden");

    var body = input ?? new JsonObject();
    var rawCode = WaveAHelpers.ReadString(body["code"]);
    var label = WaveAHelpers.ReadString(body["label"]);
    if (string.IsNullOrWhiteSpace(rawCode) || string.IsNullOrWhiteSpace(label))
      return new(400, "property.error.amenityFieldsRequired");

    var code = rawCode.Trim().ToLowerInvariant();
    var existing = await database.FindOne(AmenitiesTable, WaveAHelpers.ToElement(new[]
    {
      new { field = "propertyId", @operator = "=", value = propertyId },
      new { field = "code", @operator = "=", value = code },
    }));
    if (existing is not null) return new(409, "property.error.amenityExists");

    var created = await database.Create(AmenitiesTable, new JsonObject
    {
      ["propertyId"] = propertyId,
      ["code"] = code,
      ["label"] = label.Trim(),
    });
    return new(201, null, created.Data);
  }

  public async Task<ResourceHttpResult> ListAmenitiesAsync(string? userId, string propertyId)
  {
    if (await FindVisiblePropertyAsync(propertyId, userId) is null)
      return new(404, "property.error.notFound");
    var amenities = await database.FindMany(AmenitiesTable, WaveAHelpers.ToElement(new
    {
      where = new[] { new { field = "propertyId", @operator = "=", value = propertyId } },
      orderBy = new[] { new { field = "code", direction = "asc" } },
    }));
    return new(200, null, amenities);
  }
}
