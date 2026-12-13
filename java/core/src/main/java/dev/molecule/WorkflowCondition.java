package dev.molecule;

import java.util.*;
import java.util.regex.*;

/** Closed expression grammar over JSON values. No JVM property access or script execution. */
public final class WorkflowCondition {
  private static final Object MISSING = new Object();
  private static final Pattern TOKEN =
      Pattern.compile("[a-zA-Z_]\\w*|[0-9][0-9.]*|===?|!==?|>=|<=|&&|\\|\\||[<>!().\\[\\]$-]");
  private final List<String> tokens = new ArrayList<>();
  private int position, depth;
  private final Map<String, Object> context;

  private WorkflowCondition(String expression, Map<String, Object> context) {
    this.context = context;
    var matcher = TOKEN.matcher(expression);
    for (int i = 0; i < expression.length(); ) {
      char c = expression.charAt(i);
      if (" \n\t\r".indexOf(c) >= 0) {
        i++;
        continue;
      }
      if (c == '\'' || c == '"') {
        var s = new StringBuilder("'");
        i++;
        while (expression.charAt(i) != c) {
          char next = expression.charAt(i++);
          if (next == '\\')
            next =
                switch (expression.charAt(i++)) {
                  case 'n' -> '\n';
                  case 't' -> '\t';
                  case 'r' -> '\r';
                  default -> expression.charAt(i - 1);
                };
          s.append(next);
        }
        tokens.add(s.toString());
        i++;
      } else {
        if (!matcher.region(i, expression.length()).lookingAt())
          throw new IllegalArgumentException();
        tokens.add(matcher.group());
        i = matcher.end();
      }
    }
  }

  public static boolean evaluate(String expression, Map<String, Object> context) {
    try {
      var parser = new WorkflowCondition(expression, context);
      Object result = parser.parse(1);
      return parser.position == parser.tokens.size() && truthy(result);
    } catch (IllegalArgumentException | IndexOutOfBoundsException error) {
      return false;
    }
  }

  private static boolean truthy(Object x) {
    if (x instanceof Number n) return n.doubleValue() != 0 && !Double.isNaN(n.doubleValue());
    return x != null && x != MISSING && !"".equals(x) && !Boolean.FALSE.equals(x);
  }

  static String string(Object x) {
    if (x == MISSING) return "undefined";
    if (x instanceof Map) return "[object Object]";
    if (x instanceof List<?> list)
      return String.join(",", list.stream().map(v -> v == null ? "" : string(v)).toList());
    if (x instanceof Number n && n.doubleValue() == n.longValue())
      return Long.toString(n.longValue());
    return String.valueOf(x);
  }

  private static double number(Object x) {
    if (x instanceof Number n) return n.doubleValue();
    if (x instanceof Boolean b) return b ? 1 : 0;
    if (x == null) return 0;
    String s = string(x).strip();
    if (s.isEmpty()) return 0;
    try {
      return Double.parseDouble(s);
    } catch (NumberFormatException e) {
      return Double.NaN;
    }
  }

  private static boolean equal(Object a, Object b, boolean loose) {
    if (a instanceof Number && b instanceof Number) return number(a) == number(b);
    if (a == b) return true;
    if (a == null || a == MISSING || b == null || b == MISSING)
      return loose && (a == null || a == MISSING) && (b == null || b == MISSING);
    if (a instanceof String && b instanceof String) return a.equals(b);
    boolean left = a instanceof List || a instanceof Map,
        right = b instanceof List || b instanceof Map;
    if (!loose || left && right) return false;
    if (left || right) return equal(left ? string(a) : a, right ? string(b) : b, true);
    return number(a) == number(b);
  }

  static Object member(Object value, String key) {
    if (Set.of("constructor", "prototype", "__proto__").contains(key)) return MISSING;
    if (value instanceof Map<?, ?> m && m.containsKey(key)) return m.get(key);
    if (value instanceof List<?> || value instanceof String) {
      int length = value instanceof List<?> l ? l.size() : ((String) value).length();
      if (key.equals("length")) return length;
      if (key.matches("0|[1-9][0-9]{0,8}")) {
        int index = Integer.parseInt(key);
        if (index < length)
          return value instanceof List<?> l
              ? l.get(index)
              : String.valueOf(((String) value).charAt(index));
      }
    }
    return MISSING;
  }

  static String template(Map<String, Object> context, String path) {
    Object cur = context;
    for (String part : path.split("\\.", -1)) {
      if (cur instanceof String) return "";
      cur = member(cur, part);
    }
    return cur == null || cur == MISSING ? "" : string(cur);
  }

  private String peek() {
    return position < tokens.size() ? tokens.get(position) : "";
  }

  private boolean take(String s) {
    if (!peek().equals(s)) return false;
    position++;
    return true;
  }

  private void expect(String s) {
    if (!take(s)) throw new IllegalArgumentException();
  }

  private Object primary() {
    String t = tokens.get(position++);
    switch (t) {
      case "(":
        {
          Object x = parse(1);
          expect(")");
          return x;
        }
      case "!":
        return !truthy(parse(5));
      case "-":
        return -number(parse(5));
      case "true":
        return true;
      case "false":
        return false;
      case "null":
        return null;
      case "undefined":
        return MISSING;
      case "$":
        {
          Object cur = context;
          while (true) {
            if (take(".")) {
              String key = tokens.get(position++);
              if (!key.matches("[a-zA-Z_]\\w*")) throw new IllegalArgumentException();
              cur = member(cur, key);
            } else if (take("[")) {
              cur = member(cur, string(parse(1)));
              expect("]");
            } else return cur;
          }
        }
      default:
        if (t.startsWith("'")) return t.substring(1);
        if (Character.isDigit(t.charAt(0))) return number(t);
        throw new IllegalArgumentException();
    }
  }

  private Object parse(int min) {
    if (++depth > 128) throw new IllegalArgumentException();
    Object a = primary();
    while (true) {
      String op = peek();
      int precedence =
          switch (op) {
            case "||" -> 1;
            case "&&" -> 2;
            case "==", "!=", "===", "!==" -> 3;
            case ">", ">=", "<", "<=" -> 4;
            default -> 0;
          };
      if (precedence < min) {
        depth--;
        return a;
      }
      position++;
      Object b = parse(precedence + 1);
      if (precedence == 1) a = truthy(a) ? a : b;
      else if (precedence == 2) a = truthy(a) ? b : a;
      else if (precedence == 3) a = equal(a, b, op.length() == 2) ^ op.startsWith("!");
      else {
        boolean strings = a instanceof String && b instanceof String;
        double x = strings ? string(a).compareTo(string(b)) : number(a),
            y = strings ? 0 : number(b);
        a =
            switch (op) {
              case ">" -> x > y;
              case ">=" -> x >= y;
              case "<" -> x < y;
              default -> x <= y;
            };
      }
    }
  }
}
