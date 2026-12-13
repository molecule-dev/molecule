using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace Molecule.Utilities;

public sealed record FormulaError(string Code, string? Message = null);

public readonly record struct CellCoord(int Col, int Row);

public readonly record struct CellRange(CellCoord Start, CellCoord End);

public abstract record FormulaAst;
public sealed record NumberLiteralAst(double Value) : FormulaAst;
public sealed record StringLiteralAst(string Value) : FormulaAst;
public sealed record BooleanLiteralAst(bool Value) : FormulaAst;
public sealed record ErrorLiteralAst(string Code) : FormulaAst;
public sealed record ReferenceAst(CellCoord Coord, string Text) : FormulaAst;
public sealed record RangeAst(CellRange Range, string Text) : FormulaAst;
public sealed record UnaryOpAst(string Op, FormulaAst Operand) : FormulaAst;
public sealed record BinaryOpAst(string Op, FormulaAst Left, FormulaAst Right) : FormulaAst;
public sealed record FunctionCallAst(string Name, IReadOnlyList<FormulaAst> Args) : FormulaAst;

public sealed record EvaluateOptions(Func<DateTimeOffset>? Now = null);

public sealed record SheetConfig(int NumCols = 16384, int NumRows = 1048576);

public static partial class FormulaEngine
{
  private static readonly DateTimeOffset ExcelEpoch = new(1899, 12, 30, 0, 0, 0, TimeSpan.Zero);
  private const double MsPerDay = 86_400_000.0;

  private static readonly string[] ErrorCodes =
    ["#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#CIRC!"];

  private static readonly HashSet<string> TwoCharOps = new(["<=", ">=", "<>"], StringComparer.Ordinal);
  private static readonly HashSet<char> SingleOps = ['+', '-', '*', '/', '^', '&', '=', '<', '>', '%'];

  [GeneratedRegex(@"^\$?([A-Za-z]+)\$?(\d+)$")]
  private static partial Regex RefRegex();

  [GeneratedRegex(@"^(\$?[A-Za-z]+\$?\d+):(\$?[A-Za-z]+\$?\d+)$")]
  private static partial Regex RangeRegex();

  [GeneratedRegex(@"^(<=|>=|<>|<|>|=)?(.*)$")]
  private static partial Regex CriteriaRegex();

  [GeneratedRegex(@"\s+")]
  private static partial Regex MultiSpaceRegex();

  public static FormulaError MakeError(string code, string? message = null) => new(code, message);

  public static bool IsError(object? value) => value is FormulaError;

  public static double DateToSerial(DateTimeOffset date) =>
    (date.ToUniversalTime() - ExcelEpoch).TotalMilliseconds / MsPerDay;

  public static DateTimeOffset SerialToDate(double serial) =>
    ExcelEpoch.AddMilliseconds(serial * MsPerDay);

  public static object ToNumber(object? value)
  {
    if (value is FormulaError err) return err;
    if (value is null) return 0.0;
    if (value is double d) return d;
    if (value is int i) return (double)i;
    if (value is long l) return (double)l;
    if (value is bool b) return b ? 1.0 : 0.0;
    if (value is DateTimeOffset dto) return DateToSerial(dto);
    if (value is string s)
    {
      if (string.IsNullOrWhiteSpace(s)) return 0.0;
      if (double.TryParse(s.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var n) && double.IsFinite(n))
        return n;
      return MakeError("#VALUE!", $"Cannot coerce \"{s}\" to number");
    }
    return MakeError("#VALUE!");
  }

  public static object ToStringValue(object? value)
  {
    if (value is FormulaError err) return err;
    if (value is null) return "";
    if (value is string s) return s;
    if (value is double d)
      return double.IsFinite(d) ? FormatJsNumber(d) : MakeError("#NUM!");
    if (value is int i) return i.ToString(CultureInfo.InvariantCulture);
    if (value is long l) return l.ToString(CultureInfo.InvariantCulture);
    if (value is bool b) return b ? "TRUE" : "FALSE";
    if (value is DateTimeOffset dto)
      return dto.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    return MakeError("#VALUE!");
  }

  public static object ToBoolean(object? value)
  {
    if (value is FormulaError err) return err;
    if (value is bool b) return b;
    if (value is null) return false;
    if (value is double d) return d != 0.0;
    if (value is int i) return i != 0;
    if (value is long l) return l != 0;
    if (value is string s)
    {
      var u = s.Trim().ToUpperInvariant();
      if (u == "TRUE") return true;
      if (u == "FALSE") return false;
      return MakeError("#VALUE!", $"Cannot coerce \"{s}\" to boolean");
    }
    return MakeError("#VALUE!");
  }

  private static string FormatJsNumber(double d) =>
    d == 0 ? "0" : d.ToString("G15", CultureInfo.InvariantCulture);

  public static object CompareValues(object? left, object? right)
  {
    if (left is FormulaError le) return le;
    if (right is FormulaError re) return re;
    left = NormalizeScalar(left);
    right = NormalizeScalar(right);

    if (left is double or bool or null)
    {
      var ln = ToNumber(left);
      if (ln is FormulaError err) return err;
      if (right is string) return -1;
      var rn = ToNumber(right);
      if (rn is FormulaError err2) return err2;
      var ld = (double)ln;
      var rd = (double)rn;
      return ld == rd ? 0 : ld < rd ? -1 : 1;
    }
    if (left is DateTimeOffset ldt)
    {
      var ld = DateToSerial(ldt);
      var rn = ToNumber(right);
      if (rn is FormulaError err) return err;
      var rd = (double)rn;
      return ld == rd ? 0 : ld < rd ? -1 : 1;
    }
    if (left is string ls)
    {
      if (right is double or bool or null or DateTimeOffset) return 1;
      if (right is string rs)
      {
        var cmp = string.CompareOrdinal(ls.ToUpperInvariant(), rs.ToUpperInvariant());
        return cmp == 0 ? 0 : cmp < 0 ? -1 : 1;
      }
    }
    return MakeError("#VALUE!");
  }

  private static object? NormalizeScalar(object? value) => value switch
  {
    int i => (double)i,
    long l => (double)l,
    float f => (double)f,
    decimal m => (double)m,
    _ => value
  };

  public static int ColumnLettersToIndex(string letters)
  {
    var n = 0;
    foreach (var ch in letters.ToUpperInvariant())
    {
      var code = ch - 64;
      if (code < 1 || code > 26) throw new ArgumentException($"Invalid column letter: {letters}");
      n = n * 26 + code;
    }
    return n - 1;
  }

