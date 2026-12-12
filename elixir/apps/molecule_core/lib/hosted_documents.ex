defmodule Molecule.Hosted.Options do
  alias Molecule.Hosted
  def object(o) when is_map(o), do: o
  def object(_), do: Hosted.invalid(~s("options" must be an object.))

  def integer(o, k, min, max) do
    n = o[k]

    if Map.has_key?(o, k) and not (is_number(n) and trunc(n) == n and n >= min and n <= max),
      do: Hosted.invalid(~s("options.#{k}" must be an integer from #{min} to #{max}.))
  end

  def boolean(o, k) do
    if Map.has_key?(o, k) and not is_boolean(o[k]),
      do: Hosted.invalid(~s("options.#{k}" must be a boolean.))
  end
end

defmodule Molecule.DocumentText.Hosted do
  @behaviour Molecule.DocumentText
  alias Molecule.Hosted
  alias Molecule.Hosted.{AI, Options}
  def name, do: "molecule"

  def limits,
    do: %{maxPdfBytes: 8_388_608, maxTextChars: 500_000, maxPages: 500, maxPasswordChars: 256}

  @impl true
  def extract(opts, input, options) do
    unless is_map(input) and is_binary(input["data"]) and input["data"] != "",
      do: Hosted.invalid(~s("data" must be non-empty PDF bytes.))

    size = byte_size(input["data"])

    if size > 8_388_608,
      do:
        AI.fail(
          413,
          "hostedServices.error.inputTooLarge",
          "The document is #{size} bytes; the limit is 8388608."
        )

    if Map.has_key?(input, "password") do
      password = input["password"]

      unless is_binary(password) and password != "",
        do: Hosted.invalid(~s("password" must be non-empty text when given.))

      count = AI.units(password)
      if count > 256, do: Hosted.invalid(~s("password" is #{count} characters; the limit is 256.))
    end

    o = if is_nil(options), do: %{}, else: Options.object(options)
    Options.integer(o, "maxPages", 1, 500)
    Options.boolean(o, "includePages")
    settings = Map.merge(Map.take(input, ["password"]), Map.take(o, ~w(maxPages includePages)))
    body = %{"pdf" => Base.encode64(input["data"])}
    body = if map_size(settings) > 0, do: Map.put(body, "options", settings), else: body

    case AI.post(AI.prepare(opts, "pdf"), "to-text", body, 8_388_608) do
      %{"text" => text, "pageCount" => n} = data
      when is_binary(text) and is_number(n) and n == trunc(n) ->
        data

      _ ->
        Hosted.upstream("The service returned no extracted text.")
    end
  end
end

defmodule Molecule.Ocr.Hosted do
  @behaviour Molecule.Ocr
  alias Molecule.Hosted
  alias Molecule.Hosted.AI
  def name, do: "molecule"
  def limits, do: %{maxImageBytes: 8_388_608}
  @impl true
  def recognize(opts, input, options) do
    size = byte_size(input["data"])

    if size > 8_388_608,
      do:
        AI.fail(
          413,
          "hostedServices.error.inputTooLarge",
          "The image is #{size} bytes. " <> Hosted.hints("ocr")[413]
        )

    body = Map.put(Map.take(input, ["mimeType"]), "image", Base.encode64(input["data"]))

    body =
      if options["language"] in [nil, ""],
        do: body,
        else: Map.put(body, "language", options["language"])

    case AI.post(AI.prepare(opts, "ocr"), "recognize", body, 8_388_608) do
      %{"text" => text, "pages" => pages} = data when is_binary(text) and is_list(pages) ->
        data

      _ ->
        AI.fail(
          502,
          "hostedServices.error.invalidResponse",
          "The service returned an invalid OCR result."
        )
    end
  end
end

defmodule Molecule.Screenshots.Hosted do
  @behaviour Molecule.Screenshots
  alias Molecule.Hosted
  alias Molecule.Hosted.Options
  def name, do: "molecule"

  def limits,
    do: %{
      minViewport: 16,
      maxViewport: 3840,
      maxScale: 3,
      maxQuality: 100,
      maxDelayMs: 5000,
      maxUrlChars: 2048,
      maxHtmlChars: 2_000_000,
      maxFullPageHeight: 20000,
      maxPixels: 25_000_000,
      maxResultBytes: 12_582_912
    }

  @impl true
  def capture(opts, source, options),
    do: Base.decode64!(capture_with_meta(opts, source, options)["data"])

  def capture_with_meta(opts, source, options) do
    Molecule.WebContent.Hosted.validate_source(source)
    body = Map.take(source, ~w(url html))
    body = if is_nil(options), do: body, else: Map.put(body, "options", validate(options))

    Hosted.post(
      Keyword.put_new(opts, :timeout_ms, 60000),
      "screenshots/capture",
      body,
      Hosted.hints("screenshots")
    )
  end

  defp validate(o) do
    Options.object(o)
    for key <- ~w(width height), do: Options.integer(o, key, 16, 3840)
    scale = Map.get(o, "scale", 1)

    unless is_number(scale) and scale >= 1 and scale <= 3,
      do: Hosted.invalid(~s("options.scale" must be a number from 1 to 3.))

    Options.integer(o, "quality", 1, 100)
    Options.integer(o, "delayMs", 0, 5000)
    Options.boolean(o, "fullPage")

    if Map.has_key?(o, "format") and o["format"] not in ~w(png jpeg),
      do: Hosted.invalid(~s("options.format" must be "png" or "jpeg".))

    width = o["width"] || 1280
    height = if o["fullPage"], do: 20000, else: o["height"] || 800

    if width * height * scale * scale > 25_000_000,
      do:
        Hosted.invalid(
          "The capture is #{width}×#{height} at scale #{scale} — over the 25000000-pixel budget. Reduce the viewport or the scale."
        )

    o
  end
end
