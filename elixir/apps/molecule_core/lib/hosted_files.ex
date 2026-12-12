defmodule Molecule.Image.Hosted do
  @behaviour Molecule.Image
  alias Molecule.Hosted
  alias Molecule.Hosted.AI
  def name, do: "molecule"
  def limits, do: %{maxImageBytes: 8_388_608, maxOps: 6}

  def transform(opts, input, ops) do
    size = byte_size(input)
    if size == 0, do: Hosted.invalid("The image is empty.")

    if size > 8_388_608,
      do:
        AI.fail(
          413,
          "hostedServices.error.inputTooLarge",
          "The image is #{size} bytes; the limit is 8388608."
        )

    unless is_list(ops) and ops != [],
      do: Hosted.invalid(~s("ops" must be a non-empty array of pipeline steps.))

    if length(ops) > 6,
      do:
        AI.fail(
          413,
          "hostedServices.error.inputTooLarge",
          "#{length(ops)} ops is over the limit of 6."
        )

    Hosted.post(
      opts,
      "image/transform",
      %{image: Base.encode64(input), ops: ops},
      Hosted.hints("image")
    )
  end

  defp single(opts, input, name, options) do
    result = transform(opts, input, [Map.merge(%{"op" => name}, options || %{})])
    Base.decode64!(result["data"])
  end

  for op <- [:resize, :rotate, :optimize, :crop] do
    @impl true
    def unquote(op)(opts, input, options),
      do: single(opts, input, unquote(Atom.to_string(op)), options)
  end

  @impl true
  def convert(opts, input, format, quality) do
    params =
      if is_nil(quality),
        do: %{"format" => format},
        else: %{"format" => format, "quality" => quality}

    single(opts, input, "convert", params)
  end

  @impl true
  def thumbnail(opts, input, size), do: single(opts, input, "thumbnail", %{"size" => size})
  @impl true
  def flip(opts, input), do: single(opts, input, "flip", %{})
  @impl true
  def flop(opts, input), do: single(opts, input, "flop", %{})
  @impl true
  def get_metadata(_, _),
    do:
      Hosted.invalid(
        "The hosted image service does not serve metadata-only reads — every transform() response carries the final image's width, height, format and bytes."
      )
end

defmodule Molecule.Pdf.Hosted do
  @behaviour Molecule.Pdf
  alias Molecule.Hosted
  alias Molecule.Hosted.AI
  def name, do: "molecule"

  def limits,
    do: %{
      maxHtmlChars: 2_000_000,
      maxDocumentBytes: 8_388_608,
      maxMergeInputs: 20,
      maxMergeTotalBytes: 25_165_824,
      maxWatermarkTextChars: 200
    }

  defp large(message), do: AI.fail(413, "hostedServices.error.inputTooLarge", message)

  defp post(opts, path, data, options) do
    body = if is_nil(options), do: data, else: Map.put(data, "options", options)

    Hosted.post(
      Keyword.put_new(opts, :timeout_ms, 60000),
      "pdf/" <> path,
      body,
      Hosted.hints("pdf")
    )
  end

  def render(opts, html, options) do
    unless is_binary(html) and html != "", do: Hosted.invalid(~s("html" must be non-empty text.))
    size = AI.units(html)
    if size > 2_000_000, do: large("The HTML is #{size} characters; the limit is 2000000.")
    post(opts, "from-html", %{"html" => html}, options)
  end

  @impl true
  def from_html(opts, html, options), do: Base.decode64!(render(opts, html, options)["data"])
  @impl true
  def from_template(_, _, _, _),
    do:
      Hosted.invalid(
        "The hosted PDF service does not serve template interpolation — build the HTML yourself (HTML-escape every interpolated value) and call fromHTML."
      )

  @impl true
  def merge(opts, pdfs) do
    unless is_list(pdfs) and pdfs != [],
      do: Hosted.invalid(~s("pdfs" must be a non-empty array of PDF buffers.))

    if length(pdfs) > 20, do: large("#{length(pdfs)} documents is over the limit of 20.")

    total =
      Enum.reduce(pdfs, 0, fn pdf, n ->
        unless is_binary(pdf) and pdf != "",
          do: Hosted.invalid(~s(Every entry of "pdfs" must be non-empty PDF bytes.))

        if byte_size(pdf) > 8_388_608,
          do: large("A document is #{byte_size(pdf)} bytes; the per-document limit is 8388608.")

        n + byte_size(pdf)
      end)

    if total > 25_165_824, do: large("The merge totals #{total} bytes; the limit is 25165824.")
    result = post(opts, "merge", %{"pdfs" => Enum.map(pdfs, &Base.encode64/1)}, nil)
    Base.decode64!(result["data"])
  end

  @impl true
  def add_watermark(opts, pdf, text, options) do
    unless is_binary(pdf) and pdf != "",
      do: Hosted.invalid(~s("pdf" must be non-empty PDF bytes.))

    if byte_size(pdf) > 8_388_608,
      do: large("The document is #{byte_size(pdf)} bytes; the limit is 8388608.")

    unless is_binary(text) and String.trim(text) != "" and AI.units(text) <= 200,
      do: Hosted.invalid(~s("text" must be 1-200 characters.))

    result = post(opts, "watermark", %{"pdf" => Base.encode64(pdf), "text" => text}, options)
    Base.decode64!(result["data"])
  end

  @impl true
  def get_page_count(opts, pdf), do: get_metadata(opts, pdf)["pageCount"]
  @impl true
  def get_metadata(_, pdf) do
    dir = Path.join(System.tmp_dir!(), "molecule-pdf-" <> Ecto.UUID.generate())
    path = Path.join(dir, "input.pdf")
    File.mkdir!(dir)

    try do
      File.chmod!(dir, 0o700)
      File.write!(path, pdf, [:exclusive])

      case System.cmd("pdfinfo", ["-isodates", "-enc", "UTF-8", path],
             env: [{"TZ", "UTC"}, {"LC_ALL", "C"}]
           ) do
        {text, 0} -> metadata(text)
        _ -> raise ArgumentError, "Cannot read PDF metadata"
      end
    after
      File.rm(path)
      File.rmdir(dir)
    end
  end

  defp metadata(text) do
    fields =
      for line <- String.split(text, "\n"),
          [k, v] <- [String.split(line, ":", parts: 2)],
          into: %{},
          do: {k, String.trim(v)}

    for {key, field} <- [
          {"Title", "title"},
          {"Author", "author"},
          {"Subject", "subject"},
          {"Creator", "creator"},
          {"CreationDate", "creationDate"},
          {"ModDate", "modificationDate"}
        ],
        v = fields[key],
        into: %{"pageCount" => String.to_integer(Map.fetch!(fields, "Pages"))} do
      case {field, DateTime.from_iso8601(v)} do
        {k, {:ok, dt, _}} when k in ["creationDate", "modificationDate"] ->
          {k, Calendar.strftime(dt, "%Y-%m-%dT%H:%M:%S.000Z")}

        _ ->
          {field, v}
      end
    end
  end
end