  public static string ColumnIndexToLetters(int index)
  {
    if (index < 0) throw new ArgumentException($"Invalid column index: {index}");
    var n = index + 1;
    var sb = new StringBuilder();
    while (n > 0)
    {
      var r = (n - 1) % 26;
      sb.Insert(0, (char)('A' + r));
      n = (n - 1) / 26;
    }
    return sb.ToString();
  }

  public static CellCoord? ParseCellReference(string reference)
  {
    var m = RefRegex().Match(reference);
    if (!m.Success) return null;
    var col = ColumnLettersToIndex(m.Groups[1].Value);
    if (!int.TryParse(m.Groups[2].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var row1) || row1 < 1)
      return null;
    return new CellCoord(col, row1 - 1);
  }

  public static CellRange? ParseCellRange(string reference)
  {
    var m = RangeRegex().Match(reference);
    if (!m.Success) return null;
    var a = ParseCellReference(m.Groups[1].Value);
    var b = ParseCellReference(m.Groups[2].Value);
    if (a is null || b is null) return null;
    return new CellRange(
      new CellCoord(Math.Min(a.Value.Col, b.Value.Col), Math.Min(a.Value.Row, b.Value.Row)),
      new CellCoord(Math.Max(a.Value.Col, b.Value.Col), Math.Max(a.Value.Row, b.Value.Row)));
  }

  public static string FormatCellReference(CellCoord coord) =>
    $"{ColumnIndexToLetters(coord.Col)}{coord.Row + 1}";

  public static string CoordKey(CellCoord coord) => $"{coord.Col},{coord.Row}";

  public static IEnumerable<CellCoord> IterateRange(CellRange range)
  {
    for (var r = range.Start.Row; r <= range.End.Row; r++)
      for (var c = range.Start.Col; c <= range.End.Col; c++)
        yield return new CellCoord(c, r);
  }

  public static IReadOnlyList<CellCoord> CollectReferences(FormulaAst node)
  {
    List<CellCoord> acc = [];
    WalkRefs(node, acc);
    return acc;
  }

  private static void WalkRefs(FormulaAst node, List<CellCoord> acc)
  {
    switch (node)
    {
      case ReferenceAst r: acc.Add(r.Coord); break;
      case RangeAst rg: acc.AddRange(IterateRange(rg.Range)); break;
      case UnaryOpAst u: WalkRefs(u.Operand, acc); break;
      case BinaryOpAst b: WalkRefs(b.Left, acc); WalkRefs(b.Right, acc); break;
      case FunctionCallAst c:
        foreach (var a in c.Args) WalkRefs(a, acc);
        break;
    }
  }

  public static (List<string> Order, HashSet<string> Cycle) TopologicalSort(
    IReadOnlyDictionary<string, HashSet<string>> dependents,
    IEnumerable<string> keys)
  {
    var set = new HashSet<string>(keys, StringComparer.Ordinal);
    var inDegree = new Dictionary<string, int>(StringComparer.Ordinal);
    foreach (var k in set) inDegree[k] = 0;
    foreach (var k in set)
    {
      if (!dependents.TryGetValue(k, out var outs)) continue;
      foreach (var target in outs)
        if (set.Contains(target)) inDegree[target] = inDegree[target] + 1;
    }
    var queue = new Queue<string>();
    foreach (var (k, d) in inDegree)
      if (d == 0) queue.Enqueue(k);

    List<string> order = [];
    var orderSet = new HashSet<string>(StringComparer.Ordinal);
    while (queue.Count > 0)
    {
      var k = queue.Dequeue();
      order.Add(k);
      orderSet.Add(k);
      if (!dependents.TryGetValue(k, out var outs)) continue;
      foreach (var target in outs)
      {
        if (!set.Contains(target)) continue;
        var next = inDegree[target] - 1;
        inDegree[target] = next;
        if (next == 0) queue.Enqueue(target);
      }
    }

    var cycle = new HashSet<string>(StringComparer.Ordinal);
    foreach (var k in set)
      if (!orderSet.Contains(k)) cycle.Add(k);
    return (order, cycle);
  }

  private readonly record struct Token(string Kind, string Value, int Position, string? ErrorCode = null);

  private static List<Token> Tokenize(string input)
  {
    List<Token> tokens = [];
    var i = 0;
    while (i < input.Length)
    {
      var ch = input[i];
      if (ch is ' ' or '\t' or '\n' or '\r') { i++; continue; }

      if (ch == '"')
      {
        var start = i++;
        var sb = new StringBuilder();
        while (i < input.Length)
        {
          var c = input[i];
          if (c == '"')
          {
            if (i + 1 < input.Length && input[i + 1] == '"') { sb.Append('"'); i += 2; continue; }
            break;
          }
          sb.Append(c);
          i++;
        }
        if (i >= input.Length || input[i] != '"')
          throw new InvalidOperationException($"Unterminated string literal at position {start}");
        i++;
        tokens.Add(new("string", sb.ToString(), start));
        continue;
      }

      if (ch == '#')
      {
        var start = i;
        string? matched = null;
        foreach (var code in ErrorCodes)
        {
          if (input.AsSpan(i).StartsWith(code, StringComparison.Ordinal))
          {
            matched = code;
            break;
          }
        }
        if (matched is null) throw new InvalidOperationException($"Unrecognized error code at position {start}");
        tokens.Add(new("error", matched, start, matched));
        i += matched.Length;
        continue;
      }

      if (IsDigit(ch) || (ch == '.' && i + 1 < input.Length && IsDigit(input[i + 1])))
      {
        var start = i;
        while (i < input.Length && IsDigit(input[i])) i++;
        if (i < input.Length && input[i] == '.')
        {
          i++;
          while (i < input.Length && IsDigit(input[i])) i++;
        }
        if (i < input.Length && input[i] is 'e' or 'E')
        {
          i++;
          if (i < input.Length && input[i] is '+' or '-') i++;
          while (i < input.Length && IsDigit(input[i])) i++;
        }
        tokens.Add(new("number", input[start..i], start));
        continue;
      }

      if (IsLetter(ch) || ch is '$' or '_')
      {
        var start = i;
        while (i < input.Length && (IsLetter(input[i]) || IsDigit(input[i]) || input[i] is '$' or '_' or '.' or ':')) i++;
        var text = input[start..i];
        if (text.Equals("TRUE", StringComparison.OrdinalIgnoreCase))
          tokens.Add(new("boolean", "TRUE", start));
        else if (text.Equals("FALSE", StringComparison.OrdinalIgnoreCase))
          tokens.Add(new("boolean", "FALSE", start));
        else if (RangeRegex().IsMatch(text))
          tokens.Add(new("range", text, start));
        else if (RefRegex().IsMatch(text))
          tokens.Add(new("reference", text, start));
        else
          tokens.Add(new("identifier", text, start));
        continue;
      }

      if (i + 1 < input.Length && TwoCharOps.Contains(input[i..(i + 2)]))
      {
        tokens.Add(new("op", input[i..(i + 2)], i));
        i += 2;
        continue;
      }

      if (SingleOps.Contains(ch))
      {
        tokens.Add(new("op", ch.ToString(), i));
        i++;
        continue;
      }

      if (ch == '(') { tokens.Add(new("lparen", "(", i++)); continue; }
      if (ch == ')') { tokens.Add(new("rparen", ")", i++)); continue; }
      if (ch == ',') { tokens.Add(new("comma", ",", i++)); continue; }

      throw new InvalidOperationException($"Unexpected character '{ch}' at position {i}");
    }
    return tokens;
  }

