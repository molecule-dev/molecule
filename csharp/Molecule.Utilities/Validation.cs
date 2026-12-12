using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public sealed record ValidationIssue(IReadOnlyList<string> Path, string Message);
public sealed record ParseResult<T>(bool Success, T? Data, IReadOnlyList<ValidationIssue> Issues);
public interface ISchema<T>
{
  ParseResult<T> SafeParse(object? data);
  T Parse(object? data);
}

public static class Validation
{
  public static T Validate<T>(ISchema<T> schema, object? data) => schema.Parse(data);
  public static ParseResult<T> SafeParse<T>(ISchema<T> schema, object? data) => schema.SafeParse(data);
  public static T GetValidProps<T>(string name, ISchema<T> schema, object? props)
  {
    var result = schema.SafeParse(props);
    if (result.Success) return result.Data!;
    throw new ArgumentException(string.Join(", ", result.Issues.Select(issue => $"{name}.{string.Join('.', issue.Path)}: {issue.Message}")));
  }

  private const string Space = @"\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
  private static readonly Regex Loose = new(@"^[^@" + Space + @"]+@[^@" + Space + @"]+\.[^@" + Space + @"]+\z", RegexOptions.NonBacktracking);
  private static readonly Regex Strict = new("""^(([^<>()\[\]\\.,;:\s@"]+(\.[^<>()\[\]\\.,;:\s@"]+)*)|("[^\n\r\u2028\u2029]+"))@((\[?[0-9]{1,3}(\.[0-9]{1,3}){3}\]?)|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))\z""".Replace(@"\s", Space), RegexOptions.NonBacktracking);
  private static readonly Regex Uuid = new(@"^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-8][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}|ffffffff-ffff-ffff-ffff-ffffffffffff)\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
  public static bool IsEmail(string value, bool strict = false) => (strict ? Strict : Loose).IsMatch(value);
  public static bool IsUuid(string value) => Uuid.IsMatch(value);
}
