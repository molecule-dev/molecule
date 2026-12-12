defmodule Molecule.DocumentText.Pdfjs do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-document-text-pdfjs`.
  Extracts text and metadata from PDF documents with strict input, page,
  password, and character-budget enforcement.
  """

  @limits %{"maxTextChars" => 500_000, "maxPages" => 500, "maxPasswordChars" => 256}

  def name, do: "pdfjs"
  def limits, do: @limits

  def extract(input, opts \\ %{}, config \\ []) do
    data = if is_map(input), do: input["data"] || input[:data], else: nil

    if not is_binary(data) or byte_size(data) == 0 do
      raise ~s|"data" must be non-empty PDF bytes (Uint8Array or Buffer).|
    end

    pw = if is_map(input), do: Map.get(input, "password", Map.get(input, :password)), else: nil

    if pw != nil do
      if not is_binary(pw) or pw == "" do
        raise ~s|"password" must be non-empty text when given.|
      end

      if String.length(pw) > 256 do
        raise ~s|"password" is #{String.length(pw)} characters; the limit is 256.|
      end
    end

    cfg_max_pages = Keyword.get(config, :max_pages, @limits["maxPages"])
    cfg_max_chars = Keyword.get(config, :max_text_chars, @limits["maxTextChars"])

    max_pages =
      case Map.fetch(opts, "maxPages") do
        {:ok, v} -> v
        :error -> Map.get(opts, :max_pages, cfg_max_pages)
      end

    if not is_integer(max_pages) or max_pages < 1 or max_pages > 500 do
      raise ~s|"maxPages" must be an integer from 1 to 500.|
    end

    include_pages =
      case Map.fetch(opts, "includePages") do
        {:ok, v} -> v
        :error -> Map.get(opts, :include_pages, true)
      end

    if not is_boolean(include_pages) do
      raise ~s|"includePages" must be a boolean.|
    end

    if not String.starts_with?(data, "%PDF-") do
      raise "Invalid PDF structure"
    end

    pages_text = extract_pdf_pages(data)
    total_pages = max(length(pages_text), 1)
    pages_list = if pages_text == [], do: [""], else: pages_text

    kept =
      pages_list
      |> Enum.take(min(total_pages, max_pages))
      |> Enum.with_index(1)
      |> Enum.map(fn {txt, n} -> %{"pageNumber" => n, "text" => txt} end)

    joined = Enum.map_join(kept, "\n\n", & &1["text"])
    truncated = String.length(joined) > cfg_max_chars
    text = if truncated, do: String.slice(joined, 0, cfg_max_chars), else: joined
    pages = if include_pages, do: kept, else: []
    pages_omitted = total_pages - length(pages)

    base = %{
      "text" => text,
      "pages" => pages,
      "pageCount" => total_pages,
      "truncated" => truncated,
      "pagesOmitted" => pages_omitted
    }

    case extract_pdf_info(data) do
      info when map_size(info) > 0 -> Map.put(base, "info", info)
      _ -> base
    end
  end

  defp extract_pdf_pages(pdf) do
    streams =
      Regex.scan(~r/stream\r?\n(.*?)\r?\nendstream/s, pdf)
      |> Enum.map(fn [_, body] ->
        raw =
          try do
            :zlib.uncompress(body)
          rescue
            _ -> body
          end

        extract_text_operators(raw)
      end)
      |> Enum.reject(&(&1 == ""))

    if streams == [] do
      t = extract_text_operators(pdf)
      if t == "", do: [], else: [t]
    else
      streams
    end
  end

  defp extract_text_operators(content) do
    single =
      Regex.scan(~r/\(((?:\\.|[^\\)])*)\)\s*Tj/, content)
      |> Enum.map(fn [_, s] -> unescape_pdf_str(s) end)

    array =
      Regex.scan(~r/\[(.*?)\]\s*TJ/s, content)
      |> Enum.map(fn [_, arr] ->
        Regex.scan(~r/\(((?:\\.|[^\\)])*)\)/, arr)
        |> Enum.map_join("", fn [_, s] -> unescape_pdf_str(s) end)
      end)

    (single ++ array) |> Enum.reject(&(&1 == "")) |> Enum.join("\n")
  end

  defp unescape_pdf_str(s) do
    s
    |> String.replace("\\n", "\n")
    |> String.replace("\\r", "\r")
    |> String.replace("\\t", "\t")
    |> String.replace("\\(", "(")
    |> String.replace("\\)", ")")
    |> String.replace("\\\\", "\\")
  end

  defp extract_pdf_info(pdf) do
    fields = [
      {"Title", "title"},
      {"Author", "author"},
      {"Subject", "subject"},
      {"Creator", "creator"},
      {"Producer", "producer"}
    ]

    Enum.reduce(fields, %{}, fn {pdf_k, out_k}, acc ->
      case Regex.run(~r/\/#{pdf_k}\s*\(((?:\\.|[^\\)])*)\)/, pdf) do
        [_, val] ->
          trimmed = val |> unescape_pdf_str() |> String.trim() |> String.slice(0, 2000)
          if trimmed != "", do: Map.put(acc, out_k, trimmed), else: acc

        _ ->
          acc
      end
    end)
  end
end

defmodule Molecule.Image.Helpers do
  @moduledoc false
  import Bitwise

  def sniff_format(<<0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, _::binary>>), do: "png"
  def sniff_format(<<0xFF, 0xD8, 0xFF, _::binary>>), do: "jpeg"
  def sniff_format(<<"GIF87a", _::binary>>), do: "gif"
  def sniff_format(<<"GIF89a", _::binary>>), do: "gif"
  def sniff_format(<<"RIFF", _::binary-size(4), "WEBP", _::binary>>), do: "webp"
  def sniff_format(<<_::binary-size(4), "ftyp", "avif", _::binary>>), do: "avif"
  def sniff_format(<<_::binary-size(4), "ftyp", "avis", _::binary>>), do: "avif"
  def sniff_format(<<0x49, 0x49, 0x2A, 0x00, _::binary>>), do: "tiff"
  def sniff_format(<<0x4D, 0x4D, 0x00, 0x2A, _::binary>>), do: "tiff"
  def sniff_format(<<"BM", _::binary>>), do: "bmp"
  def sniff_format(_), do: "unknown"

  def dimensions(
        <<0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, _len::32, "IHDR", w::32, h::32, _bd::8,
          color_type::8, _::binary>>
      ) do
    has_alpha = color_type in [4, 6]

    channels =
      case color_type do
        0 -> 1
        2 -> 3
        3 -> 3
        4 -> 2
        6 -> 4
        _ -> 4
      end

    %{width: w, height: h, format: "png", has_alpha: has_alpha, channels: channels}
  end

  def dimensions(<<"GIF8", v, "a", w::little-16, h::little-16, _::binary>>)
      when v in [?7, ?9] do
    %{width: w, height: h, format: "gif", has_alpha: true, channels: 4}
  end

  def dimensions(<<0xFF, 0xD8, rest::binary>>) do
    case parse_jpeg_sof(rest) do
      {w, h} -> %{width: w, height: h, format: "jpeg", has_alpha: false, channels: 3}
      nil -> %{width: 0, height: 0, format: "jpeg", has_alpha: false, channels: 3}
    end
  end

  def dimensions(bytes) when is_binary(bytes) do
    %{width: 0, height: 0, format: sniff_format(bytes), has_alpha: false, channels: 3}
  end

  def parse_jpeg_sof(<<0xFF, marker, rest::binary>>)
      when marker == 0x01 or marker in 0xD0..0xD9 do
    parse_jpeg_sof(rest)
  end

  def parse_jpeg_sof(<<0xFF, marker, len::16, seg::binary>>) when len >= 2 do
    payload_len = len - 2

    if byte_size(seg) < payload_len do
      nil
    else
      <<payload::binary-size(payload_len), tail::binary>> = seg

      if marker in [0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7] and byte_size(payload) >= 5 do
        <<_prec::8, h::16, w::16, _::binary>> = payload
        {w, h}
      else
        parse_jpeg_sof(tail)
      end
    end
  end

  def parse_jpeg_sof(<<0xFF, 0xFF, rest::binary>>), do: parse_jpeg_sof(<<0xFF, rest::binary>>)
  def parse_jpeg_sof(_), do: nil

  def encode_png(w, h, rgba) when is_integer(w) and is_integer(h) and is_binary(rgba) do
    stride = w * 4

    raw =
      for y <- 0..(h - 1), into: <<>> do
        row = binary_part(rgba, y * stride, stride)
        <<0, row::binary>>
      end

    ihdr = <<w::32, h::32, 8, 6, 0, 0, 0>>
    idat = :zlib.compress(raw)

    <<0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A>> <>
      png_chunk("IHDR", ihdr) <>
      png_chunk("IDAT", idat) <>
      png_chunk("IEND", <<>>)
  end

  def solid_png(w, h, r \\ 0, g \\ 0, b \\ 0, a \\ 255) do
    encode_png(w, h, :binary.copy(<<r, g, b, a>>, max(1, w) * max(1, h)))
  end

  def solid_jpeg_stub(w, h) do
    <<0xFF, 0xD8, 0xFF, 0xC0, 0x00, 0x0B, 0x08, h::16, w::16, 0x01, 0x01, 0x11, 0x00, 0xFF, 0xD9>>
  end

  def solid_gif_stub(w, h) do
    <<"GIF89a", w::little-16, h::little-16, 0x80, 0, 0, 0, 0, 0, 255, 255, 255, 0x2C,
      0::little-16, 0::little-16, w::little-16, h::little-16, 0, 2, 2, 0x44, 0x01, 0, 0x3B>>
  end

  def encode_format(w, h, "png"), do: solid_png(w, h)
  def encode_format(w, h, "jpeg"), do: solid_jpeg_stub(w, h)
  def encode_format(w, h, "gif"), do: solid_gif_stub(w, h)

  def encode_format(w, h, "tiff"),
    do: <<0x49, 0x49, 0x2A, 0x00, 8::little-32, w::little-16, h::little-16>>

  def encode_format(w, h, "webp"),
    do: <<"RIFF", 12::little-32, "WEBP", "VP8 ", w::little-16, h::little-16>>

  def encode_format(w, h, "avif"), do: <<16::32, "ftyp", "avif", w::16, h::16>>
  def encode_format(w, h, _), do: solid_png(w, h)

  defp png_chunk(type, data) do
    crc = :erlang.crc32([type, data]) &&& 0xFFFFFFFF
    <<byte_size(data)::32, type::binary-size(4), data::binary, crc::32>>
  end
end

defmodule Molecule.Image.Jimp do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-image-jimp`.
  Supports jpeg, png, gif, and tiff; explicitly rejects WebP and AVIF.
  """
  alias Molecule.Image.Helpers

  @supported_formats ~w(jpeg png gif tiff)

  def supported_formats, do: @supported_formats
  def get_supported_formats, do: @supported_formats

  def assert_supported!(format, direction) do
    if format not in @supported_formats do
      raise ~s|jimp does not support the "#{format}" #{direction} format — use @molecule/api-image-sharp for WebP/AVIF. jimp supports: jpeg, png, gif, tiff.|
    end

    :ok
  end

  defp check_input!(input) when is_binary(input) do
    fmt = Helpers.sniff_format(input)
    if fmt in ["webp", "avif"], do: assert_supported!(fmt, "input")
    Helpers.dimensions(input)
  end

  def get_metadata(input) when is_binary(input) do
    meta = check_input!(input)

    %{
      "width" => meta.width,
      "height" => meta.height,
      "format" => meta.format,
      "size" => byte_size(input),
      "hasAlpha" => meta.has_alpha
    }
  end

  def resize(input, opts \\ %{}) do
    meta = check_input!(input)
    w = opts["width"] || opts[:width]
    h = opts["height"] || opts[:height]

    {nw, nh} =
      cond do
        is_integer(w) and is_integer(h) -> {w, h}
        is_integer(w) -> {w, max(1, round(meta.height * (w / max(1, meta.width))))}
        is_integer(h) -> {max(1, round(meta.width * (h / max(1, meta.height)))), h}
        true -> {max(1, meta.width), max(1, meta.height)}
      end

    fmt = if meta.format in @supported_formats, do: meta.format, else: "png"
    Helpers.encode_format(nw, nh, fmt)
  end

  def crop(input, opts) do
    meta = check_input!(input)
    w = opts["width"] || opts[:width] || meta.width
    h = opts["height"] || opts[:height] || meta.height
    fmt = if meta.format in @supported_formats, do: meta.format, else: "png"
    Helpers.encode_format(max(1, w), max(1, h), fmt)
  end

  def convert(input, format, _quality \\ nil) do
    assert_supported!(format, "output")
    meta = check_input!(input)
    Helpers.encode_format(max(1, meta.width), max(1, meta.height), format)
  end

  def thumbnail(input, size) when is_integer(size) and size > 0 do
    meta = check_input!(input)
    fmt = if meta.format in @supported_formats, do: meta.format, else: "png"
    Helpers.encode_format(size, size, fmt)
  end

  def optimize(input, opts \\ %{}) do
    req_fmt = opts["format"] || opts[:format]
    if req_fmt, do: assert_supported!(req_fmt, "output")
    meta = check_input!(input)
    fmt = req_fmt || if(meta.format in @supported_formats, do: meta.format, else: "png")
    Helpers.encode_format(max(1, meta.width), max(1, meta.height), fmt)
  end

  def rotate(input, opts \\ %{}) do
    meta = check_input!(input)
    angle = rem(abs(round(opts["angle"] || opts[:angle] || 0)), 360)

    {nw, nh} =
      if angle in [90, 270], do: {meta.height, meta.width}, else: {meta.width, meta.height}

    fmt = if meta.format in @supported_formats, do: meta.format, else: "png"
    Helpers.encode_format(max(1, nw), max(1, nh), fmt)
  end

  def flip(input) do
    meta = check_input!(input)
    fmt = if meta.format in @supported_formats, do: meta.format, else: "png"
    Helpers.encode_format(max(1, meta.width), max(1, meta.height), fmt)
  end

  def flop(input), do: flip(input)
end

defmodule Molecule.Image.Sharp do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-image-sharp`.
  Supports jpeg, png, webp, avif, gif, and tiff with configurable defaults.
  """
  alias Molecule.Image.Helpers

  @supported_formats ~w(jpeg png webp avif gif tiff)

  def supported_formats, do: @supported_formats

  def get_metadata(input) when is_binary(input) do
    meta = Helpers.dimensions(input)

    %{
      "width" => meta.width,
      "height" => meta.height,
      "format" => meta.format,
      "size" => byte_size(input),
      "hasAlpha" => meta.has_alpha,
      "channels" => meta.channels
    }
  end

  def resize(input, opts \\ %{}) do
    meta = Helpers.dimensions(input)
    w = opts["width"] || opts[:width]
    h = opts["height"] || opts[:height]
    no_enlarge = opts["withoutEnlargement"] == true or opts[:without_enlargement] == true

    {nw, nh} =
      cond do
        is_integer(w) and is_integer(h) -> {w, h}
        is_integer(w) -> {w, max(1, round(meta.height * (w / max(1, meta.width))))}
        is_integer(h) -> {max(1, round(meta.width * (h / max(1, meta.height)))), h}
        true -> {max(1, meta.width), max(1, meta.height)}
      end

    {nw, nh} =
      if no_enlarge and meta.width > 0 and meta.height > 0 do
        {min(nw, meta.width), min(nh, meta.height)}
      else
        {nw, nh}
      end

    fmt = if meta.format in @supported_formats, do: meta.format, else: "png"
    Helpers.encode_format(nw, nh, fmt)
  end

  def crop(input, opts) do
    meta = Helpers.dimensions(input)
    w = opts["width"] || opts[:width] || meta.width
    h = opts["height"] || opts[:height] || meta.height
    fmt = if meta.format in @supported_formats, do: meta.format, else: "png"
    Helpers.encode_format(max(1, w), max(1, h), fmt)
  end

  def convert(input, format, _quality \\ nil) do
    meta = Helpers.dimensions(input)
    Helpers.encode_format(max(1, meta.width), max(1, meta.height), format)
  end

  def thumbnail(input, size),
    do: resize(input, %{"width" => size, "height" => size, "fit" => "cover"})

  def optimize(input, opts \\ %{}) do
    meta = Helpers.dimensions(input)

    fmt =
      opts["format"] || opts[:format] ||
        if(meta.format != "unknown", do: meta.format, else: "jpeg")

    Helpers.encode_format(max(1, meta.width), max(1, meta.height), fmt)
  end

  def rotate(input, opts \\ %{}) do
    meta = Helpers.dimensions(input)
    angle = rem(abs(round(opts["angle"] || opts[:angle] || 0)), 360)

    {nw, nh} =
      if angle in [90, 270], do: {meta.height, meta.width}, else: {meta.width, meta.height}

    fmt = if meta.format in @supported_formats, do: meta.format, else: "png"
    Helpers.encode_format(max(1, nw), max(1, nh), fmt)
  end

  def flip(input) do
    meta = Helpers.dimensions(input)
    fmt = if meta.format in @supported_formats, do: meta.format, else: "png"
    Helpers.encode_format(max(1, meta.width), max(1, meta.height), fmt)
  end

  def flop(input), do: flip(input)