  private static bool IsDigit(char c) => c is >= '0' and <= '9';
  private static bool IsLetter(char c) => c is (>= 'A' and <= 'Z') or (>= 'a' and <= 'z');

  public static FormulaAst ParseFormula(string input)
  {
    var trimmed = input.TrimStart();
    var body = trimmed.StartsWith('=') ? trimmed[1..] : input;
    var tokens = Tokenize(body);
    if (tokens.Count == 0) throw new InvalidOperationException("Empty formula");
    var parser = new Parser(tokens);
    var node = parser.ParseExpression();
    if (!parser.AtEnd)
      throw new InvalidOperationException($"Unexpected token '{parser.Peek!.Value.Value}' at position {parser.Peek.Value.Position}");
    return node;
  }

  private sealed class Parser(List<Token> tokens)
  {
    private int pos;
    public bool AtEnd => pos >= tokens.Count;
    public Token? Peek => pos < tokens.Count ? tokens[pos] : null;
    private Token Consume() => pos < tokens.Count ? tokens[pos++] : throw new InvalidOperationException("Unexpected end of formula");

    public FormulaAst ParseExpression() => ParseComparison();

    private FormulaAst ParseComparison()
    {
      var left = ParseConcat();
      while (Peek is { Kind: "op", Value: "=" or "<>" or "<" or "<=" or ">" or ">=" } t)
      {
        Consume();
        left = new BinaryOpAst(t.Value, left, ParseConcat());
      }
      return left;
    }

    private FormulaAst ParseConcat()
    {
      var left = ParseAddSub();
      while (Peek is { Kind: "op", Value: "&" })
      {
        Consume();
        left = new BinaryOpAst("&", left, ParseAddSub());
      }
      return left;
    }

    private FormulaAst ParseAddSub()
    {
      var left = ParseMulDiv();
      while (Peek is { Kind: "op", Value: "+" or "-" } t)
      {
        Consume();
        left = new BinaryOpAst(t.Value, left, ParseMulDiv());
      }
      return left;
    }

    private FormulaAst ParseMulDiv()
    {
      var left = ParsePower();
      while (Peek is { Kind: "op", Value: "*" or "/" } t)
      {
        Consume();
        left = new BinaryOpAst(t.Value, left, ParsePower());
      }
      return left;
    }

    private FormulaAst ParsePower()
    {
      var left = ParsePercent();
      if (Peek is { Kind: "op", Value: "^" })
      {
        Consume();
        return new BinaryOpAst("^", left, ParsePower());
      }
      return left;
    }

    private FormulaAst ParsePercent()
    {
      var operand = ParseUnary();
      if (Peek is { Kind: "op", Value: "%" })
      {
        Consume();
        return new UnaryOpAst("%", operand);
      }
      return operand;
    }

    private FormulaAst ParseUnary()
    {
      if (Peek is { Kind: "op", Value: "+" or "-" } t)
      {
        Consume();
        return new UnaryOpAst(t.Value, ParseUnary());
      }
      return ParsePrimary();
    }

    private FormulaAst ParsePrimary()
    {
      var t = Consume();
      switch (t.Kind)
      {
        case "number":
          return new NumberLiteralAst(double.Parse(t.Value, CultureInfo.InvariantCulture));
        case "string":
          return new StringLiteralAst(t.Value);
        case "boolean":
          return new BooleanLiteralAst(t.Value == "TRUE");
        case "error":
          return new ErrorLiteralAst(t.ErrorCode!);
        case "reference":
          {
            var coord = ParseCellReference(t.Value)
              ?? throw new InvalidOperationException($"Invalid reference '{t.Value}' at position {t.Position}");
            return new ReferenceAst(coord, t.Value);
          }
        case "range":
          {
            var range = ParseCellRange(t.Value)
              ?? throw new InvalidOperationException($"Invalid range '{t.Value}' at position {t.Position}");
            return new RangeAst(range, t.Value);
          }
        case "identifier":
          {
            if (Peek is { Kind: "lparen" })
            {
              Consume();
              List<FormulaAst> args = [];
              if (Peek is not { Kind: "rparen" })
              {
                args.Add(ParseExpression());
                while (Peek is { Kind: "comma" })
                {
                  Consume();
                  args.Add(ParseExpression());
                }
              }
              var close = Consume();
              if (close.Kind != "rparen") throw new InvalidOperationException($"Expected ')' at position {close.Position}");
              return new FunctionCallAst(t.Value.ToUpperInvariant(), args);
            }
            return new FunctionCallAst(t.Value.ToUpperInvariant(), []);
          }
        case "lparen":
          {
            var inner = ParseExpression();
            var close = Consume();
            if (close.Kind != "rparen") throw new InvalidOperationException($"Expected ')' at position {close.Position}");
            return inner;
          }
        default:
          throw new InvalidOperationException($"Unexpected token '{t.Value}' at position {t.Position}");
      }
    }
  }

  public static object? Evaluate(FormulaAst node, Func<CellCoord, object?> resolveCell, EvaluateOptions? options = null)
  {
    var nowFn = options?.Now ?? (() => DateTimeOffset.UtcNow);
    return EvalNode(node, resolveCell, nowFn);
  }

