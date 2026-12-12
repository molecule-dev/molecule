using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public sealed record SlugOptions(string Separator = "-", int MaxLength = 80, int MaxNumbered = 20, bool AlwaysSuffix = false, string? Fallback = null, string? ExcludeId = null);
public static class Slugs
{
  public static string Slugify(string text, SlugOptions? options = null)
  {
    options ??= new();
    var folded = new StringBuilder();
    foreach (var rune in text.Normalize(NormalizationForm.FormKD).EnumerateRunes())
    {
      if (Rune.GetUnicodeCategory(rune) is System.Globalization.UnicodeCategory.NonSpacingMark or System.Globalization.UnicodeCategory.SpacingCombiningMark or System.Globalization.UnicodeCategory.EnclosingMark) continue;
      var c = Rune.ToLowerInvariant(rune).ToString();
      folded.Append(c switch { "ß" => "ss", "æ" => "ae", "œ" => "oe", "ø" => "o", "đ" or "ð" => "d", "þ" => "th", "ł" => "l", "ı" => "i", _ => c });
    }
    var sep = options.Separator;
    var slug = string.Join(sep, Regex.Matches(folded.ToString(), "[a-z0-9]+").Select(m => m.Value));
    if (slug.Length > options.MaxLength)
    {
      var limit = options.MaxLength;
      slug = slug[..(limit < 0 ? Math.Max(0, slug.Length + limit) : limit)];
      var boundary = slug.LastIndexOf(sep, StringComparison.Ordinal);
      if (boundary >= limit / 2.0) slug = slug[..(boundary < 0 ? Math.Max(0, slug.Length - 1) : boundary)];
    }
    return sep.Length == 0 ? "" : slug.EndsWith(sep, StringComparison.Ordinal) ? slug[..^sep.Length] : slug;
  }

  public static async Task<string> UniqueSlug(string text, Func<string, Task<bool>> isTaken, SlugOptions? options = null)
  {
    options ??= new();
    var root = Slugify(text, options);
    if (root.Length == 0) root = string.IsNullOrEmpty(options.Fallback) ? "item" : options.Fallback;
    var prefix = root + options.Separator;
    if (!options.AlwaysSuffix)
    {
      if (!await isTaken(root)) return root;
      for (int n = 2; n <= options.MaxNumbered; n++) if (!await isTaken(prefix + n)) return prefix + n;
    }
    for (int i = options.AlwaysSuffix ? -5 : 0; i < 10; i++)
    {
      var candidate = prefix + RandomNumberGenerator.GetString("0123456789abcdefghijklmnopqrstuvwxyz", i < 0 ? 6 : 12);
      if (!await isTaken(candidate)) return candidate;
    }
    throw new InvalidOperationException($"No free slug for \"{root}\": every candidate was reported taken");
  }

  public sealed record Row(string? Id);
  public static Task<string> UniqueSlugInTable(string table, string column, string text, Func<string, string, string, Task<Row?>> findOne, SlugOptions? options = null) =>
    UniqueSlug(text, async slug => await findOne(table, column, slug) is Row row && (options?.ExcludeId is null || row.Id != options.ExcludeId), options);
}