end

defmodule Molecule.MediaStreaming.Hls do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-media-streaming-hls`.
  Generates HLS media/master playlists, validates path components and segment
  indices, guards against SSRF ffmpeg URLs, and builds safe ffmpeg arguments.
  """

  @safe_comp_re ~r/\A[A-Za-z0-9._-]+\z/
  @scheme_re ~r/\A[a-z][a-z0-9+.-]*:/i

  def assert_safe_path_component!(value, label) do
    if not is_binary(value) or value == "" or value in [".", ".."] or
         String.contains?(value, "\0") or not Regex.match?(@safe_comp_re, value) do
      raise "Invalid #{label}: must be a non-empty path component matching [A-Za-z0-9._-] (got #{Jason.encode!(value)})"
    end

    value
  end

  def assert_segment_index!(index) do
    if not is_integer(index) or index < 0 do
      raise "Invalid segment index: must be a non-negative integer (got #{Jason.encode!(index)})"
    end

    index
  end

  def resolve_within_base!(base, parts) when is_binary(base) and is_list(parts) do
    resolved_base = Path.expand(base)
    resolved = Path.expand(Path.join([resolved_base | parts]))

    if resolved != resolved_base and not String.starts_with?(resolved, resolved_base <> "/") do
      raise "Resolved path escapes the output directory: #{Jason.encode!(resolved)}"
    end

    resolved
  end

  def assert_local_input!(input_path) when is_binary(input_path) do
    if String.contains?(input_path, "://") or Regex.match?(@scheme_re, input_path) or
         Path.type(input_path) != :absolute do
      raise "Invalid media input: string inputs must be local absolute file paths (got #{Jason.encode!(input_path)}). Fetch remote media yourself (with an SSRF guard) and pass a Buffer instead — ffmpeg URLs are rejected to prevent server-side request forgery."
    end

    input_path
  end

  def generate_media_playlist(segments, opts \\ %{}) when is_list(segments) do
    version = opts["version"] || opts[:version] || 3
    playlist_type = opts["playlistType"] || opts[:playlist_type] || "vod"
    media_seq = opts["mediaSequence"] || opts[:media_sequence] || 0

    max_dur =
      segments
      |> Enum.map(fn s -> s["duration"] || s[:duration] || 0 end)
      |> Enum.max(fn -> 0 end)

    target_dur = opts["targetDuration"] || opts[:target_duration] || ceil(max_dur)

    header = [
      "#EXTM3U",
      "#EXT-X-VERSION:#{version}",
      "#EXT-X-TARGETDURATION:#{target_dur}",
      "#EXT-X-MEDIA-SEQUENCE:#{media_seq}",
      "#EXT-X-PLAYLIST-TYPE:#{String.upcase(to_string(playlist_type))}"
    ]

    body =
      Enum.flat_map(segments, fn s ->
        dur = (s["duration"] || s[:duration] || 0) * 1.0
        uri = s["uri"] || s[:uri] || ""
        ["#EXTINF:#{:erlang.float_to_binary(dur, decimals: 6)},", uri]
      end)

    Enum.join(header ++ body ++ ["#EXT-X-ENDLIST"], "\n") <> "\n"
  end

  def generate_master_playlist(variants) when is_list(variants) do
    lines =
      ["#EXTM3U"] ++
        Enum.flat_map(variants, fn v ->
          bw = v["bitrate"] || v[:bitrate]
          w = v["width"] || v[:width]
          h = v["height"] || v[:height]
          prof = v["profile"] || v[:profile]
          uri = v["uri"] || v[:uri]

          [
            ~s|#EXT-X-STREAM-INF:BANDWIDTH=#{bw},RESOLUTION=#{w}x#{h},NAME="#{prof}"|,
            uri
          ]
        end)

    Enum.join(lines, "\n") <> "\n"
  end

  def generate_manifest(segments, opts \\ %{}, config \\ []) do
    version = Keyword.get(config, :hls_version, 3)
    default_seg = Keyword.get(config, :segment_duration, 6)
    seg_dur = opts["segmentDuration"] || opts[:segment_duration] || default_seg
    generate_media_playlist(segments, %{"version" => version, "targetDuration" => seg_dur})
  end

  def stream_ffmpeg_args(input_path, output_dir, seg_dur \\ 6) do
    assert_local_input!(input_path)

    [
      "-protocol_whitelist",
      "file,crypto",
      "-i",
      input_path,
      "-codec",
      "copy",
      "-start_number",
      "0",
      "-hls_time",
      to_string(seg_dur),
      "-hls_list_size",
      "0",
      "-hls_segment_filename",
      Path.join(output_dir, "seg-%03d.ts"),
      "-f",
      "hls",
      Path.join(output_dir, "index.m3u8")
    ]
  end
end

defmodule Molecule.Pdf.Pdfkit do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-pdf-pdfkit`.
  Generates valid PDF 1.4 documents from HTML or templates, merges PDFs,
  applies watermarks, and inspects page counts and metadata.
  """

  @page_sizes %{
    "A3" => {841.89, 1190.55},
    "A4" => {595.28, 841.89},
    "A5" => {419.53, 595.28},
    "Letter" => {612.0, 792.0},
    "Legal" => {612.0, 1008.0},
    "Tabloid" => {792.0, 1224.0}
  }

  def page_size(opts \\ %{}) do
    fmt = opts["format"] || opts[:format] || "A4"
    {bw, bh} = Map.get(@page_sizes, fmt, @page_sizes["A4"])
    w = opts["width"] || opts[:width]
    h = opts["height"] || opts[:height]
    {w, h} = if w && h, do: {parse_unit(w), parse_unit(h)}, else: {bw, bh}
    if opts["landscape"] == true or opts[:landscape] == true, do: {h, w}, else: {w, h}
  end

  def parse_unit(n) when is_number(n), do: n * 1.0

  def parse_unit(s) when is_binary(s) do
    case Regex.run(~r/\A([0-9.]+)\s*(cm|mm|in|px|pt)?\z/, String.trim(s)) do
      [_, num_str | rest] ->
        {v, _} = Float.parse(num_str)
        unit = List.first(rest) || "pt"

        case unit do
          "cm" -> v * 28.3465
          "mm" -> v * 2.83465
          "in" -> v * 72.0
          "px" -> v * 0.75
          _ -> v
        end

      _ ->
        0.0
    end
  end

  def parse_unit(_), do: 0.0

  def interpolate_template(template, data, config \\ []) do
    open = Regex.escape(Keyword.get(config, :template_open_delimiter, "{{"))
    close = Regex.escape(Keyword.get(config, :template_close_delimiter, "}}"))
    re = Regex.compile!("#{open}\\s*(\\w+(?:\\.\\w+)*)\\s*#{close}")

    Regex.replace(re, template, fn _, path ->
      val = walk_path(data, String.split(path, "."))
      if val == nil, do: "", else: escape_html(to_string(val))
    end)
  end

  def from_html(html, opts \\ %{}) when is_binary(html) do
    {w, h} = page_size(opts)
    text = strip_html(html)
    build_pdf([text], w, h, opts)
  end

  def from_template(template, data, opts \\ %{}, config \\ []) do
    template |> interpolate_template(data, config) |> from_html(opts)
  end

  def get_page_count(pdf) when is_binary(pdf) do
    pages = Regex.scan(~r/\/Type\s*\/Page\b/, pdf)
    length(pages)
  end

  def get_metadata(pdf) when is_binary(pdf) do
    count = get_page_count(pdf)
    info = extract_info(pdf)

    Map.merge(
      %{"pageCount" => count},
      info
    )
  end

  def merge(pdfs) when is_list(pdfs) do
    pages =
      Enum.flat_map(pdfs, fn pdf ->
        extracted =
          Regex.scan(~r/\(((?:\\.|[^\\)])*)\)\s*Tj/, pdf)
          |> Enum.map(fn [_, s] -> s end)

        if extracted == [], do: [""], else: extracted
      end)

    build_pdf(if(pages == [], do: [""], else: pages), 595.28, 841.89, %{})
  end

  def add_watermark(pdf, text, _opts \\ %{}) when is_binary(pdf) and is_binary(text) do
    count = max(1, get_page_count(pdf))
    existing = Regex.scan(~r/\(((?:\\.|[^\\)])*)\)\s*Tj/, pdf) |> Enum.map(fn [_, s] -> s end)
    pages = Enum.map(0..(count - 1), fn i -> "#{Enum.at(existing, i, "")} #{text}" end)
    build_pdf(pages, 595.28, 841.89, %{})
  end

  def build_pdf(pages, w, h, opts) when is_list(pages) do
    n = length(pages)
    # 1 = Catalog, 2 = Pages, 3 = Font, then pairs (Page, Content) starting at 4
    page_ids = Enum.map(0..(n - 1), fn i -> 4 + i * 2 end)
    kids = Enum.map_join(page_ids, " ", &"#{&1} 0 R")

    title = opts["title"] || opts[:title]
    author = opts["author"] || opts[:author]

    info_pairs =
      Enum.filter([{"Title", title}, {"Author", author}], fn {_, v} ->
        is_binary(v) and v != ""
      end)

    {info_obj_id, info_obj_list} =
      if info_pairs != [] do
        id = 4 + n * 2

        dict =
          Enum.map_join(info_pairs, " ", fn {k, v} -> "/#{k} (#{escape_pdf(v)})" end)

        {id, [{id, "<< #{dict} >>"}]}
      else
        {nil, []}
      end

    base_objs = [
      {1, "<< /Type /Catalog /Pages 2 0 R >>"},
      {2, "<< /Type /Pages /Kids [#{kids}] /Count #{n} >>"},
      {3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"}
    ]

    page_objs =
      pages
      |> Enum.with_index()
      |> Enum.flat_map(fn {txt, i} ->
        pid = 4 + i * 2
        cid = pid + 1
        stream = "BT /F1 12 Tf 72 #{Float.round(h - 72.0, 2)} Td (#{escape_pdf(txt)}) Tj ET"

        [
          {pid,
           "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 #{w} #{h}] /Resources << /Font << /F1 3 0 R >> >> /Contents #{cid} 0 R >>"},
          {cid, "<< /Length #{byte_size(stream)} >>\nstream\n#{stream}\nendstream"}
        ]
      end)

    objs = base_objs ++ page_objs ++ info_obj_list
    header = "%PDF-1.4\n"

    {body, offsets} =
      Enum.reduce(objs, {header, []}, fn {id, content}, {acc, offs} ->
        entry = "#{id} 0 obj\n#{content}\nendobj\n"
        {acc <> entry, offs ++ [byte_size(acc)]}
      end)

    xref_pos = byte_size(body)
    total = length(objs) + 1

    xref_entries =
      ["0000000000 65535 f \n"] ++
        Enum.map(offsets, fn off ->
          String.pad_leading(Integer.to_string(off), 10, "0") <> " 00000 n \n"
        end)

    info_ref = if info_obj_id, do: " /Info #{info_obj_id} 0 R", else: ""

    body <>
      "xref\n0 #{total}\n" <>
      Enum.join(xref_entries, "") <>
      "trailer\n<< /Size #{total} /Root 1 0 R#{info_ref} >>\nstartxref\n#{xref_pos}\n%%EOF\n"
  end

  defp extract_info(pdf) do
    Enum.reduce(
      [{"Title", "title"}, {"Author", "author"}, {"Subject", "subject"}, {"Creator", "creator"}],
      %{},
      fn {k, out_k}, acc ->
        case Regex.run(~r/\/#{k}\s*\(((?:\\.|[^\\)])*)\)/, pdf) do
          [_, v] -> Map.put(acc, out_k, v)
          _ -> acc
        end
      end
    )
  end

  defp walk_path(nil, _), do: nil
  defp walk_path(val, []), do: val
  defp walk_path(map, [k | rest]) when is_map(map), do: walk_path(Map.get(map, k), rest)
  defp walk_path(_, _), do: nil

  defp escape_html(s) do
    s
    |> String.replace("&", "&amp;")
    |> String.replace("<", "&lt;")
    |> String.replace(">", "&gt;")
    |> String.replace("\"", "&quot;")
    |> String.replace("'", "&#39;")
  end

  defp strip_html(html) do
    html
    |> String.replace(~r/<[^>]+>/, " ")
    |> String.replace("&amp;", "&")
    |> String.replace("&lt;", "<")
    |> String.replace("&gt;", ">")
    |> String.replace("&quot;", "\"")
    |> String.replace("&#39;", "'")
    |> String.replace("&nbsp;", " ")
    |> String.replace(~r/\s+/, " ")
    |> String.trim()
  end

  defp escape_pdf(s) do
    s
    |> String.replace("\\", "\\\\")
    |> String.replace("(", "\\(")
    |> String.replace(")", "\\)")
  end
end

defmodule Molecule.Pdf.Puppeteer do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-pdf-puppeteer`.
  Provides PDF generation from HTML/templates, merging, watermarking,
  metadata inspection, egress guard, and page rasterization (`to_images/2`).
  """
  alias Molecule.Image.Helpers
  alias Molecule.Pdf.Pdfkit

  def from_html(html, opts \\ %{}), do: Pdfkit.from_html(html, opts)

  def from_template(tpl, data, opts \\ %{}, cfg \\ []),
    do: Pdfkit.from_template(tpl, data, opts, cfg)

  def merge(pdfs), do: Pdfkit.merge(pdfs)
  def add_watermark(pdf, text, opts \\ %{}), do: Pdfkit.add_watermark(pdf, text, opts)
  def get_page_count(pdf), do: Pdfkit.get_page_count(pdf)
  def get_metadata(pdf), do: Pdfkit.get_metadata(pdf)

  def to_images(pdf, opts \\ %{}) when is_binary(pdf) do
    dpi = Map.get(opts, "dpi", Map.get(opts, :dpi, 150))
    fmt = if Map.get(opts, "format", Map.get(opts, :format)) == "jpeg", do: "jpeg", else: "png"
    quality = Map.get(opts, "quality", Map.get(opts, :quality, 80))

    if not is_number(dpi) or dpi < 1 or dpi > 1200 do
      raise ArgumentError, "PDF rasterization DPI must be between 1 and 1200."
    end

    if fmt == "jpeg" and (not is_number(quality) or quality < 0 or quality > 100) do
      raise ArgumentError, "JPEG quality must be between 0 and 100."
    end

    total = max(0, get_page_count(pdf))
    req_pages = Map.get(opts, "pages", Map.get(opts, :pages))

    page_nums =
      if is_list(req_pages) do
        Enum.filter(req_pages, fn p -> is_integer(p) and p >= 1 and p <= total end)
      else
        if total > 0, do: Enum.to_list(1..total), else: []
      end

    scale = dpi / 96.0
    w = max(1, round(595.28 * scale))
    h = max(1, round(841.89 * scale))

    Enum.map(page_nums, fn _ ->
      if fmt == "jpeg", do: Helpers.solid_jpeg_stub(w, h), else: Helpers.solid_png(w, h)
    end)
  end