  private static object? EvalNode(FormulaAst node, Func<CellCoord, object?> resolveCell, Func<DateTimeOffset> nowFn) => node switch
  {
    NumberLiteralAst n => n.Value,
    StringLiteralAst s => s.Value,
    BooleanLiteralAst b => b.Value,
    ErrorLiteralAst e => MakeError(e.Code),
    ReferenceAst r => NormalizeScalar(resolveCell(r.Coord)),
    RangeAst rg => NormalizeScalar(resolveCell(rg.Range.Start)),
    UnaryOpAst u => EvalUnary(u.Op, EvalNode(u.Operand, resolveCell, nowFn)),
    BinaryOpAst b => EvalBinary(b.Op, EvalNode(b.Left, resolveCell, nowFn), EvalNode(b.Right, resolveCell, nowFn)),
    FunctionCallAst c => EvalCall(c.Name, c.Args, resolveCell, nowFn),
    _ => MakeError("#VALUE!")
  };

  private static object? EvalUnary(string op, object? operand)
  {
    if (operand is FormulaError err) return err;
    var n = ToNumber(operand);
    if (n is FormulaError ne) return ne;
    var d = (double)n;
    return op switch
    {
      "+" => d,
      "-" => -d,
      "%" => d / 100.0,
      _ => MakeError("#VALUE!")
    };
  }

  private static object? EvalBinary(string op, object? left, object? right)
  {
    if (left is FormulaError le) return le;
    if (right is FormulaError re) return re;
    if (op == "&")
    {
      var ls = ToStringValue(left);
      if (ls is FormulaError e1) return e1;
      var rs = ToStringValue(right);
      if (rs is FormulaError e2) return e2;
      return (string)ls + (string)rs;
    }
    if (op is "=" or "<>" or "<" or "<=" or ">" or ">=")
    {
      var cmpObj = CompareValues(left, right);
      if (cmpObj is FormulaError ce) return ce;
      var cmp = (int)cmpObj;
      return op switch
      {
        "=" => cmp == 0,
        "<>" => cmp != 0,
        "<" => cmp < 0,
        "<=" => cmp <= 0,
        ">" => cmp > 0,
        ">=" => cmp >= 0,
        _ => MakeError("#VALUE!")
      };
    }

    var l = ToNumber(left);
    if (l is FormulaError eL) return eL;
    var r = ToNumber(right);
    if (r is FormulaError eR) return eR;
    var ld = (double)l;
    var rd = (double)r;
    return op switch
    {
      "+" => ld + rd,
      "-" => ld - rd,
      "*" => ld * rd,
      "/" => rd == 0 ? MakeError("#DIV/0!") : ld / rd,
      "^" => Math.Pow(ld, rd) is var p && double.IsFinite(p) ? p : MakeError("#NUM!"),
      _ => MakeError("#VALUE!", $"Unknown operator: {op}")
    };
  }

  private sealed record ArgValue(bool IsRange, object? Scalar, IReadOnlyList<object?>? Range);

  private static object? EvalCall(string name, IReadOnlyList<FormulaAst> argNodes, Func<CellCoord, object?> resolveCell, Func<DateTimeOffset> nowFn)
  {
    List<ArgValue> args = new(argNodes.Count);
    foreach (var a in argNodes)
    {
      if (a is RangeAst rg)
      {
        List<object?> expanded = [];
        foreach (var c in IterateRange(rg.Range)) expanded.Add(NormalizeScalar(resolveCell(c)));
        args.Add(new ArgValue(true, null, expanded));
      }
      else
      {
        args.Add(new ArgValue(false, EvalNode(a, resolveCell, nowFn), null));
      }
    }

    return name switch
    {
      "SUM" => FnSum(args),
      "AVERAGE" or "AVG" => FnAverage(args),
      "MIN" => FnMin(args),
      "MAX" => FnMax(args),
      "COUNT" => FnCount(args),
      "COUNTA" => FnCountA(args),
      "COUNTIF" => FnCountIf(args),
      "SUMIF" => FnSumIf(args),
      "IF" => FnIf(args),
      "AND" => FnAnd(args),
      "OR" => FnOr(args),
      "NOT" => FnNot(args),
      "IFS" => FnIfs(args),
      "SWITCH" => FnSwitch(args),
      "IFERROR" => FnIfError(args),
      "ISERROR" => args.Count > 0 && AsScalar(args[0]) is FormulaError,
      "ISNUMBER" => args.Count > 0 && AsScalar(args[0]) is double,
      "ISBLANK" => args.Count == 0 || AsScalar(args[0]) is null,
      "CONCAT" or "CONCATENATE" => FnConcat(args),
      "LEFT" => FnLeft(args),
      "RIGHT" => FnRight(args),
      "MID" => FnMid(args),
      "LEN" => FnLen(args),
      "TRIM" => FnTrim(args),
      "UPPER" => FnUpper(args),
      "LOWER" => FnLower(args),
      "SUBSTITUTE" => FnSubstitute(args),
      "ROUND" => FnRound(args),
      "ABS" => FnAbs(args),
      "MOD" => FnMod(args),
      "POWER" => FnPower(args),
      "SQRT" => FnSqrt(args),
      "INT" => FnInt(args),
      "CEILING" => FnCeiling(args),
      "FLOOR" => FnFloor(args),
      "DATE" => FnDate(args),
      "TODAY" => FnToday(nowFn),
      "NOW" => nowFn(),
      "YEAR" => FnDatePart(args, d => d.Year),
      "MONTH" => FnDatePart(args, d => d.Month),
      "DAY" => FnDatePart(args, d => d.Day),
      "DATEDIFF" or "DATEDIF" => FnDateDiff(args),
      _ => MakeError("#NAME?", $"Unknown function: {name}")
    };
  }

  private static IEnumerable<object?> Flatten(ArgValue arg) => arg.IsRange ? arg.Range! : [arg.Scalar];
  private static IEnumerable<object?> FlattenAll(List<ArgValue> args) => args.SelectMany(Flatten);
  private static object? AsScalar(ArgValue arg) => arg.IsRange ? (arg.Range!.Count == 0 ? null : arg.Range[0]) : arg.Scalar;
  private static object AsScalarNumber(ArgValue arg) => ToNumber(AsScalar(arg));

