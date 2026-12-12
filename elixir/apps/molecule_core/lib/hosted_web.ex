defmodule Molecule.Geolocation.Hosted do
  @behaviour Molecule.Geolocation
  alias Molecule.Hosted
  alias Molecule.Hosted.AI
  def name, do: "molecule"
  def limits, do: %{maxAddressChars: 300, maxLat: 90, maxLng: 180}

  defp post(opts, op, body),
    do:
      Hosted.post(
        Keyword.put_new(opts, :timeout_ms, 15000),
        "geocoding/" <> op,
        body,
        Hosted.hints("geolocation")
      )

  @impl true
  def geocode(opts, address) do
    unless is_binary(address) and String.trim(address) != "",
      do: Hosted.invalid("The address must be non-empty text.")

    size = AI.units(address)

    if size > 300,
      do:
        AI.fail(
          413,
          "hostedServices.error.inputTooLarge",
          "The address is #{size} characters. " <> Hosted.hints("geolocation")[413]
        )

    post(opts, "geocode", %{"address" => address})
  end

  @impl true
  def reverse_geocode(opts, lat, lng) do
    for {k, n, max} <- [{"lat", lat, 90}, {"lng", lng, 180}] do
      unless is_number(n) and abs(n) <= max,
        do: Hosted.invalid(~s("#{k}" must be a number between -#{max} and #{max}.))
    end

    post(opts, "reverse", %{"lat" => lat, "lng" => lng})
  end

  defp rad(v), do: v * :math.pi() / 180
  @impl true
  def distance(_, from, to, unit) do
    y = :math.sin(rad(to["lat"] - from["lat"]) / 2)
    x = :math.sin(rad(to["lng"] - from["lng"]) / 2)
    a = min(1, y * y + :math.cos(rad(from["lat"])) * :math.cos(rad(to["lat"])) * x * x)
    km = 12742 * :math.atan2(:math.sqrt(a), :math.sqrt(1 - a))
    if unit == "mi", do: km * 0.621371, else: km
  end
end

defmodule Molecule.WebSearch.Hosted do
  @behaviour Molecule.WebSearch
  alias Molecule.Hosted
  alias Molecule.Hosted.AI
  def name, do: "molecule"
  def limits, do: %{maxQueryChars: 400, maxCount: 20}
  @impl true
  def search(opts, query, options) do
    size = AI.units(query)
    hints = Hosted.hints("web-search")

    if size > 400,
      do:
        AI.fail(
          413,
          "hostedServices.error.inputTooLarge",
          "The query is #{size} characters. " <> hints[413]
        )

    body = Map.put(Map.take(options || %{}, ["count"]), "query", query)

    body =
      for k <- ~w(country searchLang),
          options[k] not in [nil, "", false],
          into: body,
          do: {k, options[k]}

    Hosted.post(Keyword.put_new(opts, :timeout_ms, 15000), "web-search/search", body, hints)
  end
end

defmodule Molecule.WebContent.Hosted do
  @behaviour Molecule.WebContent
  alias Molecule.Hosted
  alias Molecule.Hosted.AI
  def name, do: "molecule"

  def limits,
    do: %{
      maxUrlChars: 2048,
      maxHtmlChars: 2_000_000,
      maxContentChars: 500_000,
      maxLinks: 200,
      maxSettleMs: 5000
    }

  @impl true
  def fetch(opts, source, options), do: request(opts, source, options, "url", "fetch")
  @impl true
  def extract(opts, source, options), do: request(opts, source, options, "html", "extract")
  defp invalid, do: Hosted.invalid(~s(Pass exactly one of "url" or "html".))

  defp validate_url(key, value) do
    case is_binary(value) && URI.new(String.trim(value)) do
      {:ok, %URI{scheme: s, host: h}} when s in ~w(https http) and is_binary(h) and h != "" -> :ok
      _ -> Hosted.invalid(~s|"#{key}" must be an absolute http(s) URL.|)
    end
  end

  def validate_source(source) do
    unless is_map(source) and is_binary(source["url"]) != is_binary(source["html"]), do: invalid()

    if is_binary(source["url"]) do
      unless AI.units(source["url"]) in 1..2048,
        do: Hosted.invalid(~s("url" must be 1-2048 characters.))

      validate_url("url", source["url"])
    else
      size = AI.units(source["html"])
      if size == 0, do: Hosted.invalid(~s("html" must be non-empty text.))

      if size > 2_000_000,
        do:
          AI.fail(
            413,
            "hostedServices.error.inputTooLarge",
            ~s("html" is #{size} characters; the limit is 2000000.)
          )
    end
  end

  defp request(opts, source, options, key, path) do
    validate_source(source)
    if Map.has_key?(source, "baseUrl"), do: validate_url("baseUrl", source["baseUrl"])

    body =
      if key == "url", do: Map.take(source, ["url"]), else: Map.take(source, ["html", "baseUrl"])

    body = if is_nil(options), do: body, else: Map.put(body, "options", validate(options))
    unless Map.has_key?(body, key), do: invalid()

    case Hosted.post(
           Keyword.put_new(opts, :timeout_ms, 60000),
           "web-content/" <> path,
           body,
           Hosted.hints("web-content")
         ) do
      %{"content" => content} = r when is_binary(content) -> r
      _ -> Hosted.upstream("molecule.dev returned no content.")
    end
  end

  defp validate(o) when is_map(o) do
    if Map.has_key?(o, "mode") and o["mode"] not in ~w(raw browser),
      do: Hosted.invalid(~s("options.mode" must be "raw" or "browser".))

    if Map.has_key?(o, "format") and o["format"] not in ~w(markdown text),
      do: Hosted.invalid(~s("options.format" must be "markdown" or "text".))

    if Map.has_key?(o, "includeLinks") and not is_boolean(o["includeLinks"]),
      do: Hosted.invalid(~s("options.includeLinks" must be a boolean.))

    n = o["settleMs"]

    if Map.has_key?(o, "settleMs") and
         not (is_number(n) and n == trunc(n) and n >= 0 and n <= 5000),
       do: Hosted.invalid(~s("options.settleMs" must be an integer from 0 to 5000.))

    Map.take(o, ~w(mode format includeLinks settleMs))
  end

  defp validate(_), do: Hosted.invalid(~s("options" must be an object.))
end
