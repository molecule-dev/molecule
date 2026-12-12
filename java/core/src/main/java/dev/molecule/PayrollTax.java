package dev.molecule;

import com.fasterxml.jackson.databind.*;
import java.io.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;

public final class PayrollTax {
  private static final ObjectMapper JSON = new ObjectMapper();
  private static final JsonNode TABLES = load();

  private static JsonNode load() {
    try (var stream = PayrollTax.class.getResourceAsStream("payroll-tables.json")) {
      return JSON.readTree(Objects.requireNonNull(stream));
    } catch (IOException e) {
      throw new ExceptionInInitializerError(e);
    }
  }

  public record Deductions(long retirement401k, long healthPremium) {}

  public record Input(
      long grossCents,
      long ytdCents,
      String filingStatus,
      String payPeriod,
      Integer year,
      String state,
      int stateAllowances,
      Deductions preTax) {
    Deductions deductions() {
      return preTax == null ? new Deductions(0, 0) : preTax;
    }
  }

  public record Result(
      long federalCents,
      long ficaCents,
      long medicareCents,
      long additionalMedicareCents,
      long stateCents,
      long preTaxCents,
      long taxCents,
      long netCents) {}

  public record Bracket(long thresholdCents, double rate) {}

  @FunctionalInterface
  public interface StateCalculator {
    double calculate(Input input);
  }

  private final Map<String, StateCalculator> states = new ConcurrentHashMap<>();
  private final Clock clock;

  public PayrollTax() {
    this(Clock.systemDefaultZone());
  }

  public PayrollTax(Clock clock) {
    this.clock = clock;
    registerStateCalculator("CA", input -> progressive("CA", input));
    registerStateCalculator("NY", input -> progressive("NY", input));
    registerStateCalculator("TX", input -> 0);
    registerStateCalculator("FL", input -> 0);
    registerStateCalculator(
        "MA", input -> stateTaxableWageCents(input) * TABLES.required("MA_RATE").doubleValue());
    registerStateCalculator(
        "IL",
        input -> {
          long annual = annualise(stateTaxableWageCents(input), input.payPeriod());
          long exemption =
              Math.max(0, input.stateAllowances())
                  * TABLES.required("IL_PERSONAL_EXEMPTION_CENTS").longValue();
          return Math.max(0, annual - exemption)
              * TABLES.required("IL_RATE").doubleValue()
              / periods(input.payPeriod());
        });
  }

  public static JsonNode tables() {
    return TABLES.deepCopy();
  }

  private static int periods(String period) {
    return TABLES.required("PERIODS_PER_YEAR").required(period).intValue();
  }

  public static long annualise(long wageCents, String period) {
    return Math.multiplyExact(wageCents, periods(period));
  }

  public static boolean isSupportedTaxYear(int year) {
    for (var value : TABLES.required("SUPPORTED_TAX_YEARS"))
      if (value.intValue() == year) return true;
    return false;
  }

  public int resolveTaxYear(Integer year) {
    int y = year == null ? Year.now(clock).getValue() : year;
    if (!isSupportedTaxYear(y)) {
      var years = new StringJoiner(", ");
      TABLES.required("SUPPORTED_TAX_YEARS").forEach(v -> years.add(v.asText()));
      throw new IllegalArgumentException(
          "@molecule/api-payroll-tax-us: no tax tables for " + y + "; supported: " + years);
    }
    return y;
  }

  public static double applyBrackets(long cents, List<Bracket> brackets) {
    if (cents <= 0) return 0;
    double tax = 0;
    for (int i = 0; i < brackets.size(); i++) {
      var cur = brackets.get(i);
      if (cents <= cur.thresholdCents()) break;
      long upper =
          i + 1 < brackets.size() ? Math.min(cents, brackets.get(i + 1).thresholdCents()) : cents;
      long slice = upper - cur.thresholdCents();
      if (slice > 0) tax += slice * cur.rate();
      if (cents <= upper) break;
    }
    return tax;
  }

