using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Molecule.Core;

public static class WorkflowCondition
{
  private static readonly object Undefined = new();

  public static bool Evaluate(string expression, JsonObject context)
  {
    if (expression.Length > 16384) return false;
    try { return new Parser(expression, context, allowUnsafe: false).Evaluate(); }
    catch (FormatException) { return false; }
  }

  public static bool EvaluateUnsafe(string expression, JsonObject context)
  {
    if (expression.Length > 16384) return false;
    try { return new Parser(expression, context, allowUnsafe: true).Evaluate(); }
    catch (Exception e) when (e is FormatException or InvalidOperationException or ArgumentException) { return false; }
  }

  private static bool Missing(object? value) => value == null || ReferenceEquals(value, Undefined);

  private static object? Value(JsonNode? n) => n?.GetValueKind() switch
  {
    JsonValueKind.String => n.GetValue<string>(),
    JsonValueKind.True => true,
    JsonValueKind.False => false,
    JsonValueKind.Number => double.Parse(n.ToJsonString(), CultureInfo.InvariantCulture),
    _ => (object?)n
  };

  private static bool Truth(object? v) => !Missing(v) && v is not (false or "" or 0d or double.NaN);

  private static string Text(object? v) => v switch
  {
    null => "null",
    string s => s,
    bool b => b ? "true" : "false",
    double n => double.IsNaN(n) ? "NaN" : n.ToString(CultureInfo.InvariantCulture),
    JsonArray a => string.Join(",", a.Select(n => n == null ? "" : Text(Value(n)))),
    JsonObject => "[object Object]",
    _ => "undefined"
  };

  private static double Numeric(object? v) => v switch
  {
    null => 0,
    bool b => b ? 1 : 0,
    double n => n,
    _ => ValidationMiddleware.Number(JsonValue.Create(Text(v)))
  };

  private static bool Equal(object? a, object? b, bool strict)
  {
    if (a is double.NaN || b is double.NaN) return false;
    if (strict || a?.GetType() == b?.GetType()) return Equals(a, b);
    if (Missing(a) || Missing(b)) return Missing(a) && Missing(b);
    if (a is JsonNode && b is JsonNode) return ReferenceEquals(a, b);
    if (a is JsonNode) return Equal(Text(a), b, false);
    if (b is JsonNode) return Equal(a, Text(b), false);
    return Numeric(a) == Numeric(b);
  }

  private static object? Member(object? value, string key)
  {
    if (key is "__proto__" or "constructor" or "prototype") return Undefined;
    if (value is JsonObject dict && dict.TryGetPropertyValue(key, out var item)) return Value(item);
    if (key == "length") return value switch { JsonArray a => (double)a.Count, string s => (double)s.Length, _ => Undefined };
    if (int.TryParse(key, NumberStyles.None, CultureInfo.InvariantCulture, out int i) && i.ToString(CultureInfo.InvariantCulture) == key)
    {
      if (value is JsonArray a && i < a.Count) return Value(a[i]);
      if (value is string s && i < s.Length) return s[i].ToString();
    }
    return Undefined;
  }

  private static object? TemplateMember(object? value, string key)
  {
    if (value is JsonObject dict && dict.TryGetPropertyValue(key, out var item)) return Value(item);
    if (value is JsonArray array)
    {
      if (key == "length") return (double)array.Count;
      if (int.TryParse(key, NumberStyles.None, CultureInfo.InvariantCulture, out int i) && i.ToString(CultureInfo.InvariantCulture) == key && i < array.Count)
        return Value(array[i]);
    }
    return Undefined;
  }

  internal static string Resolve(JsonObject ctx, string path)
  {
    object? value = ctx;
    foreach (var key in path.Split('.'))
    {
      value = TemplateMember(value, key);
      if (ReferenceEquals(value, Undefined)) return "";
    }
    return Missing(value) ? "" : Text(value);
  }

  private sealed class Parser(string text, JsonObject ctx, bool allowUnsafe)
  {
    private int pos;
    private static readonly string[] SafeOps = ["===", "!==", "==", "!=", ">=", "<=", "&&", "||", ">", "<"];
    private static readonly string[] UnsafeOps = ["===", "!==", "==", "!=", ">=", "<=", "&&", "||", ">", "<", "+", "-", "*", "/", "%"];
    private char Peek => pos < text.Length ? text[pos] : '\0';
    private void Space() { while (Peek is ' ' or '\t' or '\n' or '\r') pos++; }
    private bool Take(char c) { Space(); if (Peek != c) return false; pos++; return true; }
    private void Need(char c) { if (!Take(c)) throw new FormatException(); }

    private string Identifier()
    {
      Space();
      var start = pos;
      if (!char.IsAsciiLetter(Peek) && Peek != '_') throw new FormatException();
      while (char.IsAsciiLetterOrDigit(Peek) || Peek == '_') pos++;
      return text[start..pos];
    }

    public bool Evaluate()
    {
      var result = ParseTernary(0);
      Space();
      if (pos != text.Length) throw new FormatException();
      return Truth(result);
    }

