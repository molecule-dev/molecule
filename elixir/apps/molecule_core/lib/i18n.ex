defmodule Molecule.I18n do
  @moduledoc "Locale registry, provider dispatch and interpolation shared by API resources."
  alias Molecule.{Bond, I18n}
  alias Molecule.I18n.{Simple, ICU}
  @callback get_locale(term()) :: String.t()
  @callback set_locale(term(), String.t()) :: :ok
  @callback get_locales(term()) :: list()
  @callback get_direction(term()) :: String.t()
  @callback add_locale(term(), map()) :: :ok
  @callback add_translations(term(), String.t(), map(), String.t() | nil) :: :ok
  @callback t(term(), String.t(), map() | nil, map()) :: String.t()
  @callback exists(term(), String.t()) :: boolean()
  @callback format_date(term(), term(), map()) :: String.t()
  @callback format_relative_time(term(), term(), map()) :: String.t()
  @callback format_number(term(), term(), map()) :: String.t()
  @callback format_list(term(), list(), map()) :: String.t()
  def has_provider?, do: Bond.bonded?("i18n")
  def set_provider(provider), do: Bond.bond("i18n", provider)

  def provider! do
    Bond.get("i18n") ||
      (
        set_provider({Simple, I18n.Default})
        Bond.fetch!("i18n")
      )
  end

  defp invoke(method, args) do
    {module, ref} = provider!()
    apply(module, method, [ref | args])
  end

  def get_locale, do: invoke(:get_locale, [])
  def get_locales, do: invoke(:get_locales, [])
  def get_direction, do: invoke(:get_direction, [])
  def set_locale(locale), do: invoke(:set_locale, [locale])
  def add_locale(config), do: invoke(:add_locale, [config])

  def add_translations(locale, data, namespace \\ nil),
    do: invoke(:add_translations, [locale, data, namespace])

  def exists(key), do: invoke(:exists, [key])

  def t(key, values \\ nil, options \\ %{}) do
    opts = options(options)

    case Bond.get("i18n") do
      nil -> interpolate(opts["defaultValue"] || key, values)
      {module, ref} -> module.t(ref, key, values, opts)
    end
  end

  for op <- [:format_date, :format_relative_time, :format_number, :format_list] do
    def unquote(op)(value, opts \\ %{}), do: invoke(unquote(op), [value, options(opts)])
  end

  def register_locale_module(exports) do
    for {k, v} <- exports, is_map(v), map_size(v) > 0, is_binary(hd(Map.values(v))) do
      add_translations(if(k == "zhTW", do: "zh-TW", else: k), v)
    end

    :ok
  end

  def options(opts), do: Map.new(opts || %{}, fn {k, v} -> {to_string(k), v} end)
  def plural_form(n, locale), do: ICU.run(locale, "plural", [to_string(n)])

  def nested(map, key) do
    case map[key] do
      text when is_binary(text) ->
        text

      _ ->
        Enum.reduce_while(String.split(key, "."), map, fn part, m ->
          if is_map(m), do: {:cont, m[part]}, else: {:halt, nil}
        end)
        |> then(fn v -> if is_binary(v), do: v end)
    end
  end

  def interpolate(text, values) when values in [nil, false], do: text

  def interpolate(text, values) do
    map = options(values)

    Regex.replace(~r/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/, text, fn _, key ->
      case Map.fetch(map, key) do
        :error ->
          "{{" <> key <> "}}"

        {:ok, nil} ->
          "null"

        {:ok, %DateTime{} = dt} ->
          ICU.run("en", "date", [to_string(DateTime.to_unix(dt, :millisecond)), "-1", "-1"])

        {:ok, v} when is_float(v) and trunc(v) == v ->
          to_string(trunc(v))

        {:ok, v} ->
          to_string(v)
      end
    end)
  end
end

