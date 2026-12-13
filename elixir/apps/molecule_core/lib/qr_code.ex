defmodule Molecule.QrCode do
  @moduledoc "QR code SVG, PNG and data URL generation plus HTTP route handler."

  @png_signature <<0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A>>
  @svg_content_type "image/svg+xml"
  @png_content_type "image/png"

  def svg_content_type, do: @svg_content_type
  def png_content_type, do: @png_content_type

  def build_matrix(value, error_correction \\ "M", margin \\ 2) do
    unless is_binary(value) and byte_size(value) > 0 do
      raise ArgumentError, "value must be a non-empty string"
    end

    unless is_number(margin) and margin >= 0 do
      raise ArgumentError, "margin must be a non-negative finite number"
    end

    level =
      case String.upcase(to_string(error_correction)) do
        "L" -> :l
        "M" -> :m
        "Q" -> :q
        "H" -> :h
        other -> raise ArgumentError, "Unsupported errorCorrection: #{other}"
      end

    %EQRCode.Matrix{matrix: matrix, modules: modules} = EQRCode.encode(value, level)

    %{
      moduleCount: modules,
      margin: trunc(margin),
      matrix: matrix,
      is_dark: fn row, col ->
        matrix |> elem(row + 2) |> elem(col + 2) == 1
      end
    }
  end

  def build_svg_path(%{moduleCount: count, margin: margin, is_dark: is_dark}) do
    for row <- 0..(count - 1)//1, into: "" do
      scan_row(row, 0, count, margin, is_dark, [])
      |> Enum.reverse()
      |> IO.iodata_to_binary()
    end
  end

  defp scan_row(_row, col, count, _margin, _is_dark, acc) when col >= count, do: acc

  defp scan_row(row, col, count, margin, is_dark, acc) do
    if is_dark.(row, col) do
      run_end = advance_dark(row, col + 1, count, is_dark)
      run_len = run_end - col
      seg = "M#{col + margin} #{row + margin}h#{run_len}v1h-#{run_len}z"
      scan_row(row, run_end, count, margin, is_dark, [seg | acc])
    else
      scan_row(row, col + 1, count, margin, is_dark, acc)
    end
  end

  defp advance_dark(row, col, count, is_dark) when col < count do
    if is_dark.(row, col), do: advance_dark(row, col + 1, count, is_dark), else: col
  end

  defp advance_dark(_row, col, _count, _is_dark), do: col

  def render_svg(matrix, opts \\ %{}) do
    size = field(opts, :size, 200)
    fg = field(opts, :fgColor, "#000")
    bg = field(opts, :bgColor, "#fff")
    total = matrix.moduleCount + matrix.margin * 2
    path = build_svg_path(matrix)

    ~s(<svg xmlns="http://www.w3.org/2000/svg" width="#{size}" height="#{size}" viewBox="0 0 #{total} #{total}" shape-rendering="crispEdges">) <>
      ~s(<rect x="0" y="0" width="#{total}" height="#{total}" fill="#{escape_attr(bg)}"/>) <>
      ~s(<path d="#{path}" fill="#{escape_attr(fg)}"/>) <>
      "</svg>"
  end

  def parse_color(input) when is_binary(input) do
    trimmed = String.trim(input)

    case Regex.run(~r/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i, trimmed) do
      [_, hex] when byte_size(hex) == 3 ->
        <<a, b, c>> = hex
        parse_hex6(<<a, a, b, b, c, c>>)

      [_, hex] ->
        parse_hex6(hex)

      _ ->
        raise ArgumentError,
              ~s|Unsupported color: #{input}. Use 3- or 6-digit hex (e.g. "#000" or "#ff0000").|
    end
  end

  defp parse_hex6(<<r::binary-size(2), g::binary-size(2), b::binary-size(2)>>) do
    {String.to_integer(r, 16), String.to_integer(g, 16), String.to_integer(b, 16)}
  end

  def render_png(matrix, opts \\ %{}) do
    size = field(opts, :size, 200)

    unless is_number(size) and size > 0 do
      raise ArgumentError, "size must be a positive finite number"
    end

    fg = parse_color(field(opts, :fgColor, "#000"))
    bg = parse_color(field(opts, :bgColor, "#fff"))
    {fr, fg_g, fb} = fg
    {br, bg_g, bb} = bg
    fg_px = <<fr, fg_g, fb>>
    bg_px = <<br, bg_g, bb>>

    total_modules = matrix.moduleCount + matrix.margin * 2
    module_size = max(1, floor(size / total_modules))
    drawn_size = module_size * total_modules
    final_size = max(trunc(size), drawn_size)
    padding = floor((final_size - drawn_size) / 2)
    margin = matrix.margin
    count = matrix.moduleCount
    is_dark = matrix.is_dark

    blank_row = <<0>> <> :binary.copy(bg_px, final_size)
    left_pad = :binary.copy(bg_px, padding + margin * module_size)
    right_pad_len = final_size - (padding + (margin + count) * module_size)
    right_pad = :binary.copy(bg_px, max(0, right_pad_len))
    fg_block = :binary.copy(fg_px, module_size)
    bg_block = :binary.copy(bg_px, module_size)

    top_rows = List.duplicate(blank_row, padding + margin * module_size)

    middle_rows =
      for row <- 0..(count - 1)//1 do
        cells =
          for col <- 0..(count - 1)//1 do
            if is_dark.(row, col), do: fg_block, else: bg_block
          end

        scanline = IO.iodata_to_binary([<<0>>, left_pad, cells, right_pad])
        List.duplicate(scanline, module_size)
      end

    bottom_count = final_size - (padding + (margin + count) * module_size)
    bottom_rows = List.duplicate(blank_row, max(0, bottom_count))

    filtered = IO.iodata_to_binary([top_rows, middle_rows, bottom_rows])
    z = :zlib.open()
    :ok = :zlib.deflateInit(z)
    idat = :zlib.deflate(z, filtered, :finish) |> IO.iodata_to_binary()
    :ok = :zlib.deflateEnd(z)
    :ok = :zlib.close(z)

    ihdr = <<final_size::32, final_size::32, 8, 2, 0, 0, 0>>

    IO.iodata_to_binary([
      @png_signature,
      encode_chunk("IHDR", ihdr),
      encode_chunk("IDAT", idat),
      encode_chunk("IEND", <<>>)
    ])
  end

  def generate_qr_code(value, opts \\ %{}) do
    format = field(opts, :format, "svg")
    size = field(opts, :size, 200)
    ec = field(opts, :errorCorrection, "M")
    margin = field(opts, :margin, 2)
    fg = field(opts, :fgColor, "#000")
    bg = field(opts, :bgColor, "#fff")

    matrix = build_matrix(value, ec, margin)
    render_opts = %{size: size, fgColor: fg, bgColor: bg}

    case format do
      "svg" ->
        render_svg(matrix, render_opts)

      "png" ->
        render_png(matrix, render_opts)

      "dataUrl" ->
        svg = render_svg(matrix, render_opts)
        "data:image/svg+xml;base64," <> Base.encode64(svg)

      other ->
        raise ArgumentError, "Unsupported format: #{other}. Expected 'svg' | 'png' | 'dataUrl'."
    end
  end

  def handle_request(req, handler_opts \\ %{}) do
    max_size = field(handler_opts, :maxSize, 1024)
    default_size = field(handler_opts, :defaultSize, 200)
    default_format = field(handler_opts, :defaultFormat, "png")
    validate = field(handler_opts, :validate, nil)

    raw_value = get_in(req, [:params, :value]) || get_in(req, ["params", "value"])
    value = decode_route_value(raw_value)

    cond do
      is_nil(value) ->
        %{status: 400, headers: %{}, json: %{"error" => "Missing path parameter `:value`."}}

      true ->
        case run_validate(validate, value) do
          {:error, msg} ->
            %{status: 400, headers: %{}, json: %{"error" => msg}}

          :ok ->
            query = field(req, :query, %{}) || %{}

            case parse_query(query, default_format, default_size, max_size) do
              {:error, msg} ->
                %{status: 400, headers: %{}, json: %{"error" => msg}}

              {:ok, opts} ->
                output = generate_qr_code(value, opts)

                case opts.format do
                  "png" ->
                    %{
                      status: 200,
                      headers: %{
                        "Content-Type" => @png_content_type,
                        "Content-Length" => Integer.to_string(byte_size(output))
                      },
                      buffer: output
                    }

                  "dataUrl" ->
                    %{
                      status: 200,
                      headers: %{"Content-Type" => "text/plain; charset=utf-8"},
                      text: output
                    }

                  "svg" ->
                    %{
                      status: 200,
                      headers: %{"Content-Type" => @svg_content_type},
                      text: output
                    }
                end
            end
        end
    end
  end

  defp decode_route_value(raw) when is_binary(raw) and byte_size(raw) > 0 do
    URI.decode(raw)
  rescue
    ArgumentError -> raw
  end

  defp decode_route_value(_), do: nil

  defp run_validate(nil, _value), do: :ok

  defp run_validate(fun, value) when is_function(fun, 1) do
    case fun.(value) do
      {:error, msg} when is_binary(msg) -> {:error, msg}
      _ -> :ok
    end
  rescue
    e -> {:error, Exception.message(e)}
  end

  defp first_string(nil), do: nil
  defp first_string([head | _]), do: to_string(head)
  defp first_string([]), do: nil
  defp first_string(v), do: to_string(v)

  defp parse_query(query, default_format, default_size, max_size) do
    format = first_string(query["format"] || query[:format]) || default_format

    with :ok <-
           if(format in ["svg", "png", "dataUrl"],
             do: :ok,
             else: {:error, ~s|format must be one of: svg, png, dataUrl (got "#{format}")|}
           ),
         {:ok, size} <-
           parse_size(first_string(query["size"] || query[:size]), default_size, max_size),
         {:ok, ec} <- parse_ec(first_string(query["errorCorrection"] || query[:errorCorrection])),
         {:ok, margin} <- parse_margin(first_string(query["margin"] || query[:margin])) do
      opts =
        %{format: format, size: size}
        |> maybe_put(:errorCorrection, ec)
        |> maybe_put(:margin, margin)
        |> maybe_put(:fgColor, first_string(query["fgColor"] || query[:fgColor]))
        |> maybe_put(:bgColor, first_string(query["bgColor"] || query[:bgColor]))

      {:ok, opts}
    end
  end

  defp parse_size(nil, default_size, _max_size), do: {:ok, default_size}

  defp parse_size(raw, _default_size, max_size) do
    case Float.parse(String.trim(raw)) do
      {n, ""} when n > 0 ->
        if n > max_size,
          do: {:error, "size must be ≤ #{max_size}"},
          else: {:ok, if(n == trunc(n), do: trunc(n), else: n)}

      _ ->
        {:error, "size must be a positive number"}
    end
  end

  defp parse_ec(nil), do: {:ok, nil}
  defp parse_ec(ec) when ec in ["L", "M", "Q", "H"], do: {:ok, ec}
  defp parse_ec(_), do: {:error, "errorCorrection must be one of: L, M, Q, H"}

  defp parse_margin(nil), do: {:ok, nil}

  defp parse_margin(raw) do
    case Float.parse(String.trim(raw)) do
      {n, ""} when n >= 0 -> {:ok, if(n == trunc(n), do: trunc(n), else: n)}
      _ -> {:error, "margin must be a non-negative number"}
    end
  end

  defp maybe_put(map, _k, nil), do: map
  defp maybe_put(map, k, v), do: Map.put(map, k, v)

  defp encode_chunk(type, data) do
    crc = :erlang.crc32([type, data])
    <<byte_size(data)::32, type::binary-size(4), data::binary, crc::32>>
  end

  defp escape_attr(value) do
    value
    |> String.replace("&", "&amp;")
    |> String.replace("\"", "&quot;")
    |> String.replace("<", "&lt;")
    |> String.replace(">", "&gt;")
  end

  defp field(map, key, default) when is_map(map) do
    case Map.fetch(map, key) do
      {:ok, v} when not is_nil(v) ->
        v

      _ ->
        case Map.fetch(map, Atom.to_string(key)) do
          {:ok, v} when not is_nil(v) -> v
          _ -> default
        end
    end
  end
end