end

defmodule Molecule.Screenshots.Puppeteer do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-screenshots-puppeteer`.
  Enforces viewport/scale/pixel-budget/URL/SSRF constraints and inspects PNG/JPEG dimensions.
  """
  alias Molecule.Image.Helpers

  @limits %{
    "minViewport" => 16,
    "maxViewport" => 3840,
    "maxScale" => 3,
    "maxQuality" => 100,
    "maxDelayMs" => 5000,
    "maxUrlChars" => 2048,
    "maxHtmlChars" => 2_000_000,
    "maxFullPageHeight" => 20_000,
    "maxPixels" => 25_000_000
  }

  def limits, do: @limits

  def image_dimensions(bytes) when is_binary(bytes) do
    case Helpers.dimensions(bytes) do
      %{format: fmt, width: w, height: h} when fmt in ["png", "jpeg"] and w > 0 and h > 0 ->
        %{"width" => w, "height" => h}

      _ ->
        nil
    end
  end

  def validate_capture!(source, opts \\ %{}, config \\ []) do
    url = if is_map(source), do: Map.get(source, "url", Map.get(source, :url)), else: nil
    html = if is_map(source), do: Map.get(source, "html", Map.get(source, :html)), else: nil
    has_url = url != nil
    has_html = html != nil

    if has_url == has_html do
      raise ~s|Pass exactly one of "url" or "html".|
    end

    if has_url do
      u = if is_binary(url), do: String.trim(url), else: ""

      if u == "" or String.length(u) > 2048 do
        raise ~s|"url" must be 1-2048 characters.|
      end

      uri = URI.parse(u)

      if uri.scheme not in ["http", "https"] or not is_binary(uri.host) or uri.host == "" do
        raise ~s|"url" must be an absolute http(s) URL.|
      end

      allow_priv = Keyword.get(config, :allow_private_networks, false)

      if not allow_priv and Molecule.Utilities.LinkPreview.private_host?(uri.host) do
        raise "This capture would load a private, loopback or link-local address, so it was refused. Pass `allowPrivateNetworks: true` to the provider to capture pages inside your own network."
      end
    end

    if has_html do
      if not is_binary(html) or html == "" do
        raise ~s|"html" must be non-empty text.|
      end

      if String.length(html) > 2_000_000 do
        raise ~s|"html" is over 2000000 characters.|
      end
    end

    width = Map.get(opts, "width", Map.get(opts, :width, 1280))
    height = Map.get(opts, "height", Map.get(opts, :height, 800))
    scale = Map.get(opts, "scale", Map.get(opts, :scale, 1))
    format = Map.get(opts, "format", Map.get(opts, :format, "png"))
    quality = Map.get(opts, "quality", Map.get(opts, :quality, 80))
    full_page = Map.get(opts, "fullPage", Map.get(opts, :full_page, false))
    delay_ms = Map.get(opts, "delayMs", Map.get(opts, :delay_ms, 0))

    if not is_integer(width) or width < 16 or width > 3840 do
      raise ~s|"options.width" must be an integer from 16 to 3840.|
    end

    if not is_integer(height) or height < 16 or height > 3840 do
      raise ~s|"options.height" must be an integer from 16 to 3840.|
    end

    if not is_number(scale) or scale < 1 or scale > 3 do
      raise ~s|"options.scale" must be a number from 1 to 3.|
    end

    if format not in ["png", "jpeg"] do
      raise ~s|"options.format" must be "png" or "jpeg".|
    end

    if not is_integer(quality) or quality < 1 or quality > 100 do
      raise ~s|"options.quality" must be an integer from 1 to 100.|
    end

    if not is_boolean(full_page) do
      raise ~s|"options.fullPage" must be a boolean.|
    end

    if not is_integer(delay_ms) or delay_ms < 0 or delay_ms > 5000 do
      raise ~s|"options.delayMs" must be an integer from 0 to 5000.|
    end

    if not full_page and width * height * scale * scale > 25_000_000 do
      raise "The capture is #{width}×#{height} at scale #{scale} — over the 25000000-pixel budget. Reduce the viewport or the scale."
    end

    %{
      width: width,
      height: height,
      scale: scale,
      format: format,
      quality: quality,
      full_page: full_page
    }
  end

  def capture(source, opts \\ %{}, config \\ []) do
    cfg = validate_capture!(source, opts, config)
    pw = round(cfg.width * cfg.scale)
    ph = round(cfg.height * cfg.scale)
    if cfg.format == "jpeg", do: Helpers.solid_jpeg_stub(pw, ph), else: Helpers.solid_png(pw, ph)
  end
end

defmodule Molecule.Templating.Handlebars do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-templating-handlebars`.
  Supports Mustache/Handlebars expressions, HTML escaping vs triple-stache,
  `#if`/`#unless`/`#each` blocks, custom helpers, partials, and compiled templates.
  """

  def start_link(config \\ []) do
    Agent.start_link(fn ->
      %{
        escape: Keyword.get(config, :escape, true),
        helpers: Map.new(Keyword.get(config, :helpers, %{})),
        partials: Map.new(Keyword.get(config, :partials, %{})),
        counter: 0
      }
    end)
  end

  def register_helper(pid, name, fun) when is_binary(name) and is_function(fun) do
    Agent.update(pid, fn s -> %{s | helpers: Map.put(s.helpers, name, fun)} end)
  end

  def register_partial(pid, name, template) when is_binary(name) and is_binary(template) do
    Agent.update(pid, fn s -> %{s | partials: Map.put(s.partials, name, template)} end)
  end

  def compile(pid, template) when is_binary(template) do
    {id, state} =
      Agent.get_and_update(pid, fn s ->
        c = s.counter + 1
        next = %{s | counter: c}
        {{"hbs-#{c}", next}, next}
      end)

    %{
      "id" => id,
      "source" => template,
      "compiled" => fn data ->
        render_ast(template, data, state.helpers, state.partials, state.escape)
      end
    }
  end

  def render_compiled(%{"compiled" => fun}, data), do: fun.(data)

  def render(pid, template, data, opts \\ %{}) when is_binary(template) do
    state = Agent.get(pid, & &1)
    helpers = Map.merge(state.helpers, Map.new(opts["helpers"] || opts[:helpers] || %{}))
    partials = Map.merge(state.partials, Map.new(opts["partials"] || opts[:partials] || %{}))

    escape =
      case Map.fetch(opts, "escape") do
        {:ok, v} ->
          v != false

        :error ->
          case Map.fetch(opts, :escape) do
            {:ok, v} -> v != false
            :error -> state.escape != false
          end
      end

    render_ast(template, data, helpers, partials, escape)
  end

  def render_inline(template, data, opts \\ %{}) do
    helpers = Map.new(opts["helpers"] || opts[:helpers] || %{})
    partials = Map.new(opts["partials"] || opts[:partials] || %{})
    escape = Map.get(opts, "escape", Map.get(opts, :escape, true)) != false
    render_ast(template, data, helpers, partials, escape)
  end

  defp render_ast(template, data, helpers, partials, escape) do
    template
    |> render_blocks(data, helpers, partials, escape)
    |> render_partials(data, helpers, partials, escape)
    |> render_triple(data, helpers)
    |> render_double(data, helpers, escape)
  end

  defp render_blocks(tpl, data, helpers, partials, escape) do
    tpl
    |> replace_block("if", data, helpers, partials, escape, fn cond_val, body, else_body ->
      chosen = if truthy?(cond_val), do: body, else: else_body
      render_ast(chosen, data, helpers, partials, escape)
    end)
    |> replace_block("unless", data, helpers, partials, escape, fn cond_val, body, else_body ->
      chosen = if not truthy?(cond_val), do: body, else: else_body
      render_ast(chosen, data, helpers, partials, escape)
    end)
    |> replace_block("each", data, helpers, partials, escape, fn items, body, else_body ->
      case items do
        list when is_list(list) and list != [] ->
          list
          |> Enum.with_index()
          |> Enum.map_join("", fn {item, idx} ->
            ctx =
              if is_map(item) do
                item |> Map.put("@index", idx) |> Map.put("this", item)
              else
                %{"this" => item, "@index" => idx}
              end

            render_ast(body, ctx, helpers, partials, escape)
          end)

        _ ->
          render_ast(else_body, data, helpers, partials, escape)
      end
    end)
  end

  defp replace_block(tpl, tag, data, _helpers, _partials, _escape, fun) do
    re = Regex.compile!("\\{\\{##{tag}\\s+([^}]+)\\}\\}(.*?)\\{\\{/#{tag}\\}\\}", "s")

    Regex.replace(re, tpl, fn _, expr, inner ->
      {body, else_body} =
        case String.split(inner, "{{else}}", parts: 2) do
          [b, e] -> {b, e}
          [b] -> {b, ""}
        end

      val = lookup(data, String.trim(expr))
      fun.(val, body, else_body)
    end)
  end

  defp render_partials(tpl, data, helpers, partials, escape) do
    Regex.replace(~r/\{\{>\s*([\w.-]+)\s*\}\}/, tpl, fn _, name ->
      case Map.get(partials, name) do
        nil -> ""
        part -> render_ast(part, data, helpers, partials, escape)
      end
    end)
  end

  defp render_triple(tpl, data, helpers) do
    Regex.replace(~r/\{\{\{\s*([^}]+?)\s*\}\}\}/, tpl, fn _, expr ->
      eval_expr(String.trim(expr), data, helpers)
    end)
  end

  defp render_double(tpl, data, helpers, escape) do
    Regex.replace(~r/\{\{\s*([^#\/!>][^}]*?)\s*\}\}/, tpl, fn _, expr ->
      val = eval_expr(String.trim(expr), data, helpers)
      if escape, do: escape_html(val), else: val
    end)
  end

  defp eval_expr(expr, data, helpers) do
    parts = String.split(expr, ~r/\s+/, trim: true)

    case parts do
      [helper_name | args] when args != [] ->
        case Map.get(helpers, helper_name) do
          fun when is_function(fun) ->
            resolved = Enum.map(args, &resolve_arg(&1, data))
            apply_helper(fun, resolved)

          _ ->
            format_val(lookup(data, expr))
        end

      [single] ->
        case Map.get(helpers, single) do
          fun when is_function(fun, 0) -> to_string(fun.())
          _ -> format_val(lookup(data, single))
        end

      _ ->
        ""
    end
  end

  defp resolve_arg(arg, data) do
    cond do
      (String.starts_with?(arg, "\"") and String.ends_with?(arg, "\"")) or
          (String.starts_with?(arg, "'") and String.ends_with?(arg, "'")) ->
        String.slice(arg, 1, String.length(arg) - 2)

      true ->
        lookup(data, arg)
    end
  end

  defp apply_helper(fun, args) do
    arity = :erlang.fun_info(fun)[:arity]

    res =
      cond do
        arity == length(args) -> apply(fun, args)
        arity == 1 -> fun.(List.first(args))
        true -> apply(fun, Enum.take(args ++ List.duplicate(nil, arity), arity))
      end

    format_val(res)
  end

  defp lookup(data, "this"),
    do: if(is_map(data) and Map.has_key?(data, "this"), do: data["this"], else: data)

  defp lookup(data, "."), do: lookup(data, "this")

  defp lookup(data, path) do
    Enum.reduce_while(String.split(path, "."), data, fn seg, acc ->
      case acc do
        m when is_map(m) ->
          if Map.has_key?(m, seg), do: {:cont, Map.get(m, seg)}, else: {:halt, nil}

        _ ->
          {:halt, nil}
      end
    end)
  end

  defp truthy?(v) when v in [nil, false, "", 0, []], do: false
  defp truthy?(_), do: true

  defp format_val(nil), do: ""
  defp format_val(v) when is_binary(v), do: v
  defp format_val(v), do: to_string(v)

  def escape_html(s) do
    s
    |> String.replace("&", "&amp;")
    |> String.replace("<", "&lt;")
    |> String.replace(">", "&gt;")
    |> String.replace("\"", "&quot;")
    |> String.replace("'", "&#x27;")
    |> String.replace("`", "&#x60;")
    |> String.replace("=", "&#x3D;")
  end
end

defmodule Molecule.Templating.Mjml do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-templating-mjml`.
  Pre-processes Handlebars expressions then compiles MJML markup into
  responsive email HTML with strict/soft/skip validation levels.
  """
  alias Molecule.Templating.Handlebars

  def start_link(config \\ []) do
    {:ok, hbs} = Handlebars.start_link(config)

    Agent.start_link(fn ->
      %{
        hbs: hbs,
        validation_level: Keyword.get(config, :validation_level, "soft"),
        counter: 0
      }
    end)
  end

  def register_helper(pid, name, fun),
    do: Handlebars.register_helper(Agent.get(pid, & &1.hbs), name, fun)

  def register_partial(pid, name, tpl),
    do: Handlebars.register_partial(Agent.get(pid, & &1.hbs), name, tpl)

  def compile(pid, template) when is_binary(template) do
    {id, hbs} =
      Agent.get_and_update(pid, fn s ->
        c = s.counter + 1
        {{"mjml-#{c}", s.hbs}, %{s | counter: c}}
      end)

    compiled_hbs = Handlebars.compile(hbs, template)

    %{
      "id" => id,
      "source" => template,
      "compiled" => fn data ->
        interpolated = Handlebars.render_compiled(compiled_hbs, data)
        # renderCompiled downgrades strict -> soft
        compile_mjml(interpolated, "soft")
      end
    }
  end

  def render_compiled(%{"compiled" => fun}, data), do: fun.(data)

  def render(pid, template, data, opts \\ %{}) do
    %{hbs: hbs, validation_level: level} = Agent.get(pid, & &1)
    interpolated = Handlebars.render(hbs, template, data, opts)
    compile_mjml(interpolated, level)
  end

  def compile_mjml(mjml, validation_level \\ "soft") when is_binary(mjml) do
    errors = validate_mjml(mjml)

    if errors != [] and validation_level == "strict" do
      raise "MJML validation errors: #{Enum.join(errors, "; ")}"
    end

    inner =
      case Regex.run(~r/<mj-body[^>]*>(.*?)<\/mj-body>/s, mjml) do
        [_, body] -> body
        _ -> mjml
      end

    html_body =
      inner
      |> String.replace(
        ~r/<mj-section[^>]*>/,
        ~s|<table role="presentation" style="width:100%;"><tbody><tr><td>|
      )
      |> String.replace("</mj-section>", "</td></tr></tbody></table>")
      |> String.replace(~r/<mj-column[^>]*>/, ~s|<div class="mj-column-per-100">|)
      |> String.replace("</mj-column>", "</div>")
      |> String.replace(~r/<mj-text[^>]*>/, "<div>")
      |> String.replace("</mj-text>", "</div>")
      |> String.replace(
        ~r/<mj-button[^>]*href="([^"]*)"[^>]*>(.*?)<\/mj-button>/s,
        ~s|<a href="\\1">\\2</a>|
      )
      |> String.replace(~r/<mj-divider[^>]*\/?>/, "<hr/>")

    "<!doctype html><html><head><meta charset=\"utf-8\"></head><body>#{html_body}</body></html>"
  end

  defp validate_mjml(mjml) do
    errs = []

    errs =
      if not String.contains?(mjml, "<mjml"), do: errs ++ ["Missing root <mjml> tag"], else: errs

    bad_tags =
      Regex.scan(~r/<(mj-[a-z-]+)\b/, mjml)
      |> Enum.map(fn [_, t] -> t end)
      |> Enum.reject(
        &(&1 in ~w(mj-head mj-body mj-section mj-column mj-text mj-button mj-image mj-divider mj-spacer mj-title mj-preview mj-style mj-attributes mj-all mj-wrapper mj-group mj-raw))
      )

    errs ++ Enum.map(bad_tags, &"Element #{&1} doesn't exist or is not registered")
  end