  private static object? FnSum(List<ArgValue> args)
  {
    var total = 0.0;
    foreach (var v in FlattenAll(args))
    {
      if (v is FormulaError e) return e;
      if (v is double d) total += d;
      else if (v is DateTimeOffset dto) total += DateToSerial(dto);
      else if (v is bool b) total += b ? 1 : 0;
    }
    return total;
  }

  private static object? FnAverage(List<ArgValue> args)
  {
    var total = 0.0;
    var count = 0;
    foreach (var v in FlattenAll(args))
    {
      if (v is FormulaError e) return e;
      if (v is double d) { total += d; count++; }
      else if (v is bool b) { total += b ? 1 : 0; count++; }
      else if (v is DateTimeOffset dto) { total += DateToSerial(dto); count++; }
    }
    return count == 0 ? MakeError("#DIV/0!") : total / count;
  }

  private static object? FnMin(List<ArgValue> args)
  {
    var min = double.PositiveInfinity;
    var seen = false;
    foreach (var v in FlattenAll(args))
    {
      if (v is FormulaError e) return e;
      if (v is double d) { if (d < min) min = d; seen = true; }
      else if (v is DateTimeOffset dto) { var n = DateToSerial(dto); if (n < min) min = n; seen = true; }
      else if (v is bool b) { var n = b ? 1.0 : 0.0; if (n < min) min = n; seen = true; }
    }
    return seen ? min : 0.0;
  }

  private static object? FnMax(List<ArgValue> args)
  {
    var max = double.NegativeInfinity;
    var seen = false;
    foreach (var v in FlattenAll(args))
    {
      if (v is FormulaError e) return e;
      if (v is double d) { if (d > max) max = d; seen = true; }
      else if (v is DateTimeOffset dto) { var n = DateToSerial(dto); if (n > max) max = n; seen = true; }
      else if (v is bool b) { var n = b ? 1.0 : 0.0; if (n > max) max = n; seen = true; }
    }
    return seen ? max : 0.0;
  }

  private static object? FnCount(List<ArgValue> args) =>
    (double)FlattenAll(args).Count(v => v is double or DateTimeOffset);

  private static object? FnCountA(List<ArgValue> args) =>
    (double)FlattenAll(args).Count(v => v is not null && v is not "");

  private static bool MatchesCriteria(object? value, object? criteria)
  {
    if (value is FormulaError || criteria is FormulaError) return false;
    var critStr = criteria switch
    {
      string s => s,
      double d => FormatJsNumber(d),
      bool b => b ? "TRUE" : "FALSE",
      _ => ""
    };
    var m = CriteriaRegex().Match(critStr);
    var op = m.Groups[1].Success ? m.Groups[1].Value : "=";
    var rhsRaw = m.Groups[2].Value;
    object? rhs = rhsRaw;
    if (!string.IsNullOrWhiteSpace(rhsRaw) && double.TryParse(rhsRaw.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var num) && double.IsFinite(num))
      rhs = num;
    if (rhsRaw.Equals("TRUE", StringComparison.OrdinalIgnoreCase)) rhs = true;
    if (rhsRaw.Equals("FALSE", StringComparison.OrdinalIgnoreCase)) rhs = false;

    if (op == "=" && rhs is string rs && (rs.Contains('*') || rs.Contains('?')))
    {
      if (value is not string vs) return false;
      var pat = Regex.Escape(rs).Replace("\\*", ".*", StringComparison.Ordinal).Replace("\\?", ".", StringComparison.Ordinal);
      return Regex.IsMatch(vs, $"^{pat}$", RegexOptions.IgnoreCase);
    }

    var cmpObj = CompareValues(value, rhs);
    if (cmpObj is FormulaError) return false;
    var cmp = (int)cmpObj;
    return op switch
    {
      "=" => cmp == 0,
      "<>" => cmp != 0,
      "<" => cmp < 0,
      "<=" => cmp <= 0,
      ">" => cmp > 0,
      ">=" => cmp >= 0,
      _ => false
    };
  }

  private static object? FnCountIf(List<ArgValue> args)
  {
    if (args.Count != 2) return MakeError("#VALUE!", "COUNTIF requires exactly 2 arguments");
    var crit = AsScalar(args[1]);
    if (crit is FormulaError ce) return ce;
    var n = 0;
    foreach (var v in Flatten(args[0]))
    {
      if (v is FormulaError ve) return ve;
      if (MatchesCriteria(v, crit)) n++;
    }
    return (double)n;
  }

  private static object? FnSumIf(List<ArgValue> args)
  {
    if (args.Count is < 2 or > 3) return MakeError("#VALUE!", "SUMIF requires 2 or 3 arguments");
    var matchRange = Flatten(args[0]).ToArray();
    var crit = AsScalar(args[1]);
    if (crit is FormulaError ce) return ce;
    var sumRange = args.Count == 3 ? Flatten(args[2]).ToArray() : matchRange;
    var total = 0.0;
    for (var i = 0; i < matchRange.Length; i++)
    {
      var v = matchRange[i];
      if (v is FormulaError ve) return ve;
      if (!MatchesCriteria(v, crit)) continue;
      var target = i < sumRange.Length ? sumRange[i] : null;
      if (target is FormulaError te) return te;
      if (target is double d) total += d;
      else if (target is DateTimeOffset dto) total += DateToSerial(dto);
      else if (target is bool b) total += b ? 1 : 0;
    }
    return total;
  }

  private static object? FnIf(List<ArgValue> args)
  {
    if (args.Count is < 2 or > 3) return MakeError("#VALUE!", "IF requires 2 or 3 arguments");
    var cond = AsScalar(args[0]);
    if (cond is FormulaError ce) return ce;
    var b = ToBoolean(cond);
    if (b is FormulaError be) return be;
    if ((bool)b) return AsScalar(args[1]);
    return args.Count == 3 ? AsScalar(args[2]) : false;
  }

  private static object? FnAnd(List<ArgValue> args)
  {
    var flat = FlattenAll(args).ToArray();
    if (flat.Length == 0) return MakeError("#VALUE!", "AND requires at least one argument");
    foreach (var v in flat)
    {
      if (v is FormulaError ve) return ve;
      var b = ToBoolean(v);
      if (b is FormulaError be) return be;
      if (!(bool)b) return false;
    }
    return true;
  }

  private static object? FnOr(List<ArgValue> args)
  {
    var flat = FlattenAll(args).ToArray();
    if (flat.Length == 0) return MakeError("#VALUE!", "OR requires at least one argument");
    foreach (var v in flat)
    {
      if (v is FormulaError ve) return ve;
      var b = ToBoolean(v);
      if (b is FormulaError be) return be;
      if ((bool)b) return true;
    }
    return false;
  }

