package dev.molecule;

import java.util.regex.Pattern;

public final class Paracrine {
  private Paracrine() {}

  public static final String PARACRINE_BROADCAST = "*";
  public static final String PARACRINE_BOND_TYPE = "paracrine";
  public static final Pattern PARACRINE_AGENT_ID =
      Pattern.compile("^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$");

  public static boolean isParacrineAgentId(Object value) {
    return value instanceof String text && PARACRINE_AGENT_ID.matcher(text).matches();
  }
}