    private object? ParseTernary(int depth)
    {
      var condition = Parse(0, depth);
      if (allowUnsafe && Take('?'))
      {
        var whenTrue = ParseTernary(depth + 1);
        Need(':');
        var whenFalse = ParseTernary(depth + 1);
        return Truth(condition) ? whenTrue : whenFalse;
      }
      return condition;
    }

    private object? Parse(int min, int depth)
    {
      var left = Primary(depth + 1);
      var ops = allowUnsafe ? UnsafeOps : SafeOps;
      while (true)
      {
        Space();
        var op = ops.FirstOrDefault(o => text.AsSpan(pos).StartsWith(o, StringComparison.Ordinal));
        var level = op switch
        {
          null => -1,
          "||" => 1,
          "&&" => 2,
          "==" or "===" or "!=" or "!==" => 3,
          ">" or "<" or ">=" or "<=" => 4,
          "+" or "-" => 5,
          _ => 6
        };
        if (op == null || level < min) return left;
        pos += op.Length;
        var right = Parse(level + 1, depth + 1);
        if (op == "||") left = Truth(left) ? left : right;
        else if (op == "&&") left = Truth(left) ? right : left;
        else if (level == 3) left = Equal(left, right, op.Length == 3) == (op[0] == '=');
        else if (level == 4)
        {
          double delta = left is string a && right is string b ? string.CompareOrdinal(a, b) : Numeric(left) - Numeric(right);
          left = op switch { ">" => delta > 0, "<" => delta < 0, ">=" => delta >= 0, _ => delta <= 0 };
        }
        else if (op == "+")
        {
          left = left is string || right is string ? Text(left) + Text(right) : Numeric(left) + Numeric(right);
        }
        else
        {
          left = op switch
          {
            "-" => Numeric(left) - Numeric(right),
            "*" => Numeric(left) * Numeric(right),
            "/" => Numeric(left) / Numeric(right),
            _ => Numeric(left) % Numeric(right)
          };
        }
      }
    }

    private object? InvokeMethod(object? target, string method, List<object?> args)
    {
      if (target is string s)
      {
        return method switch
        {
          "toUpperCase" => s.ToUpperInvariant(),
          "toLowerCase" => s.ToLowerInvariant(),
          "trim" => s.Trim(),
          "includes" => args.Count > 0 && s.Contains(Text(args[0]), StringComparison.Ordinal),
          "startsWith" => args.Count > 0 && s.StartsWith(Text(args[0]), StringComparison.Ordinal),
          "endsWith" => args.Count > 0 && s.EndsWith(Text(args[0]), StringComparison.Ordinal),
          "indexOf" => args.Count > 0 ? (double)s.IndexOf(Text(args[0]), StringComparison.Ordinal) : -1d,
          _ => throw new FormatException()
        };
      }
      if (target is JsonArray arr)
      {
        return method switch
        {
          "includes" => args.Count > 0 && arr.Any(item => Equal(Value(item), args[0], true)),
          "join" => string.Join(args.Count > 0 && !ReferenceEquals(args[0], Undefined) ? Text(args[0]) : ",", arr.Select(item => item == null ? "" : Text(Value(item)))),
          _ => throw new FormatException()
        };
      }
      throw new FormatException();
    }

    private List<object?> ParseArgs(int depth)
    {
      var args = new List<object?>();
      if (Take(')')) return args;
      while (true)
      {
        args.Add(ParseTernary(depth + 1));
        if (Take(')')) return args;
        Need(',');
      }
    }

    private object? Primary(int depth)
    {
      if (depth > 128) throw new FormatException();
      if (Take('!')) return !Truth(Primary(depth + 1));
      if (Take('-')) return -Numeric(Primary(depth + 1));
      if (allowUnsafe && Take('+')) return Numeric(Primary(depth + 1));
      if (Take('(')) { var v = ParseTernary(depth + 1); Need(')'); return v; }
      if (Take('$'))
      {
        object? value = ctx;
        while (true)
        {
          if (Take('.'))
          {
            var name = Identifier();
            if (allowUnsafe && Take('(')) value = InvokeMethod(value, name, ParseArgs(depth + 1));
            else value = Member(value, name);
          }
          else if (Take('[')) { var key = ParseTernary(depth + 1); Need(']'); value = Member(value, Text(key)); }
          else return value;
        }
      }
      if (Peek is '\'' or '"')
      {
        var quote = text[pos++]; var s = new StringBuilder();
        while (pos < text.Length)
        {
          var c = text[pos++];
          if (c == quote) return s.ToString();
          if (c == '\\' && pos < text.Length) c = text[pos++] switch { 'n' => '\n', 'r' => '\r', 't' => '\t', var other => other };
          s.Append(c);
        }
        throw new FormatException();
      }
      if (char.IsAsciiDigit(Peek))
      {
        var start = pos; while (char.IsAsciiDigit(Peek) || Peek == '.') pos++;
        return double.TryParse(text[start..pos], NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var number) ? number : double.NaN;
      }
      var ident = Identifier();
      if (allowUnsafe && ident == "Array" && Take('.') && Identifier() == "isArray" && Take('('))
      {
        var args = ParseArgs(depth + 1);
        return args.Count > 0 && args[0] is JsonArray;
      }
      return ident switch { "null" => null, "undefined" => Undefined, "false" => false, "true" => true, _ => throw new FormatException() };
    }
  }
}