  private static final Map<JsonNode, List<Bracket>> CACHE = new ConcurrentHashMap<>();

  private static long progressive(long annual, JsonNode rows, String period) {
    var brackets = CACHE.computeIfAbsent(rows, n -> List.of(JSON.convertValue(n, Bracket[].class)));
    return Math.max(0, Math.round(applyBrackets(annual, brackets) / periods(period)));
  }

  private static long progressive(String state, Input in) {
    long annual = annualise(stateTaxableWageCents(in), in.payPeriod());
    if (state.equals("CA"))
      annual =
          Math.max(
              0,
              annual
                  - TABLES
                      .required("CA_STANDARD_DEDUCTION")
                      .required(in.filingStatus())
                      .longValue());
    var rows =
        TABLES.required(
            state
                + "_BRACKETS_"
                + (in.filingStatus().equals("married-jointly") ? "MFJ" : "SINGLE"));
    return progressive(annual, rows, in.payPeriod());
  }

  public long calculateFederal(long cents, String status, String period, Integer year) {
    int y = resolveTaxYear(year);
    if (cents <= 0) return 0;
    return progressive(
        annualise(cents, period),
        TABLES.required("FEDERAL_BRACKETS").required(String.valueOf(y)).required(status),
        period);
  }

  public long calculateSocialSecurity(long wages, long ytd, Integer year) {
    long cap =
        TABLES
            .required("SS_WAGE_BASE_CENTS")
            .required(String.valueOf(resolveTaxYear(year)))
            .longValue();
    return Math.round(
        Math.max(0, Math.min(wages, cap - ytd)) * TABLES.required("SS_RATE").doubleValue());
  }

  public static long calculateMedicare(long wages) {
    return Math.round(Math.max(0, wages) * TABLES.required("MEDICARE_RATE").doubleValue());
  }

  public static long calculateAdditionalMedicare(long wages, long ytd) {
    long excess =
        ytd + wages - TABLES.required("ADDITIONAL_MEDICARE_EMPLOYER_THRESHOLD_CENTS").longValue();
    return Math.round(
        Math.max(0, Math.min(wages, excess))
            * TABLES.required("ADDITIONAL_MEDICARE_RATE").doubleValue());
  }

  public static long stateTaxableWageCents(Input in) {
    var d = in.deductions();
    return Math.max(0, in.grossCents() - d.retirement401k() - d.healthPremium());
  }

  public Optional<StateCalculator> getStateCalculator(String state) {
    return Optional.ofNullable(states.get(state.toUpperCase(Locale.ROOT)));
  }

  public void registerStateCalculator(String state, StateCalculator fn) {
    states.put(state.toUpperCase(Locale.ROOT), fn);
  }

  public void unregisterStateCalculator(String state) {
    states.remove(state.toUpperCase(Locale.ROOT));
  }

  public long calculateState(Input in) {
    if (in.state() == null || in.state().isEmpty()) return 0;
    return getStateCalculator(in.state())
        .map(fn -> Math.max(0, Math.round(fn.calculate(in))))
        .orElse(0L);
  }

  public Result calculatePayrollTax(Input in) {
    int y = resolveTaxYear(in.year());
    long health = Math.max(0, in.deductions().healthPremium());
    long pre = health + Math.max(0, in.deductions().retirement401k());
    long fica = Math.max(0, in.grossCents() - health);
    long fed =
        calculateFederal(Math.max(0, in.grossCents() - pre), in.filingStatus(), in.payPeriod(), y);
    long social = calculateSocialSecurity(fica, in.ytdCents(), y),
        medicare = calculateMedicare(fica),
        additional = calculateAdditionalMedicare(fica, in.ytdCents()),
        state = calculateState(in);
    long tax = fed + social + medicare + additional + state;
    return new Result(
        fed, social, medicare, additional, state, pre, tax, in.grossCents() - tax - pre);
  }
}