defmodule Molecule.I18n.Simple do
  @moduledoc "OTP locale dictionaries with distinct core and simple-bond fallback semantics."
  use Agent
  @behaviour Molecule.I18n
  alias Molecule.I18n
  alias Molecule.I18n.ICU
  @units ~w(year quarter month week day hour minute second)
  @times [
    31_536_000_000,
    7_776_000_000,
    2_592_000_000,
    604_800_000,
    86_400_000,
    3_600_000,
    60000,
    1000
  ]
  @durations Map.new(Enum.zip(@units, @times))
  @styles %{"full" => 0, "long" => 1, "medium" => 2, "short" => 3, nil => -1}
  def start_link(opts) do
    Agent.start_link(
      fn ->
        locale = opts[:locale] || "en"

        state = %{
          locale: locale,
          order: [],
          locales: %{},
          data: %{},
          core: opts[:core] || false,
          clock: opts[:clock] || fn -> System.system_time(:millisecond) end
        }

        if state.core do
          add(state, %{"code" => locale, "name" => locale})
        else
          initial =
            Enum.reduce(opts[:locales] || [], state, fn config, s ->
              add(s, Map.put_new(config, "translations", %{}))
            end)

          if initial.locales["en"],
            do: initial,
            else:
              add(initial, %{
                "code" => "en",
                "name" => "English",
                "direction" => "ltr",
                "translations" => %{}
              })
        end
      end,
      Keyword.take(opts, [:name])
    )
  end

  defp add(s, config) do
    code = config["code"]
    order = if code in s.order, do: s.order, else: s.order ++ [code]
    translations = if s.core, do: s.data[code] || %{}, else: config["translations"] || %{}

    %{
      s
      | order: order,
        locales: Map.put(s.locales, code, config),
        data: Map.put(s.data, code, translations)
    }
  end

  @impl true
  def get_locale(pid), do: Agent.get(pid, & &1.locale)
  @impl true
  def get_locales(pid), do: Agent.get(pid, fn s -> Enum.map(s.order, &s.locales[&1]) end)
  @impl true
  def set_locale(pid, locale) do
    case Agent.get_and_update(pid, fn s ->
           if s.locales[locale], do: {:ok, %{s | locale: locale}}, else: {:error, s}
         end) do
      :ok -> :ok
      :error -> raise ArgumentError, "Locale \"#{locale}\" not found"
    end
  end

  @impl true
  def get_direction(pid),
    do:
      Agent.get(pid, fn s ->
        if s.core do
          if hd(String.split(s.locale, "-")) in ~w(ar he fa ur ps sd yi), do: "rtl", else: "ltr"
        else
          get_in(s.locales, [s.locale, "direction"]) || "ltr"
        end
      end)

  @impl true
  def add_locale(pid, config), do: Agent.update(pid, &add(&1, config))

  defp merge(old, new) do
    Enum.reduce(new, old, fn {k, v}, acc ->
      cond do
        k in ~w(__proto__ constructor prototype) -> acc
        is_map(v) -> Map.put(acc, k, merge(if(is_map(acc[k]), do: acc[k], else: %{}), v))
        true -> Map.put(acc, k, v)
      end
    end)
  end

  @impl true
  def add_translations(pid, locale, translations, namespace \\ nil) do
    Agent.update(pid, fn s ->
      s = if s.locales[locale], do: s, else: add(s, %{"code" => locale, "name" => locale})
      map = if namespace in [nil, ""], do: translations, else: %{namespace => translations}
      data = merge(s.data[locale], map)
      s = put_in(s, [:data, locale], data)
      if s.core, do: s, else: put_in(s, [:locales, locale, "translations"], data)
    end)
  end

  @impl true
  def exists(pid, key),
    do:
      Agent.get(pid, fn s ->
        I18n.nested(s.data[s.locale] || %{}, key) != nil or
          (not s.core and I18n.nested(s.data["en"] || %{}, key) != nil)
      end)

  @impl true
  def t(pid, key, values \\ nil, options \\ %{}) do
    opts = I18n.options(options)
    {core, locale} = Agent.get(pid, &{&1.core, opts["locale"] || &1.locale})
    count = if not core, do: opts["count"]
    form = if is_number(count), do: I18n.plural_form(count, locale)

    text =
      Agent.get(pid, fn s ->
        Enum.find_value([locale, "en"], fn code ->
          m = s.data[code] || %{}

          plural =
            if form, do: I18n.nested(m, key <> "_" <> form) || I18n.nested(m, key <> "_other")

          plural || I18n.nested(m, key)
        end)
      end)

    values = if form, do: Map.merge(%{"count" => count}, I18n.options(values)), else: values
    I18n.interpolate(text || opts["defaultValue"] || key, values)
  end

  @impl true
  def format_list(pid, items, opts \\ %{}) do
    ICU.run(get_locale(pid), "list", [opts["type"] || "conjunction" | items])
  end

  @impl true
  def format_number(pid, value, opts \\ %{})
  def format_number(_, v, _) when not is_number(v), do: ""

  def format_number(pid, v, opts) do
    {style, min_digits, max_digits} =
      case opts["style"] do
        "currency" ->
          code = String.upcase(Map.fetch!(opts, "currency"))

          unless Regex.match?(~r/\A[A-Z]{3}\z/, code),
            do: raise(ArgumentError, "Invalid currency")

          digits =
            cond do
              code in ~w(BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX VND VUV XAF XOF XPF) -> 0
              code in ~w(BHD IQD JOD KWD LYD OMR TND) -> 3
              code in ~w(CLF UYW) -> 4
              true -> 2
            end

          {"currency/" <> code, digits, digits}

        "percent" ->
          {"percent scale/100", 0, 0}

        _ ->
          {"", 0, 3}
      end

    min = opts["minimumFractionDigits"] || min(min_digits, opts["maximumFractionDigits"] || 100)
    max = opts["maximumFractionDigits"] || max(max_digits, min)

    unless is_integer(min) and is_integer(max) and min >= 0 and min <= max and max <= 100,
      do: raise(ArgumentError, "Invalid fraction digits")

    precision =
      if max == 0,
        do: "precision-integer",
        else: "." <> String.duplicate("0", min) <> String.duplicate("#", max - min)

    group = if opts["useGrouping"] == false, do: "group-off", else: "group-auto"
    skeleton = String.trim("#{style} #{precision} #{group} rounding-mode-half-up")
    ICU.run(get_locale(pid), "number", [to_string(v), skeleton])
  end

  defp ms(%DateTime{} = dt), do: DateTime.to_unix(dt, :millisecond)
  defp ms(%Date{} = d), do: ms(DateTime.new!(d, ~T[00:00:00]))
  defp ms(n) when is_number(n) and abs(n) <= 8_640_000_000_000_000, do: trunc(n)

  defp ms(s) when is_binary(s) do
    case DateTime.from_iso8601(s) do
      {:ok, dt, _} ->
        ms(dt)

      _ ->
        case Date.from_iso8601(s) do
          {:ok, d} -> ms(d)
          _ -> nil
        end
    end
  end

  defp ms(_), do: nil
  @impl true
  def format_date(pid, value, opts \\ %{}) do
    case ms(value) do
      nil ->
        "Invalid Date"

      n ->
        if opts["relative"],
          do: format_relative_time(pid, n),
          else:
            ICU.run(get_locale(pid), "date", [
              to_string(n),
              to_string(Map.fetch!(@styles, opts["dateStyle"])),
              to_string(Map.fetch!(@styles, opts["timeStyle"]))
            ])
            |> String.replace("\u202f", " ")
    end
  end

  @impl true
  def format_relative_time(pid, value, opts \\ %{}) do
    if n = ms(value) do
      clock = Agent.get(pid, & &1.clock)
      diff = n - clock.()

      {unit, amount} =
        if opts["unit"] do
          unit = String.trim_trailing(opts["unit"], "s")
          {unit, floor(diff / Map.fetch!(@durations, unit) + 0.5)}
        else
          diff = if Agent.get(pid, & &1.core), do: floor(diff / 1000 + 0.5) * 1000, else: diff

          unit =
            Enum.find(~w(year month day hour minute), "second", fn key ->
              abs(diff) >= @durations[key]
            end)

          {unit, floor(diff / @durations[unit] + 0.5)}
        end

      ICU.run(get_locale(pid), "relative", [
        to_string(amount),
        to_string(Enum.find_index(@units, &(&1 == unit)))
      ])
    else
      "Invalid Date"
    end
  end
end