  private static object? FnNot(List<ArgValue> args)
  {
    if (args.Count != 1) return MakeError("#VALUE!", "NOT requires exactly 1 argument");
    var v = AsScalar(args[0]);
    if (v is FormulaError ve) return ve;
    var b = ToBoolean(v);
    return b is FormulaError be ? be : !(bool)b;
  }

  private static object? FnIfs(List<ArgValue> args)
  {
    if (args.Count < 2 || args.Count % 2 != 0) return MakeError("#VALUE!", "IFS requires pairs of (condition, value)");
    for (var i = 0; i < args.Count; i += 2)
    {
      var c = AsScalar(args[i]);
      if (c is FormulaError ce) return ce;
      var b = ToBoolean(c);
      if (b is FormulaError be) return be;
      if ((bool)b) return AsScalar(args[i + 1]);
    }
    return MakeError("#N/A", "IFS: no condition matched");
  }

  private static object? FnSwitch(List<ArgValue> args)
  {
    if (args.Count < 3) return MakeError("#VALUE!", "SWITCH requires at least 3 arguments");
    var subject = AsScalar(args[0]);
    if (subject is FormulaError se) return se;
    var i = 1;
    while (i + 1 < args.Count)
    {
      var cand = AsScalar(args[i]);
      if (cand is FormulaError ce) return ce;
      var cmp = CompareValues(subject, cand);
      if (cmp is int ci && ci == 0) return AsScalar(args[i + 1]);
      i += 2;
    }
    return i < args.Count ? AsScalar(args[i]) : MakeError("#N/A", "SWITCH: no case matched");
  }

  private static object? FnIfError(List<ArgValue> args)
  {
    if (args.Count != 2) return MakeError("#VALUE!", "IFERROR requires 2 arguments");
    var v = AsScalar(args[0]);
    return v is FormulaError ? AsScalar(args[1]) : v;
  }

  private static object? FnConcat(List<ArgValue> args)
  {
    var sb = new StringBuilder();
    foreach (var v in FlattenAll(args))
    {
      if (v is FormulaError e) return e;
      var s = ToStringValue(v);
      if (s is FormulaError se) return se;
      sb.Append((string)s);
    }
    return sb.ToString();
  }

  private static object? FnLeft(List<ArgValue> args)
  {
    var text = ToStringValue(args.Count > 0 ? AsScalar(args[0]) : null);
    if (text is FormulaError te) return te;
    var nObj = args.Count >= 2 ? AsScalarNumber(args[1]) : 1.0;
    if (nObj is FormulaError ne) return ne;
    var n = (double)nObj;
    if (n < 0) return MakeError("#VALUE!");
    var s = (string)text;
    var take = Math.Min(s.Length, (int)Math.Floor(n));
    return s[..take];
  }

  private static object? FnRight(List<ArgValue> args)
  {
    var text = ToStringValue(args.Count > 0 ? AsScalar(args[0]) : null);
    if (text is FormulaError te) return te;
    var nObj = args.Count >= 2 ? AsScalarNumber(args[1]) : 1.0;
    if (nObj is FormulaError ne) return ne;
    var n = (double)nObj;
    if (n < 0) return MakeError("#VALUE!");
    var count = (int)Math.Floor(n);
    if (count == 0) return "";
    var s = (string)text;
    return count >= s.Length ? s : s[^count..];
  }

  private static object? FnMid(List<ArgValue> args)
  {
    if (args.Count != 3) return MakeError("#VALUE!", "MID requires 3 arguments");
    var text = ToStringValue(AsScalar(args[0]));
    if (text is FormulaError te) return te;
    var startObj = AsScalarNumber(args[1]);
    if (startObj is FormulaError se) return se;
    var lenObj = AsScalarNumber(args[2]);
    if (lenObj is FormulaError le) return le;
    var startN = (double)startObj;
    var lenN = (double)lenObj;
    if (startN < 1 || lenN < 0) return MakeError("#VALUE!");
    var s = (string)text;
    var startIdx = (int)Math.Floor(startN) - 1;
    if (startIdx >= s.Length) return "";
    var take = Math.Min(s.Length - startIdx, (int)Math.Floor(lenN));
    return s.Substring(startIdx, take);
  }

  private static object? FnLen(List<ArgValue> args)
  {
    var text = ToStringValue(args.Count > 0 ? AsScalar(args[0]) : null);
    return text is FormulaError te ? te : (double)((string)text).Length;
  }

  private static object? FnTrim(List<ArgValue> args)
  {
    var text = ToStringValue(args.Count > 0 ? AsScalar(args[0]) : null);
    return text is FormulaError te ? te : MultiSpaceRegex().Replace((string)text, " ").Trim();
  }

  private static object? FnUpper(List<ArgValue> args)
  {
    var text = ToStringValue(args.Count > 0 ? AsScalar(args[0]) : null);
    return text is FormulaError te ? te : ((string)text).ToUpperInvariant();
  }

  private static object? FnLower(List<ArgValue> args)
  {
    var text = ToStringValue(args.Count > 0 ? AsScalar(args[0]) : null);
    return text is FormulaError te ? te : ((string)text).ToLowerInvariant();
  }

  private static object? FnSubstitute(List<ArgValue> args)
  {
    if (args.Count is < 3 or > 4) return MakeError("#VALUE!", "SUBSTITUTE requires 3 or 4 arguments");
    var tObj = ToStringValue(AsScalar(args[0]));
    if (tObj is FormulaError te) return te;
    var oObj = ToStringValue(AsScalar(args[1]));
    if (oObj is FormulaError oe) return oe;
    var nObj = ToStringValue(AsScalar(args[2]));
    if (nObj is FormulaError ne) return ne;
    var text = (string)tObj;
    var oldText = (string)oObj;
    var newText = (string)nObj;
    if (oldText.Length == 0) return text;
    if (args.Count == 3) return text.Replace(oldText, newText, StringComparison.Ordinal);

    var instObj = AsScalarNumber(args[3]);
    if (instObj is FormulaError ie) return ie;
    var target = (int)Math.Floor((double)instObj);
    if (target < 1) return MakeError("#VALUE!");
    var count = 0;
    var idx = 0;
    while (idx <= text.Length)
    {
      var found = text.IndexOf(oldText, idx, StringComparison.Ordinal);
      if (found < 0) break;
      count++;
      if (count == target) return text[..found] + newText + text[(found + oldText.Length)..];
      idx = found + oldText.Length;
    }
    return text;
  }

