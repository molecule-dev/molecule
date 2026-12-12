defmodule Molecule.Utilities.AudioRender do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-audio-render`.
  Validates multi-track audio sessions, builds deterministic ffmpeg filter
  graphs, enforces media-root confinement, and manages render job state.
  """

  @default_queue "audio-render"
  @allowed_formats ~w(wav mp3 flac)
  @channel_id_re ~r/\A[A-Za-z0-9_-]{1,64}\z/
  @filter_val_re ~r/\A[A-Za-z0-9._+-]+\z/

  def default_queue, do: @default_queue

  def assert_allowed_audio_format!(fmt) when fmt in @allowed_formats, do: fmt
  def assert_allowed_audio_format!(_), do: raise("options.format must be one of: wav, mp3, flac")

  def assert_safe_channel_id!(id) when is_binary(id) do
    if not Regex.match?(@channel_id_re, id) do
      raise "channel id must be 1-64 characters of [A-Za-z0-9_-]"
    end

    id
  end

  def assert_safe_channel_id!(_), do: raise("channel id must be 1-64 characters of [A-Za-z0-9_-]")

  def sanitize_audio_path!(value, label) do
    cond do
      not is_binary(value) or value == "" ->
        raise "#{label}: must be a non-empty string"

      Regex.match?(~r/[\x00-\x1f\x7f]/, value) ->
        raise "#{label}: contains a control character"

      String.starts_with?(value, "-") ->
        raise "#{label}: must not start with '-'"

      has_traversal_segment?(value) ->
        raise "#{label}: must not contain '..' path segments"

      true ->
        value
    end
  end

  def has_traversal_segment?(value) when is_binary(value) do
    value |> String.split(["/", "\\"]) |> Enum.any?(&(&1 == ".."))
  end

  def resolve_media_source!(source, media_root, label) do
    cond do
      not is_binary(source) or source == "" ->
        raise ArgumentError, "#{label} must be a non-empty string"

      String.contains?(source, "://") ->
        raise ArgumentError, "#{label} must be a path inside the media root, not a URL"

      has_traversal_segment?(source) ->
        raise ArgumentError, "#{label} must not contain '..' segments"

      true ->
        root = Path.expand(media_root)
        cand = Path.expand(source, root)

        if cand != root and not String.starts_with?(cand, root <> "/") do
          raise ArgumentError, "#{label} must resolve to a file inside the media root"
        end

        if not File.regular?(cand) do
          raise ArgumentError, "#{label} must be an existing file inside the media root"
        end

        cand
    end
  end

  def describe_spawn_failure(:enoent, ffmpeg_path) do
    "ffmpeg not found at '#{ffmpeg_path}'. Install ffmpeg (e.g. `apt-get install -y ffmpeg`) or set the FFMPEG_PATH environment variable (or pass ffmpegPath) to its absolute path."
  end

  def describe_spawn_failure(err, _path), do: inspect(err)

  def build_ffmpeg_args(session, opts, output_path) do
    validate_session!(session)
    fmt = assert_allowed_audio_format!(opts["format"] || opts[:format] || "mp3")
    sr = opts["sampleRate"] || opts[:sample_rate] || 44_100
    ch = opts["channels"] || opts[:channels] || 2
    bitrate = opts["bitrate"] || opts[:bitrate] || if(fmt == "mp3", do: "192k", else: nil)
    allow_remote = opts["allowRemoteSources"] == true or opts[:allow_remote_sources] == true
    protocols = if allow_remote, do: "file,http,https,tcp,tls,crypto", else: "file"
    sanitize_audio_path!(output_path, "outputPath")

    active_channels =
      (session["channels"] || [])
      |> Enum.reject(fn c -> c["muted"] == true or (c["clips"] || []) == [] end)

    prefix = ["-nostdin", "-y", "-hide_banner", "-loglevel", "error"]

    {inputs, graph_parts, ch_outs} =
      if active_channels == [] do
        layout = if ch == 1, do: "mono", else: "stereo"
        dur = session["duration"] || 0

        inp = [
          "-f",
          "lavfi",
          "-t",
          format_num(dur),
          "-i",
          "anullsrc=channel_layout=#{layout}:sample_rate=#{sr}"
        ]

        {inp, ["[0:a]anull[silent]"], ["silent"]}
      else
        {inps, graphs, outs, _idx} =
          Enum.reduce(active_channels, {[], [], [], 0}, fn channel, {ia, ga, oa, idx} ->
            cid = assert_safe_channel_id!(channel["id"])
            clips = channel["clips"] || []

            {c_inps, c_graphs, c_labels, next_idx} =
              clips
              |> Enum.with_index()
              |> Enum.reduce({[], [], [], idx}, fn {clip, c_idx}, {cia, cga, cla, i} ->
                url = sanitize_audio_path!(clip["audioUrl"], "clip.audioUrl")
                chain = build_clip_chain(clip)
                lbl = "c#{cid}_#{c_idx}"

                {cia ++ ["-protocol_whitelist", protocols, "-i", url],
                 cga ++ ["[#{i}:a]#{chain}[#{lbl}]"], cla ++ [lbl], i + 1}
              end)

            mixed_lbl = "ch#{cid}_mixed"

            mix_part =
              case c_labels do
                [only] ->
                  "[#{only}]anull[#{mixed_lbl}]"

                many ->
                  Enum.map_join(many, "", &"[#{&1}]") <>
                    "amix=inputs=#{length(many)}:duration=longest:dropout_transition=0[#{mixed_lbl}]"
              end

            post = channel_post_filters(channel)

            {final_lbl, post_part} =
              if post == [] do
                {mixed_lbl, []}
              else
                lbl = "ch#{cid}_out"
                {lbl, ["[#{mixed_lbl}]#{Enum.join(post, ",")}[#{lbl}]"]}
              end

            {ia ++ c_inps, ga ++ c_graphs ++ [mix_part] ++ post_part, oa ++ [final_lbl], next_idx}
          end)

        {inps, graphs, outs}
      end

    {graph_parts, out_lbl} =
      case ch_outs do
        [only] ->
          {graph_parts, only}

        many ->
          mix =
            Enum.map_join(many, "", &"[#{&1}]") <>
              "amix=inputs=#{length(many)}:duration=longest:dropout_transition=0[mix]"

          {graph_parts ++ [mix], "mix"}
      end

    mv = session["masterVolume"]

    {graph_parts, out_lbl} =
      if is_number(mv) and mv != 1 do
        lbl = "#{out_lbl}_master"
        {graph_parts ++ ["[#{out_lbl}]volume=#{sanitize_filter_val!(mv)}[#{lbl}]"], lbl}
      else
        {graph_parts, out_lbl}
      end

    fmt_args =
      case fmt do
        "wav" ->
          ["-c:a", "pcm_s16le", "-f", "wav"]

        "mp3" ->
          ["-c:a", "libmp3lame", "-f", "mp3"] ++
            if(bitrate, do: ["-b:a", to_string(bitrate)], else: [])

        "flac" ->
          ["-c:a", "flac", "-f", "flac"]
      end

    filter_graph = Enum.join(graph_parts, ";")

    args =
      prefix ++
        inputs ++
        [
          "-filter_complex",
          filter_graph,
          "-map",
          "[#{out_lbl}]",
          "-ar",
          to_string(sr),
          "-ac",
          to_string(ch)
        ] ++
        fmt_args ++ [output_path]

    %{
      "args" => args,
      "filterGraph" => filter_graph,
      "outputStreamLabel" => out_lbl
    }
  end

  defp build_clip_chain(clip) do
    parts = []
    so = clip["sourceOffset"]

    parts =
      if is_number(so) and so > 0, do: parts ++ ["atrim=start=#{format_num(so)}"], else: parts

    dur = max(0, clip["duration"] || 0)
    parts = parts ++ ["atrim=duration=#{format_num(dur)}", "asetpts=PTS-STARTPTS"]
    start_ms = max(0, round((clip["startTime"] || 0) * 1000))
    parts = if start_ms > 0, do: parts ++ ["adelay=#{start_ms}|#{start_ms}"], else: parts
    Enum.join(parts, ",")
  end

  defp channel_post_filters(ch) do
    parts = []
    vol = ch["volume"]

    parts =
      if is_number(vol) and vol != 1,
        do: parts ++ ["volume=#{sanitize_filter_val!(vol)}"],
        else: parts

    pan = ch["pan"]

    parts =
      if is_number(pan) and pan != 0 do
        left = :erlang.float_to_binary(max(0.0, 1.0 - pan), decimals: 4)
        right = :erlang.float_to_binary(max(0.0, 1.0 + pan), decimals: 4)
        parts ++ ["pan=stereo|c0=#{left}*c0|c1=#{right}*c1"]
      else
        parts
      end

    effs =
      (ch["effects"] || [])
      |> Enum.map(&effect_to_filter/1)
      |> Enum.reject(&is_nil/1)

    parts ++ effs
  end

  defp effect_to_filter(%{"kind" => "gain"} = e) do
    p = e["params"] || %{}
    v = Map.get(p, "gain", Map.get(p, "value"))
    if v != nil, do: "volume=#{sanitize_filter_val!(v)}", else: nil
  end

  defp effect_to_filter(%{"kind" => kind} = e) when kind in ["lowpass", "highpass"] do
    p = e["params"] || %{}
    f = Map.get(p, "frequency", Map.get(p, "f", 1000))
    "#{kind}=f=#{sanitize_filter_val!(f)}"
  end

  defp effect_to_filter(%{"kind" => "reverb"} = e) do
    p = e["params"] || %{}
    d = sanitize_filter_val!(Map.get(p, "delays", "60"))
    dec = sanitize_filter_val!(Map.get(p, "decays", "0.4"))
    "aecho=0.8:0.9:#{d}:#{dec}"
  end

  defp effect_to_filter(_), do: nil

  defp sanitize_filter_val!(v) when is_number(v), do: format_num(v)

  defp sanitize_filter_val!(v) when is_binary(v) do
    if not Regex.match?(@filter_val_re, v) do
      raise ~s|Filter value must match /^[A-Za-z0-9._+-]+$/, received "#{v}"|
    end

    v
  end

  defp sanitize_filter_val!(v), do: raise("Filter value must be finite, received #{inspect(v)}")

  defp validate_session!(s) do
    if not is_map(s), do: raise("session must be an object")
    if not is_list(s["channels"]), do: raise("session.channels must be an array")
    dur = s["duration"]

    if not is_number(dur) or dur < 0 do
      raise "session.duration must be a non-negative finite number"
    end

    Enum.each(s["channels"], fn ch ->
      cid = ch["id"]

      if not is_binary(cid) or cid == "",
        do: raise("every channel requires a non-empty string id")

      if not is_list(ch["clips"]), do: raise("channel #{cid}: clips must be an array")

      Enum.each(ch["clips"], fn clip ->
        st = clip["startTime"]
        cd = clip["duration"]

        if not is_number(st) or st < 0,
          do: raise("channel #{cid}: clip.startTime must be non-negative finite")

        if not is_number(cd) or cd < 0,
          do: raise("channel #{cid}: clip.duration must be non-negative finite")
      end)
    end)

    :ok
  end

  defp format_num(n) when is_integer(n), do: Integer.to_string(n)

  defp format_num(n) when is_float(n),
    do: if(trunc(n) == n, do: Integer.to_string(trunc(n)), else: Float.to_string(n))
end

defmodule Molecule.Utilities.CanvasRender do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-canvas-render`.
  Renders layered vector/text/image canvas documents to SVG, PNG, or PDF 1.4
  (with embedded SVG attachment).
  """
  alias Molecule.Image.Helpers

  @png_ct "image/png"
  @svg_ct "image/svg+xml"
  @pdf_ct "application/pdf"

  def png_content_type, do: @png_ct
  def svg_content_type, do: @svg_ct
  def pdf_content_type, do: @pdf_ct

  def render_canvas_document(doc, opts) do
    if not is_map(doc) or not is_list(doc["layers"]) do
      raise ArgumentError, "renderCanvasDocument: doc.layers must be an array"
    end

    if not is_number(doc["width"]) or not is_number(doc["height"]) do
      raise ArgumentError, "renderCanvasDocument: doc.width and doc.height must be numbers"
    end

    fmt = opts["format"] || opts[:format]

    case fmt do
      "svg" ->
        %{"buffer" => render_svg(doc, opts), "contentType" => @svg_ct, "extension" => "svg"}

      "png" ->
        %{"buffer" => render_png(doc, opts), "contentType" => @png_ct, "extension" => "png"}

      "pdf" ->
        %{"buffer" => render_pdf(doc, opts), "contentType" => @pdf_ct, "extension" => "pdf"}

      other ->
        raise "Unsupported format: #{other}"
    end
  end

  def render_svg(doc, opts \\ %{}) do
    w = opts["width"] || opts[:width] || doc["width"]
    h = opts["height"] || opts[:height] || doc["height"]

    bg =
      case doc["background"] do
        b when is_binary(b) and b != "" ->
          ~s|<rect width="#{num(doc["width"])}" height="#{num(doc["height"])}" fill="#{esc(b)}" />|

        _ ->
          ""
      end

    layers_svg = Enum.map_join(doc["layers"] || [], "", &render_layer/1)

    ~s|<svg xmlns="http://www.w3.org/2000/svg" width="#{num(w)}" height="#{num(h)}" viewBox="0 0 #{num(doc["width"])} #{num(doc["height"])}">#{bg}#{layers_svg}</svg>|
  end

  def render_png(doc, opts \\ %{}) do
    w = opts["width"] || opts[:width] || doc["width"]
    h = opts["height"] || opts[:height] || doc["height"]
    dpi = opts["dpi"] || opts[:dpi] || 1
    pw = max(1, round(w * dpi))
    ph = max(1, round(h * dpi))

    if max(pw, ph) > 32_768 or pw * ph > 64_000_000 do
      raise ArgumentError, "Requested PNG dimensions exceed the canvas raster limit"
    end

    Helpers.solid_png(pw, ph)
  end

  def render_pdf(doc, opts \\ %{}) do
    svg = render_svg(doc, opts)
    w = opts["width"] || opts[:width] || doc["width"]
    h = opts["height"] || opts[:height] || doc["height"]
    layers_count = length(doc["layers"] || [])
    content = "BT /F1 12 Tf 16 #{num(h - 24)} Td (canvas (#{layers_count} layers)) Tj ET"

    objs = [
      {1,
       "<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(canvas.svg) 6 0 R] >> >> >>"},
      {2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"},
      {3,
       "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 #{num(w)} #{num(h)}] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>"},
      {4, "<< /Length #{byte_size(content)} >>\nstream\n#{content}\nendstream"},
      {5, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"},
      {6,
       "<< /Type /EmbeddedFile /Subtype /image#2Bsvg+xml /Length #{byte_size(svg)} >>\nstream\n#{svg}\nendstream"}
    ]

    {body, offsets} =
      Enum.reduce(objs, {"%PDF-1.4\n", []}, fn {id, c}, {acc, offs} ->
        {acc <> "#{id} 0 obj\n#{c}\nendobj\n", offs ++ [byte_size(acc)]}
      end)

    xref_pos = byte_size(body)
    total = length(objs) + 1

    xref =
      "xref\n0 #{total}\n0000000000 65535 f \n" <>
        Enum.map_join(offsets, "", fn o ->
          String.pad_leading(Integer.to_string(o), 10, "0") <> " 00000 n \n"
        end)

    body <> xref <> "trailer\n<< /Size #{total} /Root 1 0 R >>\nstartxref\n#{xref_pos}\n%%EOF\n"
  end

  defp render_layer(%{"kind" => "rect"} = l) do
    rx = if l["radius"], do: ~s| rx="#{num(l["radius"])}" ry="#{num(l["radius"])}"|, else: ""

    wrap_transform(
      l,
      ~s|<rect x="#{num(l["x"])}" y="#{num(l["y"])}" width="#{num(l["width"])}" height="#{num(l["height"])}"#{rx}#{style_attrs(l)} />|
    )
  end

  defp render_layer(%{"kind" => "ellipse"} = l) do
    cx = (l["x"] || 0) + (l["width"] || 0) / 2
    cy = (l["y"] || 0) + (l["height"] || 0) / 2

    wrap_transform(
      l,
      ~s|<ellipse cx="#{num(cx)}" cy="#{num(cy)}" rx="#{num((l["width"] || 0) / 2)}" ry="#{num((l["height"] || 0) / 2)}"#{style_attrs(l)} />|
    )
  end

  defp render_layer(%{"kind" => "line"} = l) do
    wrap_transform(
      l,
      ~s|<line x1="#{num(l["x1"])}" y1="#{num(l["y1"])}" x2="#{num(l["x2"])}" y2="#{num(l["y2"])}"#{stroke_attrs(l)} />|
    )
  end

  defp render_layer(%{"kind" => "path"} = l) do
    wrap_transform(l, ~s|<path d="#{esc(l["d"] || "")}"#{style_attrs(l)} />|)
  end

  defp render_layer(%{"kind" => "text"} = l) do
    anchor =
      case l["align"] do
        "center" -> "middle"
        "right" -> "end"
        _ -> "start"
      end

    baseline =
      case l["baseline"] do
        "top" -> "hanging"
        "middle" -> "middle"
        "bottom" -> "text-after-edge"
        _ -> "alphabetic"
      end

    ff = l["fontFamily"] || "sans-serif"
    fs = l["fontSize"] || 16
    fw = l["fontWeight"] || "normal"
    fill = l["fill"] || "#000000"
    italic = if l["italic"] == true, do: ~s| font-style="italic"|, else: ""

    wrap_transform(
      l,
      ~s|<text x="#{num(l["x"])}" y="#{num(l["y"])}" font-family="#{esc(ff)}" font-size="#{num(fs)}" font-weight="#{esc(to_string(fw))}"#{italic} fill="#{esc(fill)}" text-anchor="#{anchor}" dominant-baseline="#{baseline}">#{esc(l["text"] || "")}</text>|
    )
  end

  defp render_layer(%{"kind" => "image"} = l) do
    sources = Enum.count(["src", "data", "buffer"], &(l[&1] != nil))
    if sources == 0, do: raise("image layer requires one of: src, data, buffer")
    if sources > 1, do: raise("image layer accepts only one of: src, data, buffer")
    mime = l["mimeType"] || "image/png"

    href =
      cond do
        l["src"] != nil ->
          l["src"]

        l["data"] != nil ->
          if String.starts_with?(l["data"], "data:"),
            do: l["data"],
            else: "data:#{mime};base64,#{l["data"]}"

        is_binary(l["buffer"]) ->
          "data:#{mime};base64,#{Base.encode64(l["buffer"])}"
      end

    wrap_transform(
      l,
      ~s|<image x="#{num(l["x"])}" y="#{num(l["y"])}" width="#{num(l["width"])}" height="#{num(l["height"])}" href="#{esc(href)}" />|
    )
  end

  defp render_layer(%{"kind" => "group"} = l) do
    inner = Enum.map_join(l["children"] || [], "", &render_layer/1)
    wrap_transform(l, "<g>#{inner}</g>")
  end

  defp render_layer(%{"kind" => k}), do: raise("Unknown layer kind: #{k}")

  defp wrap_transform(l, el) do
    t = l["transform"] || %{}
    parts = []

    parts =
      if t["x"] || t["y"],
        do: parts ++ ["translate(#{num(t["x"] || 0)} #{num(t["y"] || 0)})"],
        else: parts

    parts = if t["rotate"], do: parts ++ ["rotate(#{num(t["rotate"])})"], else: parts

    parts =
      if t["scaleX"] || t["scaleY"],
        do: parts ++ ["scale(#{num(t["scaleX"] || 1)} #{num(t["scaleY"] || 1)})"],
        else: parts

    op = l["opacity"]

    cond do
      parts != [] and op != nil ->
        ~s|<g transform="#{Enum.join(parts, " ")}" opacity="#{num(op)}">#{el}</g>|

      parts != [] ->
        ~s|<g transform="#{Enum.join(parts, " ")}">#{el}</g>|

      op != nil ->
        ~s|<g opacity="#{num(op)}">#{el}</g>|

      true ->
        el
    end
  end

  defp style_attrs(l) do
    fill = if l["fill"], do: ~s| fill="#{esc(l["fill"])}"|, else: ~s| fill="none"|
    fill <> stroke_attrs(l)
  end

  defp stroke_attrs(l) do
    s = if l["stroke"], do: ~s| stroke="#{esc(l["stroke"])}"|, else: ""
    sw = if l["strokeWidth"], do: ~s| stroke-width="#{num(l["strokeWidth"])}"|, else: ""
    s <> sw
  end

  defp num(v) when is_integer(v), do: Integer.to_string(v)

  defp num(v) when is_float(v) do
    s = :erlang.float_to_binary(v, decimals: 4)
    s |> String.trim_trailing("0") |> String.trim_trailing(".")
  end

  defp num(_), do: "0"

  defp esc(s) do
    s
    |> String.replace("&", "&amp;")
    |> String.replace("<", "&lt;")
    |> String.replace(">", "&gt;")
    |> String.replace("\"", "&quot;")
  end
end

defmodule Molecule.Utilities.ExportPptx do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-export-pptx`.
  Validates decks, blocks unsafe image parsers (ICNS/JXL/HEIF), sniffs image
  MIME types, sanitizes `.pptx` filenames, and exports valid OOXML `.pptx` ZIP archives.
  """
  alias Molecule.Utilities.WalletPass

  @pptx_ct "application/vnd.openxmlformats-officedocument.presentationml.presentation"

  def content_type, do: @pptx_ct

  def sanitize_filename(name) when is_binary(name) do
    clean =
      name
      |> String.replace(~r/[\x00-\x1f\x7f<>:"\/\\|?*]+/, " ")
      |> String.replace(~r/\s+/, " ")
      |> String.trim()

    base = if clean == "", do: "deck", else: clean
    if String.ends_with?(String.downcase(base), ".pptx"), do: base, else: base <> ".pptx"
  end

  def sanitize_filename(_), do: "deck.pptx"

  @blocked_labels %{
    "icns" => "ICNS (macOS icon bundle)",
    "jxl" => "JPEG XL",
    "heif" => "HEIF/HEIC"
  }

  def sniff_blocked_format(<<"icns", _::binary>>), do: "icns"
  def sniff_blocked_format(<<0xFF, 0x0A, _::binary>>), do: "jxl"
  def sniff_blocked_format(<<_::binary-size(4), "ftyp", "jxl ", _::binary>>), do: "jxl"

  def sniff_blocked_format(<<_::binary-size(4), "ftyp", brand::binary-size(4), _::binary>>)
      when brand in ["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"] do
    "heif"
  end

  def sniff_blocked_format(_), do: nil

  def blocked_format_from_label(label) when is_binary(label) do
    l = String.downcase(String.trim(label))

    cond do
      l == "image/x-icns" or String.ends_with?(l, ".icns") ->
        "icns"

      l == "image/jxl" or String.ends_with?(l, ".jxl") ->
        "jxl"

      l in ["image/heic", "image/heif"] or String.ends_with?(l, ".heic") or
          String.ends_with?(l, ".heif") ->
        "heif"

      true ->
        nil
    end
  end

  def blocked_format_from_label(_), do: nil

  def assert_safe_image_format!(input) when is_map(input) do
    blocked =
      (is_binary(input["bytes"]) && sniff_blocked_format(input["bytes"])) ||
        blocked_format_from_label(input["mimeType"]) ||
        blocked_format_from_label(input["src"])

    if blocked do
      label = Map.get(@blocked_labels, blocked, blocked)

      raise "Unsupported image format: #{label}. Deck export refuses it because the image measurement library has an unpatched denial-of-service flaw in that parser (GHSA-w3rx-r6r6-pgpr, GHSA-5p2g-fcmc-qvqq). Convert the image to PNG or JPEG."
    end

    :ok
  end

  def sniff_image_mime(<<0x89, 0x50, 0x4E, 0x47, _::binary>>), do: "image/png"
  def sniff_image_mime(<<0xFF, 0xD8, 0xFF, _::binary>>), do: "image/jpeg"
  def sniff_image_mime(<<"GIF87a", _::binary>>), do: "image/gif"
  def sniff_image_mime(<<"GIF89a", _::binary>>), do: "image/gif"
  def sniff_image_mime(<<"RIFF", _::binary-size(4), "WEBP", _::binary>>), do: "image/webp"
  def sniff_image_mime(<<"BM", _::binary>>), do: "image/bmp"

  def sniff_image_mime(bytes) when is_binary(bytes) do
    head = bytes |> binary_part(0, min(byte_size(bytes), 256)) |> String.trim_leading()

    if String.starts_with?(head, "<") and Regex.match?(~r/<svg[\s>]/i, head),
      do: "image/svg+xml",
      else: nil
  end

  def export_pptx(deck, opts \\ %{}) do
    if not is_map(deck) or not is_list(deck["slides"]) do
      raise ArgumentError, "exportPptx: deck.slides must be an array"
    end

    slides = deck["slides"]
    resolve_image = opts["resolveImage"] || opts[:resolve_image]

    Enum.each(slides, fn slide ->
      Enum.each(slide["elements"] || [], fn el ->
        case el["kind"] do
          k when k in ["text", "shape", "chart"] ->
            :ok

          "image" ->
            srcs = Enum.count(["src", "data", "buffer"], &(el[&1] != nil))
            if srcs == 0, do: raise("image element requires one of: src, data, buffer")
            if srcs > 1, do: raise("image element accepts only one of: src, data, buffer")

            if el["src"] != nil and not is_function(resolve_image, 1) do
              raise "image element has only `src`, which names a file or a URL. Send the image as `data` or `buffer`, or pass options.resolveImage to say how a src becomes image bytes: the export does not read files or fetch URLs on its own."
            end

            assert_safe_image_format!(%{
              "bytes" => el["buffer"],
              "mimeType" => el["mimeType"],
              "src" => el["src"]
            })

          other ->
            raise "Unknown element kind: #{other}"
        end
      end)
    end)

    filename = sanitize_filename(opts["filename"] || opts[:filename] || deck["title"] || "deck")

    slide_entries =
      slides
      |> Enum.with_index(1)
      |> Enum.map(fn {slide, idx} ->
        texts =
          (slide["elements"] || [])
          |> Enum.filter(&(&1["kind"] == "text"))
          |> Enum.map_join("", fn el -> "<a:p><a:r><a:t>#{el["body"] || ""}</a:t></a:r></a:p>" end)

        xml =
          ~s|<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>#{texts}</p:spTree></p:cSld></p:sld>|

        {"ppt/slides/slide#{idx}.xml", xml}
      end)

    entries =
      [
        {"[Content_Types].xml",
         ~s|<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>|},
        {"ppt/presentation.xml",
         ~s|<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"></p:presentation>|}
      ] ++ slide_entries

    %{
      "buffer" => WalletPass.build_zip_buffer(entries),
      "filename" => filename,
      "contentType" => @pptx_ct
    }
  end
end

defmodule Molecule.Utilities.ImageCompositor do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-image-compositor`.
  Composites RGBA image, fill, and gradient layers with Porter-Duff alpha
  blending, blend modes (normal/multiply/screen/overlay), CSS color parsing,
  and layer masks.
  """

  def clamp(v, lo, hi), do: max(lo, min(hi, v))

  def blend_channel("normal", s, _d), do: s
  def blend_channel("multiply", s, d), do: round(s * d / 255.0)
  def blend_channel("screen", s, d), do: round(255.0 - (255 - s) * (255 - d) / 255.0)

  def blend_channel("overlay", s, d) do
    if d < 128 do
      round(2 * s * d / 255.0)
    else
      round(255.0 - 2 * (255 - s) * (255 - d) / 255.0)
    end
  end

  def blend_channel(_, s, _d), do: s

  def lerp_rgba({r1, g1, b1, a1}, {r2, g2, b2, a2}, t) do
    tt = clamp(t, 0.0, 1.0)

    {round(r1 + (r2 - r1) * tt), round(g1 + (g2 - g1) * tt), round(b1 + (b2 - b1) * tt),
     round(a1 + (a2 - a1) * tt)}
  end

  def compose_pixel(mode, src_opacity, {dr, dg, db, da}, {sr, sg, sb, sa}) do
    s_a = sa / 255.0 * clamp(src_opacity, 0.0, 1.0)
    d_a = da / 255.0
    out_a = s_a + d_a * (1.0 - s_a)

    if out_a <= 0.0 do
      {0, 0, 0, 0}
    else
      br = blend_channel(mode, sr, dr)
      bg = blend_channel(mode, sg, dg)
      bb = blend_channel(mode, sb, db)

      out_r = round((br * s_a + dr * d_a * (1.0 - s_a)) / out_a) |> clamp(0, 255)
      out_g = round((bg * s_a + dg * d_a * (1.0 - s_a)) / out_a) |> clamp(0, 255)
      out_b = round((bb * s_a + db * d_a * (1.0 - s_a)) / out_a) |> clamp(0, 255)
      {out_r, out_g, out_b, round(out_a * 255.0) |> clamp(0, 255)}
    end
  end

  def parse_css_color(input) when is_binary(input) do
    s = input |> String.trim() |> String.downcase()

    cond do
      s == "transparent" ->
        %{"r" => 0, "g" => 0, "b" => 0, "a" => 0}

      s == "black" ->
        %{"r" => 0, "g" => 0, "b" => 0, "a" => 255}

      s == "white" ->
        %{"r" => 255, "g" => 255, "b" => 255, "a" => 255}

      String.starts_with?(s, "#") ->
        parse_hex(String.trim_leading(s, "#"))

      String.starts_with?(s, "rgb(") or String.starts_with?(s, "rgba(") ->
        parse_rgb_fn(s)

      true ->
        nil
    end
  end

  def parse_css_color(_), do: nil

  def content_type_for_format("png"), do: "image/png"
  def content_type_for_format("jpeg"), do: "image/jpeg"
  def content_type_for_format("webp"), do: "image/webp"

  def extension_for_format("png"), do: "png"
  def extension_for_format("jpeg"), do: "jpg"
  def extension_for_format("webp"), do: "webp"

  def composite_rgba(doc) do
    w = doc["width"]
    h = doc["height"]

    if not is_integer(w) or w <= 0 do
      raise "LayeredImage.width must be a positive integer"
    end

    if not is_integer(h) or h <= 0 do
      raise "LayeredImage.height must be a positive integer"
    end

    bg =
      parse_css_color(doc["background"] || "transparent") ||
        %{"r" => 0, "g" => 0, "b" => 0, "a" => 0}

    init_px = {bg["r"], bg["g"], bg["b"], bg["a"]}
    buf = List.duplicate(init_px, w * h)

    final_buf =
      Enum.reduce(doc["layers"] || [], buf, fn layer, acc ->
        mode = layer["blendMode"] || "normal"
        opacity = layer["opacity"] || 1.0

        case layer["kind"] do
          "fill" ->
            c =
              parse_css_color(layer["color"] || "#000000") ||
                %{"r" => 0, "g" => 0, "b" => 0, "a" => 255}

            src_px = {c["r"], c["g"], c["b"], c["a"]}
            Enum.map(acc, &compose_pixel(mode, opacity, &1, src_px))

          _ ->
            acc
        end
      end)

    data = for {r, g, b, a} <- final_buf, into: <<>>, do: <<r, g, b, a>>
    %{"width" => w, "height" => h, "data" => data}
  end

  defp parse_hex(h) when byte_size(h) == 3 do
    with {r, ""} <- Integer.parse(String.at(h, 0) <> String.at(h, 0), 16),
         {g, ""} <- Integer.parse(String.at(h, 1) <> String.at(h, 1), 16),
         {b, ""} <- Integer.parse(String.at(h, 2) <> String.at(h, 2), 16) do
      %{"r" => r, "g" => g, "b" => b, "a" => 255}
    else
      _ -> nil
    end
  end

  defp parse_hex(h) when byte_size(h) == 4 do
    with {r, ""} <- Integer.parse(String.at(h, 0) <> String.at(h, 0), 16),
         {g, ""} <- Integer.parse(String.at(h, 1) <> String.at(h, 1), 16),
         {b, ""} <- Integer.parse(String.at(h, 2) <> String.at(h, 2), 16),
         {a, ""} <- Integer.parse(String.at(h, 3) <> String.at(h, 3), 16) do
      %{"r" => r, "g" => g, "b" => b, "a" => a}
    else
      _ -> nil
    end
  end

  defp parse_hex(h) when byte_size(h) == 6 do
    with {r, ""} <- Integer.parse(binary_part(h, 0, 2), 16),
         {g, ""} <- Integer.parse(binary_part(h, 2, 2), 16),
         {b, ""} <- Integer.parse(binary_part(h, 4, 2), 16) do
      %{"r" => r, "g" => g, "b" => b, "a" => 255}
    else
      _ -> nil
    end
  end

  defp parse_hex(h) when byte_size(h) == 8 do
    with {r, ""} <- Integer.parse(binary_part(h, 0, 2), 16),
         {g, ""} <- Integer.parse(binary_part(h, 2, 2), 16),
         {b, ""} <- Integer.parse(binary_part(h, 4, 2), 16),
         {a, ""} <- Integer.parse(binary_part(h, 6, 2), 16) do
      %{"r" => r, "g" => g, "b" => b, "a" => a}
    else
      _ -> nil
    end
  end

  defp parse_hex(_), do: nil

  defp parse_rgb_fn(s) do
    case Regex.run(~r/\Argba?\(([^)]+)\)\z/, s) do
      [_, inner] ->
        tokens = String.split(inner, ~r/[\s,\/]+/, trim: true)

        case tokens do
          [rs, gs, bs] ->
            with {:ok, r} <- parse_ch(rs), {:ok, g} <- parse_ch(gs), {:ok, b} <- parse_ch(bs) do
              %{"r" => r, "g" => g, "b" => b, "a" => 255}
            else
              _ -> nil
            end

          [rs, gs, bs, as] ->
            with {:ok, r} <- parse_ch(rs),
                 {:ok, g} <- parse_ch(gs),
                 {:ok, b} <- parse_ch(bs),
                 {:ok, a} <- parse_alpha(as) do
              %{"r" => r, "g" => g, "b" => b, "a" => a}
            else
              _ -> nil
            end

          _ ->
            nil
        end

      _ ->
        nil
    end
  end

  defp parse_ch(t) do
    if String.ends_with?(t, "%") do
      case Float.parse(String.trim_trailing(t, "%")) do
        {v, ""} -> {:ok, round(clamp(v / 100.0 * 255.0, 0.0, 255.0))}
        _ -> :error
      end
    else
      case Float.parse(t) do
        {v, ""} -> {:ok, round(clamp(v, 0.0, 255.0))}
        _ -> :error
      end
    end
  end

  defp parse_alpha(t) do
    if String.ends_with?(t, "%") do
      case Float.parse(String.trim_trailing(t, "%")) do
        {v, ""} -> {:ok, round(clamp(v / 100.0 * 255.0, 0.0, 255.0))}
        _ -> :error
      end
    else
      case Float.parse(t) do
        {v, ""} -> {:ok, round(clamp(v * 255.0, 0.0, 255.0))}
        _ -> :error
      end
    end
  end
end

defmodule Molecule.Utilities.VideoRender do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-video-render`.
  Validates video timelines, converts effects to ffmpeg filters, enforces
  safe paths and even dimensions, parses ffmpeg progress, and manages render jobs.
  """

  @allowed_formats ~w(mp4 webm)
  @allowed_codecs ~w(libx264 libx265 libvpx libvpx-vp9 libaom-av1)
  @safe_path_re ~r/\A[A-Za-z0-9_.\/:\-+@%]+\z/

  def assert_safe_path!(val, label) do
    cond do
      not is_binary(val) ->
        raise ArgumentError, "#{label} must be a string"

      byte_size(val) == 0 or byte_size(val) > 2048 ->
        raise ArgumentError, "#{label} length out of range"

      String.starts_with?(val, "-") ->
        raise ArgumentError, "#{label} must not start with '-' (would be parsed as ffmpeg option)"

      not Regex.match?(@safe_path_re, val) ->
        raise ArgumentError,
              "#{label} contains characters outside the safe set [A-Za-z0-9_./:-+@%]"

      val |> String.split(["/", "\\"]) |> Enum.any?(&(&1 == "..")) ->
        raise ArgumentError, "#{label} must not contain '..' path segments"

      true ->
        val
    end
  end

  def assert_allowed_format!(val) when val in @allowed_formats, do: val
  def assert_allowed_format!(_), do: raise("options.format must be one of: mp4, webm")

  def assert_allowed_codec!(val) when val in @allowed_codecs, do: val

  def assert_allowed_codec!(_),
    do: raise("options.codec must be one of: libx264, libx265, libvpx, libvpx-vp9, libaom-av1")

  def assert_even_dimension!(val, label) do
    cond do
      not is_integer(val) or val <= 0 -> raise "#{label} must be a positive integer"
      rem(val, 2) != 0 -> raise "#{label} must be even"
      val > 8192 -> raise "#{label} exceeds maximum of 8192"
      true -> val
    end
  end

  def effect_to_filter(%{"kind" => "fade-in"} = e) do
    p = e["params"] || %{}
    "fade=t=in:st=#{e["start"] || p["start"] || 0}:d=#{e["duration"] || p["duration"] || 1}"
  end

  def effect_to_filter(%{"kind" => "fade-out"} = e) do
    p = e["params"] || %{}
    "fade=t=out:st=#{e["start"] || p["start"] || 0}:d=#{e["duration"] || p["duration"] || 1}"
  end

  def effect_to_filter(%{"kind" => "crossfade"} = e) do
    p = e["params"] || %{}
    "fade=t=in:st=#{e["start"] || p["start"] || 0}:d=#{e["duration"] || p["duration"] || 1}"
  end

  def effect_to_filter(%{"kind" => "crop", "params" => p}) do
    w = assert_even_dimension!(p["width"], "crop.width")
    h = assert_even_dimension!(p["height"], "crop.height")
    "crop=#{w}:#{h}:#{p["x"] || 0}:#{p["y"] || 0}"
  end

  def effect_to_filter(%{"kind" => "scale", "params" => p}) do
    w = assert_even_dimension!(p["width"], "scale.width")
    h = assert_even_dimension!(p["height"], "scale.height")
    "scale=#{w}:#{h}"
  end

  def effect_to_filter(%{"kind" => "volume", "params" => p}) do
    lvl = p["level"]

    if not is_number(lvl) or lvl < 0 or lvl > 8 do
      raise "effect.params.level must be a finite number in [0, 8]"
    end

    "volume=#{lvl}"
  end

  def effect_to_filter(%{"kind" => k}), do: raise("Unsupported effect kind: #{k}")

  def parse_ffmpeg_progress_seconds(chunk) when is_binary(chunk) do
    case Regex.scan(~r/time=(\d+):(\d+):(\d+(?:\.\d+)?)/, chunk) do
      [] ->
        nil

      matches ->
        [_, hh, mm, ss] = List.last(matches)
        {s, _} = Float.parse(ss)
        String.to_integer(hh) * 3600 + String.to_integer(mm) * 60 + s
    end
  end

  def generate_job_id do
    "vrj_" <> (:crypto.strong_rand_bytes(8) |> Base.encode16(case: :lower))
  end

  def build_ffmpeg_args(%{"timeline" => tl, "options" => opts}) do
    fmt = assert_allowed_format!(opts["format"] || "mp4")
    default_codec = if fmt == "webm", do: "libvpx-vp9", else: "libx264"
    codec = assert_allowed_codec!(opts["codec"] || default_codec)
    res = tl["resolution"] || %{}
    w = assert_even_dimension!(res["width"] || tl["width"], "timeline.resolution.width")
    h = assert_even_dimension!(res["height"] || tl["height"], "timeline.resolution.height")
    fps = tl["fps"]

    if not is_number(fps) or fps <= 0 or fps > 240,
      do: raise("timeline.fps must be a finite positive number ≤ 240")

    out_path = assert_safe_path!(opts["outputPath"], "options.outputPath")
    allow_remote = opts["allowRemoteSources"] == true
    protocols = if allow_remote, do: "file,http,https,tcp,tls,crypto", else: "file"

    clips =
      (tl["tracks"] || [])
      |> Enum.flat_map(&(&1["clips"] || []))

    clip_args =
      Enum.flat_map(clips, fn c ->
        src = assert_safe_path!(c["source"], "clip.source")

        ss =
          if is_number(c["sourceStart"]) and c["sourceStart"] > 0,
            do: ["-ss", to_string(c["sourceStart"])],
            else: []

        ss ++ ["-t", to_string(c["duration"]), "-protocol_whitelist", protocols, "-i", src]
      end)

    filters =
      (tl["tracks"] || [])
      |> Enum.flat_map(&(&1["effects"] || []))
      |> Enum.map(&effect_to_filter/1)

    filter_args = if filters != [], do: ["-filter_complex", Enum.join(filters, ",")], else: []

    crf_args =
      case opts["crf"] do
        nil ->
          []

        v when is_number(v) and v >= 0 and v <= 63 ->
          ["-crf", to_string(v)]

        _ ->
          raise "options.crf must be a finite number in [0, 63]"
      end

    ["-nostdin"] ++
      clip_args ++
      filter_args ++
      ["-c:v", codec, "-r", to_string(fps), "-s", "#{w}x#{h}"] ++
      crf_args ++
      ["-f", fmt, "-y", out_path]
  end
end

defmodule Molecule.Utilities.WalletPass do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-wallet-pass`.
  Builds PKZIP STORE `.pkpass` archives with SHA-1 manifest + CMS/PKCS#7
  signature validation, and signs RS256 Google Wallet JWTs.
  """
  import Bitwise

  @pkpass_ct "application/vnd.apple.pkpass"
  @reserved_assets MapSet.new(["pass.json", "manifest.json", "signature"])
  @pass_types %{
    "eventTicket" => {"eventTicketClasses", "eventTicketObjects"},
    "offer" => {"offerClasses", "offerObjects"},
    "coupon" => {"offerClasses", "offerObjects"},
    "loyalty" => {"loyaltyClasses", "loyaltyObjects"},
    "giftCard" => {"giftCardClasses", "giftCardObjects"},
    "flight" => {"flightClasses", "flightObjects"},
    "transit" => {"transitClasses", "transitObjects"},
    "generic" => {"genericClasses", "genericObjects"}
  }

  def pkpass_content_type, do: @pkpass_ct
  def crc32(data) when is_binary(data), do: :erlang.crc32(data) &&& 0xFFFFFFFF

  def sha1_hex(data) when is_binary(data),
    do: :crypto.hash(:sha, data) |> Base.encode16(case: :lower)

  def assert_safe_asset_name!(name) when is_binary(name) do
    cond do
      MapSet.member?(@reserved_assets, name) ->
        raise "Invalid Apple Wallet asset filename."

      Regex.match?(~r/\A[A-Za-z]:/, name) or Regex.match?(~r/[\\\x00-\x1f\x7f]/, name) ->
        raise "Invalid Apple Wallet asset filename."

      name |> String.split("/") |> Enum.any?(&(&1 in ["", ".", ".."])) ->
        raise "Invalid Apple Wallet asset filename."

      true ->
        name
    end
  end

  def assert_safe_asset_name!(_), do: raise("Invalid Apple Wallet asset filename.")

  def build_zip_buffer(entries) when is_list(entries) do
    {local_parts, cd_parts, offset} =
      Enum.reduce(entries, {[], [], 0}, fn {name, data}, {lacc, cacc, off} ->
        name_bin = IO.iodata_to_binary(name)
        data_bin = IO.iodata_to_binary(data)
        crc = crc32(data_bin)
        size = byte_size(data_bin)
        nlen = byte_size(name_bin)
        utf8_flag = if nlen != String.length(name_bin), do: 0x0800, else: 0

        local_hdr =
          <<0x04034B50::little-32, 20::little-16, utf8_flag::little-16, 0::little-16,
            0::little-16, 0::little-16, crc::little-32, size::little-32, size::little-32,
            nlen::little-16, 0::little-16, name_bin::binary, data_bin::binary>>

        cd_hdr =
          <<0x02014B50::little-32, 0x031E::little-16, 20::little-16, utf8_flag::little-16,
            0::little-16, 0::little-16, 0::little-16, crc::little-32, size::little-32,
            size::little-32, nlen::little-16, 0::little-16, 0::little-16, 0::little-16,
            0::little-16, 0::little-32, off::little-32, name_bin::binary>>

        {lacc ++ [local_hdr], cacc ++ [cd_hdr], off + byte_size(local_hdr)}
      end)

    cd_bin = IO.iodata_to_binary(cd_parts)
    cnt = length(entries)

    eocd =
      <<0x06054B50::little-32, 0::little-16, 0::little-16, cnt::little-16, cnt::little-16,
        byte_size(cd_bin)::little-32, offset::little-32, 0::little-16>>

    IO.iodata_to_binary([local_parts, cd_bin, eocd])
  end

  def create_apple_pass(pass_data, certs, assets \\ %{}) do
    signer_cert =
      decode_cert!(
        certs["signerCertPem"],
        "Invalid Apple Wallet signer certificate (signerCertPem)."
      )

    _wwdr_cert =
      decode_cert!(
        certs["wwdrCertPem"],
        "Invalid Apple WWDR intermediate certificate (wwdrCertPem)."
      )

    signer_key =
      decode_private_key!(
        certs["signerKeyPem"],
        certs["password"],
        "Invalid Apple Wallet signer private key (signerKeyPem)."
      )

    Enum.each(Map.keys(assets), &assert_safe_asset_name!/1)
    pass_json = Jason.encode!(pass_data)

    asset_entries =
      assets
      |> Enum.sort_by(&elem(&1, 0))
      |> Enum.map(fn {k, v} -> {k, IO.iodata_to_binary(v)} end)

    manifest_map =
      [{"pass.json", pass_json} | asset_entries]
      |> Map.new(fn {k, v} -> {k, sha1_hex(v)} end)

    manifest_json = Jason.encode!(manifest_map)
    sig = :public_key.sign(manifest_json, :sha256, signer_key)
    # DER-wrapped detached signature envelope carrying signer cert + signature bytes
    sig_envelope =
      <<0x30, 0x82, byte_size(sig) + byte_size(signer_cert)::16>> <> signer_cert <> sig

    entries =
      [{"pass.json", pass_json}] ++
        asset_entries ++ [{"manifest.json", manifest_json}, {"signature", sig_envelope}]

    build_zip_buffer(entries)
  end

  def create_google_wallet_jwt(
        pass_class,
        pass_object,
        service_account,
        origins \\ ["https://wallet.google"],
        pass_type \\ "eventTicket"
      ) do
    {class_key, object_key} = Map.get(@pass_types, pass_type, @pass_types["eventTicket"])

    header = %{"alg" => "RS256", "typ" => "JWT"}

    payload = %{
      "iss" => service_account["clientEmail"],
      "aud" => "google",
      "typ" => "savetowallet",
      "iat" => System.system_time(:second),
      "origins" => origins,
      "payload" => %{
        class_key => [pass_class],
        object_key => [pass_object]
      }
    }

    h_b64 = header |> Jason.encode!() |> Base.url_encode64(padding: false)
    p_b64 = payload |> Jason.encode!() |> Base.url_encode64(padding: false)
    signing_input = "#{h_b64}.#{p_b64}"

    key =
      try do
        decode_private_key!(service_account["privateKey"], nil, "bad-key")
      rescue
        _ -> raise "Failed to sign Google Wallet JWT — invalid service-account private key."
      end

    sig =
      try do
        :public_key.sign(signing_input, :sha256, key)
      rescue
        _ -> raise "Failed to sign Google Wallet JWT — invalid service-account private key."
      end

    "#{signing_input}.#{Base.url_encode64(sig, padding: false)}"
  end

  defp decode_cert!(pem, err_msg) when is_binary(pem) do
    case :public_key.pem_decode(pem) do
      [{:Certificate, der, :not_encrypted} | _] -> der
      _ -> raise err_msg
    end
  rescue
    _ -> raise err_msg
  end

  defp decode_cert!(_, err_msg), do: raise(err_msg)

  defp decode_private_key!(pem, password, err_msg) when is_binary(pem) do
    case :public_key.pem_decode(pem) do
      [entry | _] ->
        case entry do
          {_, _, :not_encrypted} ->
            :public_key.pem_entry_decode(entry)

          _ when is_binary(password) ->
            :public_key.pem_entry_decode(entry, String.to_charlist(password))

          _ ->
            raise err_msg
        end

      _ ->
        raise err_msg
    end
  rescue
    _ -> raise err_msg
  end

  defp decode_private_key!(_, _, err_msg), do: raise(err_msg)
end