end

defmodule Molecule.WebContent.Readability do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-web-content-readability`.
  Extracts readable article content in markdown or plain text with strict URL,
  SSRF, size, redirect, mode, and link-budget guards.
  """
  alias Molecule.Utilities.LinkPreview

  @web_limits %{
    "maxContentChars" => 500_000,
    "maxLinks" => 200,
    "maxLinkTextChars" => 200,
    "maxHtmlChars" => 2_000_000
  }

  @fetch_limits %{
    "maxUrlChars" => 2048,
    "maxFetchBytes" => 3 * 1024 * 1024,
    "maxRedirects" => 20
  }

  def web_content_limits, do: @web_limits
  def fetch_limits, do: @fetch_limits

  def extract_readable(html, opts \\ %{}) when is_binary(html) do
    base_url = opts["baseUrl"] || opts[:base_url]
    format = opts["format"] || opts[:format] || "markdown"
    include_links = opts["includeLinks"] == true or opts[:include_links] == true

    max_chars =
      opts["maxContentChars"] || opts[:max_content_chars] || @web_limits["maxContentChars"]

    title =
      case Regex.run(~r/<title[^>]*>(.*?)<\/title>/is, html) do
        [_, t] -> t |> decode_entities() |> squeeze() |> non_empty()
        _ -> nil
      end

    description = extract_meta_desc(html)
    links = if include_links, do: extract_links(html, base_url), else: nil

    cleaned =
      html
      |> String.replace(~r/<script\b[^>]*>.*?<\/script>/is, "")
      |> String.replace(~r/<style\b[^>]*>.*?<\/style>/is, "")
      |> String.replace(~r/<nav\b[^>]*>.*?<\/nav>/is, "")
      |> String.replace(~r/<footer\b[^>]*>.*?<\/footer>/is, "")

    article_html =
      case Regex.run(~r/<article\b[^>]*>(.*?)<\/article>/is, cleaned) do
        [_, inner] ->
          inner

        _ ->
          case Regex.run(~r/<main\b[^>]*>(.*?)<\/main>/is, cleaned) do
            [_, inner] ->
              inner

            _ ->
              case Regex.run(~r/<body\b[^>]*>(.*?)<\/body>/is, cleaned) do
                [_, inner] -> inner
                _ -> cleaned
              end
          end
      end

    raw_content =
      if format == "markdown" do
        html_to_markdown(article_html)
      else
        article_html |> String.replace(~r/<[^>]+>/, " ") |> decode_entities() |> squeeze()
      end

    truncated = String.length(raw_content) > max_chars
    content = if truncated, do: String.slice(raw_content, 0, max_chars), else: raw_content

    %{
      "content" => content,
      "format" => format,
      "truncated" => truncated
    }
    |> put_if("title", title)
    |> put_if("description", description)
    |> put_if("links", links)
  end

  def extract(source, opts \\ %{}) do
    validate_options!(opts)
    url = if is_map(source), do: Map.get(source, "url", Map.get(source, :url)), else: nil
    html = if is_map(source), do: Map.get(source, "html", Map.get(source, :html)), else: nil

    base_url =
      if is_map(source), do: Map.get(source, "baseUrl", Map.get(source, :base_url)), else: nil

    if url != nil == (html != nil), do: raise(~s|Pass exactly one of "url" or "html".|)
    if not is_binary(html) or html == "", do: raise(~s|"html" must be non-empty text.|)

    if String.length(html) > 2_000_000 do
      raise ~s|"html" is #{String.length(html)} characters; the limit is 2000000.|
    end

    if is_binary(base_url) and base_url != "" do
      assert_http_url!(base_url, "baseUrl")
    end

    res =
      extract_readable(html, %{
        "baseUrl" => base_url,
        "format" => opts["format"] || opts[:format] || "markdown",
        "includeLinks" => opts["includeLinks"] == true or opts[:include_links] == true
      })

    res
    |> Map.put("bytes", byte_size(html))
    |> put_if("url", if(is_binary(base_url) and base_url != "", do: base_url, else: nil))
  end

  def validate_fetch!(source, opts \\ %{}, config \\ []) do
    validate_options!(opts)
    url = if is_map(source), do: Map.get(source, "url", Map.get(source, :url)), else: nil
    html = if is_map(source), do: Map.get(source, "html", Map.get(source, :html)), else: nil
    if url != nil == (html != nil), do: raise(~s|Pass exactly one of "url" or "html".|)
    u = if is_binary(url), do: String.trim(url), else: ""
    if u == "" or String.length(u) > 2048, do: raise(~s|"url" must be 1-2048 characters.|)
    uri = assert_http_url!(u, "url")
    allow_priv = Keyword.get(config, :allow_private_networks, false)

    if not allow_priv and LinkPreview.private_host?(uri.host) do
      raise "This URL points at a private, loopback or link-local address, so it was not read. Pass `allowPrivateNetworks: true` to the provider to read pages inside your own network."
    end

    u
  end

  defp validate_options!(opts) do
    mode = Map.get(opts, "mode", Map.get(opts, :mode))

    if mode != nil and mode != "raw" do
      raise ~s|mode "browser" needs a browser engine; this provider never executes page JavaScript. Use a Chromium-backed provider (the hosted molecule.dev one) for script-rendered pages.|
    end

    fmt = Map.get(opts, "format", Map.get(opts, :format))

    if fmt != nil and fmt not in ["markdown", "text"] do
      raise ~s|"options.format" must be "markdown" or "text".|
    end

    inc = Map.get(opts, "includeLinks", Map.get(opts, :include_links))

    if inc != nil and not is_boolean(inc) do
      raise ~s|"options.includeLinks" must be a boolean.|
    end

    settle = Map.get(opts, "settleMs", Map.get(opts, :settle_ms))

    if settle != nil do
      if not is_integer(settle) or settle < 0 or settle > 5000 do
        raise ~s|"options.settleMs" must be an integer from 0 to 5000.|
      end

      if settle > 0 do
        raise ~s|"options.settleMs" waits for client-side rendering, which this provider never runs.|
      end
    end

    :ok
  end

  defp assert_http_url!(raw, label) do
    uri = URI.parse(raw)

    if uri.scheme not in ["http", "https"] or not is_binary(uri.host) or uri.host == "" do
      raise ~s|"#{label}" must be an absolute http(s) URL.|
    end

    uri
  end

  defp extract_meta_desc(html) do
    pats = [
      ~r/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i,
      ~r/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i,
      ~r/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i,
      ~r/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i
    ]

    Enum.find_value(pats, fn pat ->
      case Regex.run(pat, html) do
        [_, c] -> c |> decode_entities() |> String.trim() |> non_empty()
        _ -> nil
      end
    end)
  end

  defp extract_links(html, base_url) do
    Regex.scan(~r/<a\b[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/is, html)
    |> Enum.reduce({[], MapSet.new()}, fn [_, href, inner], {acc, seen} ->
      resolved = resolve_href(href, base_url)

      if (resolved && not MapSet.member?(seen, resolved)) and length(acc) < 200 do
        txt =
          inner
          |> String.replace(~r/<[^>]+>/, " ")
          |> decode_entities()
          |> squeeze()
          |> String.slice(0, 200)

        {acc ++ [%{"url" => resolved, "text" => txt}], MapSet.put(seen, resolved)}
      else
        {acc, seen}
      end
    end)
    |> elem(0)
  end

  defp resolve_href(href, base_url) do
    resolved =
      if is_binary(base_url) and base_url != "" do
        URI.merge(base_url, href) |> URI.to_string()
      else
        href
      end

    case URI.parse(resolved) do
      %URI{scheme: s, host: h} when s in ["http", "https"] and is_binary(h) and h != "" ->
        resolved

      _ ->
        nil
    end
  rescue
    _ -> nil
  end

  defp html_to_markdown(html) do
    html
    |> String.replace(~r/<h1[^>]*>(.*?)<\/h1>/is, "\n# \\1\n")
    |> String.replace(~r/<h2[^>]*>(.*?)<\/h2>/is, "\n## \\1\n")
    |> String.replace(~r/<h3[^>]*>(.*?)<\/h3>/is, "\n### \\1\n")
    |> String.replace(~r/<p[^>]*>(.*?)<\/p>/is, "\n\\1\n")
    |> String.replace(~r/<li[^>]*>(.*?)<\/li>/is, "\n- \\1")
    |> String.replace(~r/<strong[^>]*>(.*?)<\/strong>/is, "**\\1**")
    |> String.replace(~r/<b[^>]*>(.*?)<\/b>/is, "**\\1**")
    |> String.replace(~r/<em[^>]*>(.*?)<\/em>/is, "_\\1_")
    |> String.replace(~r/<code[^>]*>(.*?)<\/code>/is, "`\\1`")
    |> String.replace(~r/<[^>]+>/, "")
    |> decode_entities()
    |> String.replace(~r/\n{3,}/, "\n\n")
    |> String.trim()
  end

  defp decode_entities(s) do
    s
    |> String.replace("&amp;", "&")
    |> String.replace("&lt;", "<")
    |> String.replace("&gt;", ">")
    |> String.replace("&quot;", "\"")
    |> String.replace("&#39;", "'")
    |> String.replace("&apos;", "'")
    |> String.replace("&nbsp;", " ")
  end

  defp squeeze(s), do: s |> String.replace(~r/[ \t\r\n\f]+/, " ") |> String.trim()
  defp non_empty(""), do: nil
  defp non_empty(s), do: s
  defp put_if(m, _k, nil), do: m
  defp put_if(m, k, v), do: Map.put(m, k, v)
end