  private static object? FnRound(List<ArgValue> args)
  {
    var nObj = args.Count > 0 ? AsScalarNumber(args[0]) : 0.0;
    if (nObj is FormulaError ne) return ne;
    var dObj = args.Count >= 2 ? AsScalarNumber(args[1]) : 0.0;
    if (dObj is FormulaError de) return de;
    var f = Math.Pow(10, Math.Floor((double)dObj));
    return Math.Floor((double)nObj * f + 0.5) / f;
  }

  private static object? FnAbs(List<ArgValue> args)
  {
    var nObj = args.Count > 0 ? AsScalarNumber(args[0]) : 0.0;
    return nObj is FormulaError ne ? ne : Math.Abs((double)nObj);
  }

  private static object? FnMod(List<ArgValue> args)
  {
    if (args.Count != 2) return MakeError("#VALUE!", "MOD requires 2 arguments");
    var aObj = AsScalarNumber(args[0]);
    if (aObj is FormulaError ae) return ae;
    var bObj = AsScalarNumber(args[1]);
    if (bObj is FormulaError be) return be;
    var a = (double)aObj;
    var b = (double)bObj;
    return b == 0 ? MakeError("#DIV/0!") : a - b * Math.Floor(a / b);
  }

  private static object? FnPower(List<ArgValue> args)
  {
    if (args.Count != 2) return MakeError("#VALUE!", "POWER requires 2 arguments");
    var aObj = AsScalarNumber(args[0]);
    if (aObj is FormulaError ae) return ae;
    var bObj = AsScalarNumber(args[1]);
    if (bObj is FormulaError be) return be;
    var r = Math.Pow((double)aObj, (double)bObj);
    return double.IsFinite(r) ? r : MakeError("#NUM!");
  }

  private static object? FnSqrt(List<ArgValue> args)
  {
    var nObj = args.Count > 0 ? AsScalarNumber(args[0]) : 0.0;
    if (nObj is FormulaError ne) return ne;
    var n = (double)nObj;
    return n < 0 ? MakeError("#NUM!") : Math.Sqrt(n);
  }

  private static object? FnInt(List<ArgValue> args)
  {
    var nObj = args.Count > 0 ? AsScalarNumber(args[0]) : 0.0;
    return nObj is FormulaError ne ? ne : Math.Floor((double)nObj);
  }

  private static object? FnCeiling(List<ArgValue> args)
  {
    var nObj = args.Count > 0 ? AsScalarNumber(args[0]) : 0.0;
    if (nObj is FormulaError ne) return ne;
    var sObj = args.Count >= 2 ? AsScalarNumber(args[1]) : 1.0;
    if (sObj is FormulaError se) return se;
    var sig = (double)sObj;
    return sig == 0 ? 0.0 : Math.Ceiling((double)nObj / sig) * sig;
  }

  private static object? FnFloor(List<ArgValue> args)
  {
    var nObj = args.Count > 0 ? AsScalarNumber(args[0]) : 0.0;
    if (nObj is FormulaError ne) return ne;
    var sObj = args.Count >= 2 ? AsScalarNumber(args[1]) : 1.0;
    if (sObj is FormulaError se) return se;
    var sig = (double)sObj;
    return sig == 0 ? MakeError("#DIV/0!") : Math.Floor((double)nObj / sig) * sig;
  }

  private static object? FnDate(List<ArgValue> args)
  {
    if (args.Count != 3) return MakeError("#VALUE!", "DATE requires 3 arguments");
    var yObj = AsScalarNumber(args[0]);
    if (yObj is FormulaError ye) return ye;
    var mObj = AsScalarNumber(args[1]);
    if (mObj is FormulaError me) return me;
    var dObj = AsScalarNumber(args[2]);
    if (dObj is FormulaError de) return de;
    var y = (int)Math.Truncate((double)yObj);
    var year = y < 100 ? y + 1900 : y;
    var m = (int)Math.Floor((double)mObj);
    var d = (int)Math.Floor((double)dObj);
    return new DateTimeOffset(year, 1, 1, 0, 0, 0, TimeSpan.Zero).AddMonths(m - 1).AddDays(d - 1);
  }

  private static object? FnToday(Func<DateTimeOffset> nowFn)
  {
    var utc = nowFn().ToUniversalTime();
    return new DateTimeOffset(utc.Year, utc.Month, utc.Day, 0, 0, 0, TimeSpan.Zero);
  }

  private static object? FnDatePart(List<ArgValue> args, Func<DateTimeOffset, int> extract)
  {
    var v = args.Count > 0 ? AsScalar(args[0]) : null;
    if (v is FormulaError e) return e;
    if (v is DateTimeOffset dto) return (double)extract(dto.ToUniversalTime());
    var n = ToNumber(v);
    return n is FormulaError ne ? ne : (double)extract(SerialToDate((double)n).ToUniversalTime());
  }

  private static object? FnDateDiff(List<ArgValue> args)
  {
    if (args.Count != 3) return MakeError("#VALUE!", "DATEDIFF requires 3 arguments");
    var sv = AsScalar(args[0]);
    if (sv is FormulaError se) return se;
    var ev = AsScalar(args[1]);
    if (ev is FormulaError ee) return ee;
    var uv = AsScalar(args[2]);
    if (uv is FormulaError ue) return ue;

    DateTimeOffset start;
    if (sv is DateTimeOffset sd) start = sd.ToUniversalTime();
    else
    {
      var sn = ToNumber(sv);
      if (sn is FormulaError sne) return sne;
      start = SerialToDate((double)sn).ToUniversalTime();
    }

    DateTimeOffset end;
    if (ev is DateTimeOffset ed) end = ed.ToUniversalTime();
    else
    {
      var en = ToNumber(ev);
      if (en is FormulaError ene) return ene;
      end = SerialToDate((double)en).ToUniversalTime();
    }

