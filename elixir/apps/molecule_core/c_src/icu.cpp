// ICU owns the locale data. The BEAM owns provider state, option validation
// and time calculations. No VM pointers are retained between calls.
#include <erl_nif.h>
#include <unicode/datefmt.h>
#include <unicode/dtptngen.h>
#include <unicode/listformatter.h>
#include <unicode/numberformatter.h>
#include <unicode/plurrule.h>
#include <unicode/reldatefmt.h>
#include <unicode/smpdtfmt.h>
#include <unicode/timezone.h>

#include <cstring>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

using namespace icu;
using std::string;

static string text(ErlNifEnv *env, ERL_NIF_TERM term) {
  ErlNifBinary b;
  if (!enif_inspect_binary(env, term, &b) || b.size > INT32_MAX)
    throw std::invalid_argument("expected UTF-8");
  return string(reinterpret_cast<const char *>(b.data), b.size);
}

static UnicodeString format(const string &op, const Locale &locale,
                            const std::vector<string> &args,
                            UErrorCode &status) {
  UnicodeString out;
  if (op == "plural") {
    std::unique_ptr<PluralRules> rules(PluralRules::forLocale(locale, status));
    if (rules && U_SUCCESS(status))
      return rules->select(std::stod(args.at(0)));
  } else if (op == "relative") {
    RelativeDateTimeFormatter fmt(locale, status);
    int unit = std::stoi(args.at(1));
    if (unit < 0 || unit > UDAT_REL_UNIT_SECOND)
      throw std::invalid_argument("unit");
    if (U_SUCCESS(status))
      fmt.format(std::stod(args.at(0)),
                 static_cast<URelativeDateTimeUnit>(unit), out, status);
  } else if (op == "list") {
    const auto &kind = args.at(0);
    auto type = kind == "unit"          ? ULISTFMT_TYPE_UNITS
                : kind == "disjunction" ? ULISTFMT_TYPE_OR
                                        : ULISTFMT_TYPE_AND;
    std::unique_ptr<ListFormatter> fmt(ListFormatter::createInstance(
        locale, type, ULISTFMT_WIDTH_WIDE, status));
    std::vector<UnicodeString> items;
    for (size_t i = 1; i < args.size(); ++i)
      items.emplace_back(UnicodeString::fromUTF8(args[i]));
    if (fmt && U_SUCCESS(status))
      fmt->format(items.data(), static_cast<int32_t>(items.size()), out,
                  status);
  } else if (op == "date") {
    int date = std::stoi(args.at(1)), time = std::stoi(args.at(2));
    if (date < -1 || date > 3 || time < -1 || time > 3)
      throw std::invalid_argument("style");
    std::unique_ptr<DateFormat> fmt;
    if (date == -1 && time == -1) {
      std::unique_ptr<DateTimePatternGenerator> gen(
          DateTimePatternGenerator::createInstance(locale, status));
      if (gen && U_SUCCESS(status)) {
        auto pattern =
            gen->getBestPattern(UNICODE_STRING_SIMPLE("yMd"), status);
        fmt.reset(new SimpleDateFormat(pattern, locale, status));
      }
    } else {
      fmt.reset(DateFormat::createDateTimeInstance(
          static_cast<DateFormat::EStyle>(date),
          static_cast<DateFormat::EStyle>(time), locale));
    }
    if (!fmt || U_FAILURE(status))
      throw std::invalid_argument("date");
    fmt->setTimeZone(*TimeZone::getGMT());
    fmt->format(std::stod(args.at(0)), out);
  } else if (op == "number") {
    auto fmt = number::NumberFormatter::forSkeleton(
                   UnicodeString::fromUTF8(args.at(1)), status)
                   .locale(locale);
    auto result = fmt.formatDecimal(args.at(0), status);
    return result.toString(status);
  } else {
    throw std::invalid_argument("operation");
  }
  return out;
}

static ERL_NIF_TERM run(ErlNifEnv *env, int, const ERL_NIF_TERM argv[]) {
  try {
    UErrorCode status = U_ZERO_ERROR;
    auto locale = Locale::forLanguageTag(text(env, argv[0]), status);
    if (U_FAILURE(status))
      return enif_make_badarg(env);
    std::vector<string> args;
    ERL_NIF_TERM head, tail = argv[2];
    while (enif_get_list_cell(env, tail, &head, &tail))
      args.emplace_back(text(env, head));
    if (!enif_is_empty_list(env, tail))
      return enif_make_badarg(env);
    auto value = format(text(env, argv[1]), locale, args, status);
    if (U_FAILURE(status) || value.isBogus())
      return enif_make_badarg(env);
    string bytes;
    value.toUTF8String(bytes);
    ERL_NIF_TERM result;
    auto dest = enif_make_new_binary(env, bytes.size(), &result);
    if (!bytes.empty()) {
      if (!dest)
        return enif_make_badarg(env);
      std::memcpy(dest, bytes.data(), bytes.size());
    }
    return result;
  } catch (...) {
    return enif_make_badarg(env);
  }
}

static ErlNifFunc functions[] = {{"run", 3, run, ERL_NIF_DIRTY_JOB_CPU_BOUND}};
ERL_NIF_INIT(Elixir.Molecule.I18n.ICU, functions, nullptr, nullptr, nullptr,
             nullptr)