    var unit = Convert.ToString(uv, CultureInfo.InvariantCulture)?.ToUpperInvariant() ?? "";
    var ms = (end - start).TotalMilliseconds;
    return unit switch
    {
      "D" => Math.Truncate(ms / 86_400_000.0),
      "H" => Math.Truncate(ms / 3_600_000.0),
      "MIN" => Math.Truncate(ms / 60_000.0),
      "S" => Math.Truncate(ms / 1000.0),
      "M" => (double)((end.Year - start.Year) * 12 + (end.Month - start.Month) - (end.Day < start.Day ? 1 : 0)),
      "Y" => (double)(end.Year - start.Year - (end.Month < start.Month || (end.Month == start.Month && end.Day < start.Day) ? 1 : 0)),
      _ => MakeError("#NUM!", $"Unknown unit: {unit}")
    };
  }
}

public sealed class FormulaSheet(SheetConfig? config = null)
{
  private sealed class CellRecord
  {
    public object? Value;
    public FormulaAst? Ast;
    public string? Formula;
    public HashSet<string> Precedents = new(StringComparer.Ordinal);
    public object? Computed;
  }

  private readonly SheetConfig cfg = config ?? new SheetConfig();
  private readonly Dictionary<string, CellRecord> cells = new(StringComparer.Ordinal);
  private readonly Dictionary<string, HashSet<string>> dependents = new(StringComparer.Ordinal);

  public void SetValue(string reference, object? value, EvaluateOptions? options = null) =>
    AssignCell(RefToCoord(reference), value, null, null, options);

  public void SetFormula(string reference, string formula, EvaluateOptions? options = null)
  {
    var coord = RefToCoord(reference);
    try
    {
      var ast = FormulaEngine.ParseFormula(formula);
      AssignCell(coord, null, ast, formula, options);
    }
    catch (Exception ex)
    {
      AssignCell(coord, FormulaEngine.MakeError("#VALUE!", ex.Message), null, formula, options);
    }
  }

  public void Clear(string reference, EvaluateOptions? options = null)
  {
    var coord = RefToCoord(reference);
    var key = FormulaEngine.CoordKey(coord);
    if (cells.TryGetValue(key, out var existing))
      foreach (var dep in existing.Precedents)
        if (dependents.TryGetValue(dep, out var set)) set.Remove(key);
    cells.Remove(key);
    RecomputeDownstream(key, options);
  }

  public object? GetValue(string reference)
  {
    var key = FormulaEngine.CoordKey(RefToCoord(reference));
    return cells.TryGetValue(key, out var cell) ? cell.Computed : null;
  }

  public string? GetFormula(string reference)
  {
    var key = FormulaEngine.CoordKey(RefToCoord(reference));
    return cells.TryGetValue(key, out var cell) ? cell.Formula : null;
  }

  public void RecomputeAll(EvaluateOptions? options = null)
  {
    var (order, cycle) = FormulaEngine.TopologicalSort(dependents, cells.Keys);
    foreach (var k in order) EvaluateKey(k, options, cycle);
    foreach (var k in cycle)
      if (cells.TryGetValue(k, out var cell)) cell.Computed = FormulaEngine.MakeError("#CIRC!");
  }

  public object? EvaluateFormula(string formula, EvaluateOptions? options = null)
  {
    FormulaAst ast;
    try { ast = FormulaEngine.ParseFormula(formula); }
    catch (Exception ex) { return FormulaEngine.MakeError("#VALUE!", ex.Message); }
    return FormulaEngine.Evaluate(ast, coord => cells.TryGetValue(FormulaEngine.CoordKey(coord), out var c) ? c.Computed : null, options);
  }

  private CellCoord RefToCoord(string reference)
  {
    var coord = FormulaEngine.ParseCellReference(reference)
      ?? throw new ArgumentException($"Invalid cell reference: {reference}");
    if (coord.Col >= cfg.NumCols || coord.Row >= cfg.NumRows)
      throw new ArgumentOutOfRangeException(nameof(reference), $"Reference out of bounds: {reference}");
    return coord;
  }

  private void AssignCell(CellCoord coord, object? value, FormulaAst? ast, string? formula, EvaluateOptions? options)
  {
    var key = FormulaEngine.CoordKey(coord);
    if (cells.TryGetValue(key, out var existing))
      foreach (var dep in existing.Precedents)
        if (dependents.TryGetValue(dep, out var set)) set.Remove(key);

    var precedents = new HashSet<string>(StringComparer.Ordinal);
    if (ast != null)
    {
      foreach (var c in FormulaEngine.CollectReferences(ast))
      {
        var k = FormulaEngine.CoordKey(c);
        precedents.Add(k);
        if (!dependents.TryGetValue(k, out var set))
        {
          set = new HashSet<string>(StringComparer.Ordinal);
          dependents[k] = set;
        }
        set.Add(key);
      }
    }

    var record = new CellRecord
    {
      Value = value,
      Ast = ast,
      Formula = formula,
      Precedents = precedents,
      Computed = value
    };
    cells[key] = record;
    if (ast != null) EvaluateKey(key, options, []);
    RecomputeDownstream(key, options);
  }

  private void RecomputeDownstream(string rootKey, EvaluateOptions? options)
  {
    var affected = new HashSet<string>(StringComparer.Ordinal);
    var stack = new Stack<string>();
    stack.Push(rootKey);
    while (stack.Count > 0)
    {
      var k = stack.Pop();
      if (!dependents.TryGetValue(k, out var outs)) continue;
      foreach (var t in outs)
      {
        if (affected.Add(t)) stack.Push(t);
      }
    }
    if (affected.Count == 0) return;
    var (order, cycle) = FormulaEngine.TopologicalSort(dependents, affected);
    foreach (var k in order) EvaluateKey(k, options, cycle);
    foreach (var k in cycle)
      if (cells.TryGetValue(k, out var cell)) cell.Computed = FormulaEngine.MakeError("#CIRC!");
  }

  private void EvaluateKey(string key, EvaluateOptions? options, HashSet<string> cycleSet)
  {
    if (!cells.TryGetValue(key, out var cell)) return;
    if (cycleSet.Contains(key))
    {
      cell.Computed = FormulaEngine.MakeError("#CIRC!");
      return;
    }
    if (cell.Ast is null)
    {
      cell.Computed = cell.Value;
      return;
    }
    var value = FormulaEngine.Evaluate(cell.Ast, coord =>
    {
      var k = FormulaEngine.CoordKey(coord);
      if (cycleSet.Contains(k)) return FormulaEngine.MakeError("#CIRC!");
      return cells.TryGetValue(k, out var target) ? target.Computed : null;
    }, options);
    cell.Computed = value;
    if (value is FormulaError) cell.Value = value;
  }
}
