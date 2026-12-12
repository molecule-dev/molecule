defmodule Molecule.AiMedia.Helpers do
  @moduledoc false

  def strip_base_url(url) when is_binary(url) do
    url
    |> String.trim_trailing("/")
    |> String.replace_suffix("/v1", "")
    |> String.trim_trailing("/")
  end

  def sniff_image(<<0x89, 0x50, 0x4E, 0x47, _::binary>>), do: {"image/png", "png"}
  def sniff_image(<<0xFF, 0xD8, 0xFF, _::binary>>), do: {"image/jpeg", "jpg"}

  def sniff_image(<<"RIFF", _::binary-size(4), "WEBP", _::binary>>), do: {"image/webp", "webp"}
  def sniff_image(_), do: {"image/png", "png"}

  def decode_image_bytes(input) when is_binary(input) do
    cond do
      String.starts_with?(input, "data:") ->
        case String.split(input, ",", parts: 2) do
          [meta, b64] ->
            mime =
              meta
              |> String.trim_leading("data:")
              |> String.split(";")
              |> List.first()
              |> to_string()

            ext =
              case mime do
                "image/jpeg" -> "jpg"
                "image/webp" -> "webp"
                _ -> "png"
              end

            bytes =
              case Base.decode64(b64) do
                {:ok, bin} -> bin
                :error -> b64
              end

            {bytes, mime, ext}

          _ ->
            {mime, ext} = sniff_image(input)
            {input, mime, ext}
        end

      String.valid?(input) and Regex.match?(~r/\A[A-Za-z0-9+\/\r\n]+=*\z/, input) and
        rem(byte_size(String.replace(input, ~r/\s/, "")), 4) == 0 and byte_size(input) >= 16 ->
        case Base.decode64(String.replace(input, ~r/\s/, "")) do
          {:ok, bin} ->
            {mime, ext} = sniff_image(bin)
            {bin, mime, ext}

          :error ->
            {mime, ext} = sniff_image(input)
            {input, mime, ext}
        end

      true ->
        {mime, ext} = sniff_image(input)
        {input, mime, ext}
    end
  end

  def to_image_url(input) when is_binary(input) do
    cond do
      String.starts_with?(input, "http://") or String.starts_with?(input, "https://") or
        String.starts_with?(input, "mm_file:") or String.starts_with?(input, "data:") ->
        input

      true ->
        {bytes, mime, _ext} = decode_image_bytes(input)
        "data:#{mime};base64,#{Base.encode64(bytes)}"
    end
  end

  def encode_multipart(parts) when is_list(parts) do
    boundary =
      "----MoleculeBoundary" <> Base.encode16(:crypto.strong_rand_bytes(12), case: :lower)

    body =
      parts
      |> Enum.map(fn
        {:field, name, value} ->
          [
            "--",
            boundary,
            "\r\nContent-Disposition: form-data; name=\"",
            to_string(name),
            "\"\r\n\r\n",
            to_string(value),
            "\r\n"
          ]

        {:file, name, filename, mime, bytes} ->
          [
            "--",
            boundary,
            "\r\nContent-Disposition: form-data; name=\"",
            to_string(name),
            "\"; filename=\"",
            to_string(filename),
            "\"\r\nContent-Type: ",
            to_string(mime),
            "\r\n\r\n",
            bytes,
            "\r\n"
          ]
      end)
      |> Kernel.++(["--", boundary, "--\r\n"])
      |> IO.iodata_to_binary()

    {"multipart/form-data; boundary=#{boundary}", body}
  end

  def parse_retry_after(response, default_ms) do
    case List.first(Req.Response.get_header(response, "retry-after")) do
      v when v in [nil, ""] ->
        default_ms

      v ->
        case Integer.parse(String.trim(v)) do
          {secs, _} -> max(0, min(secs * 1000, 60_000))
          _ -> default_ms
        end
    end
  end

  def config_not_configured_error(env_var, feature) do
    "#{env_var} is not configured (required for #{feature})."
  end

  def pollable_job_id?(id) when is_binary(id) and id != "" do
    not String.contains?(id, ["?", "#"]) and
      id
      |> String.split("/")
      |> Enum.all?(fn seg ->
        seg != "" and not Regex.match?(~r/^(?:\.|%2e){1,2}$/i, seg)
      end)
  end

  def pollable_job_id?(_), do: false

  def unix_to_iso(ts) when is_integer(ts) do
    DateTime.from_unix!(ts) |> DateTime.to_iso8601()
  end

  def unix_to_iso(ts) when is_float(ts) do
    DateTime.from_unix!(trunc(ts)) |> DateTime.to_iso8601()
  end

  def unix_to_iso(ts) when is_binary(ts), do: ts
  def unix_to_iso(_), do: nil

  def nearest_ratio_size(size, candidates) when is_binary(size) do
    case Regex.run(~r/^(\d+)x(\d+)$/, size) do
      [_, ws, hs] ->
        w = String.to_integer(ws)
        h = String.to_integer(hs)

        if w > 0 and h > 0 do
          target = :math.log(w / h)

          candidates
          |> Enum.min_by(fn cand ->
            [_, cw, ch] = Regex.run(~r/^(\d+)x(\d+)$/, cand)
            abs(target - :math.log(String.to_integer(cw) / String.to_integer(ch)))
          end)
        else
          List.first(candidates)
        end

      _ ->
        size
    end
  end

  def req_send(req_opts) do
    try do
      {:ok, Req.request!(Molecule.Services.connection(req_opts))}
    rescue
      e -> {:error, Exception.message(e)}
    end
  end
end

defmodule Molecule.AiImageGeneration.Minimax do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-image-generation-minimax`.
  """
  @behaviour Molecule.AiImageGeneration
  alias Molecule.AiMedia.Helpers

  @default_base_url "https://api.minimax.io"
  @default_model "MiniMax-H3-Image"
  @models ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"]
  @max_reference_images 16
  @default_timeout_ms 610_000

  defmodule Error do
    defexception [:message, :status, :code, :cause]
  end

  def name, do: "minimax"
  def default_base_url, do: @default_base_url
  def default_model, do: @default_model
  def models, do: @models
  def max_reference_images, do: @max_reference_images
  def default_timeout_ms, do: @default_timeout_ms

  @impl true
  def generate(opts, params) do
    cfg = resolve_config(opts)
    model = validate_model!(params["model"] || cfg.default_model)
    n = validate_n!(Map.get(params, "n", 1))
    size = validate_size!(params["size"])

    body =
      %{"model" => model, "prompt" => params["prompt"], "n" => n}
      |> then(&if(size, do: Map.put(&1, "size", size), else: &1))
      |> then(
        &if(params["responseFormat"] == "base64",
          do: Map.put(&1, "response_format", "b64_json"),
          else: &1
        )
      )
      |> then(
        &if(cfg.disable_prompt_enhanced,
          do: Map.put(&1, "disable_prompt_enhanced", true),
          else: &1
        )
      )

    post_images(cfg, "/v1/images/generations", body, model, opts)
  end

  @impl true
  def edit(opts, params) do
    cfg = resolve_config(opts)
    model = validate_model!(params["model"] || cfg.default_model)
    n = validate_n!(Map.get(params, "n", 1))
    size = validate_size!(params["size"])

    if not is_nil(params["mask"]) do
      raise Error,
        message:
          "MiniMax H3-Image has no masked editing — the edits API rejects a mask with HTTP 400. Describe the edit in the prompt instead.",
        status: 400
    end

    refs =
      [params["image"] | params["images"] || []]
      |> Enum.reject(&is_nil/1)

    if length(refs) > @max_reference_images do
      raise Error,
        message:
          "MiniMax H3-Image accepts at most #{@max_reference_images} reference images per edit; got #{length(refs)} (image + images).",
        status: 400
    end

    body =
      %{
        "model" => model,
        "prompt" => params["prompt"],
        "n" => n,
        "images" => Enum.map(refs, &%{"image_url" => Helpers.to_image_url(&1)})
      }
      |> then(&if(size, do: Map.put(&1, "size", size), else: &1))
      |> then(
        &if(params["responseFormat"] == "base64",
          do: Map.put(&1, "response_format", "b64_json"),
          else: &1
        )
      )
      |> then(
        &if(cfg.disable_prompt_enhanced,
          do: Map.put(&1, "disable_prompt_enhanced", true),
          else: &1
        )
      )

    post_images(cfg, "/v1/images/edits", body, model, opts)
  end

  defp resolve_config(opts) do
    api_key = opts[:api_key] || System.get_env("MINIMAX_API_KEY")

    if api_key in [nil, ""] do
      raise Helpers.config_not_configured_error("MINIMAX_API_KEY", "MiniMax image generation")
    end

    base_url =
      (opts[:base_url] || System.get_env("MINIMAX_BASE_URL") || @default_base_url)
      |> Helpers.strip_base_url()

    %{
      api_key: api_key,
      base_url: base_url,
      default_model:
        opts[:default_model] || System.get_env("MINIMAX_IMAGE_MODEL") || @default_model,
      disable_prompt_enhanced: opts[:disable_prompt_enhanced] == true,
      timeout_ms: opts[:timeout_ms] || @default_timeout_ms
    }
  end

  defp validate_model!(model) do
    if model in @models do
      model
    else
      raise Error,
        message: ~s|"model" must be one of: #{Enum.join(@models, ", ")} (got "#{model}").|,
        status: 400
    end
  end

  defp validate_n!(n) when is_integer(n) and n >= 1 and n <= 10, do: n

  defp validate_n!(n) do
    raise Error,
      message: ~s|"n" must be an integer between 1 and 10 (got #{inspect(n)}).|,
      status: 400
  end

  defp validate_size!(nil), do: nil
  defp validate_size!("auto"), do: nil

  defp validate_size!(size) when is_binary(size) do
    if Regex.match?(~r/^\d+x\d+$/, size) do
      size
    else
      raise Error,
        message: ~s|"size" must be a "WIDTHxHEIGHT" string or "auto" (got "#{size}").|,
        status: 400
    end
  end

  defp validate_size!(size) do
    raise Error,
      message: ~s|"size" must be a "WIDTHxHEIGHT" string or "auto" (got "#{inspect(size)}").|,
      status: 400
  end

  defp post_images(cfg, path, body, model, opts) do
    url = cfg.base_url <> path

    req_opts =
      [
        method: :post,
        url: url,
        headers: [
          {"content-type", "application/json"},
          {"authorization", "Bearer #{cfg.api_key}"}
        ],
        body: Jason.encode!(body),
        redirect: false,
        retry: false,
        receive_timeout: cfg.timeout_ms,
        decode_body: false
      ] ++ Keyword.take(opts, [:plug])

    case Helpers.req_send(req_opts) do
      {:error, reason} ->
        raise Error, message: "MiniMax request to #{url} failed: #{reason}", status: 0

      {:ok, resp} when resp.status in 200..299 ->
        raw = to_string(resp.body)

        case Jason.decode(raw) do
          {:ok, %{"data" => items}} when is_list(items) ->
            {images, failures} =
              Enum.reduce(items, {[], []}, fn item, {imgs, fails} ->
                if is_map(item["error"]) do
                  {imgs, fails ++ [item["error"]]}
                else
                  img =
                    %{}
                    |> then(&if(item["url"], do: Map.put(&1, "url", item["url"]), else: &1))
                    |> then(
                      &if(item["b64_json"], do: Map.put(&1, "base64", item["b64_json"]), else: &1)
                    )
                    |> then(
                      &if(item["revised_prompt"],
                        do: Map.put(&1, "revisedPrompt", item["revised_prompt"]),
                        else: &1
                      )
                    )

                  {imgs ++ [img], fails}
                end
              end)

            if images == [] do
              detail =
                failures
                |> Enum.map(&(&1["message"] || &1["code"]))
                |> Enum.reject(&is_nil/1)
                |> Enum.join("; ")

              detail = if detail == "", do: "data[] was empty", else: detail

              raise Error,
                message:
                  "MiniMax Images API returned #{length(failures)} failed image(s) and no successes: #{detail}.",
                status: 502,
                code: List.first(failures) && List.first(failures)["code"]
            end

            %{"images" => images, "model" => model}

          {:ok, _} ->
            raise Error,
              message:
                "MiniMax Images API returned 0 failed image(s) and no successes: data[] was empty.",
              status: 502

          {:error, reason} ->
            raise Error,
              message:
                "MiniMax Images API error (502): 2xx response with a non-JSON body (HTTP #{resp.status}): #{inspect(reason)}",
              status: 502
        end

      {:ok, resp} ->
        raw = to_string(resp.body)

        {detail, code} =
          case Jason.decode(raw) do
            {:ok, %{"error" => err}} when is_map(err) ->
              {err["message"] || "HTTP #{resp.status}", err["code"] || err["type"]}

            _ ->
              d = if String.length(raw) in 1..299, do: raw, else: "HTTP #{resp.status}"
              {d, nil}
          end

        raise Error,
          message: "MiniMax Images API error (#{resp.status}): #{detail}",
          status: resp.status,
          code: code
    end
  end
end

defmodule Molecule.AiImageGeneration.OpenAI do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-image-generation-openai`.
  """
  @behaviour Molecule.AiImageGeneration
  alias Molecule.AiMedia.Helpers

  @default_base_url "https://api.openai.com"
  @default_model "gpt-image-1"
  @default_size "1024x1024"
  @max_retries 3

  def name, do: "openai"

  def normalize_size(size, model) when is_binary(size) and is_binary(model) do
    cond do
      String.starts_with?(model, "gpt-image") ->
        if size in ["1024x1024", "1024x1536", "1536x1024", "auto"] do
          size
        else
          snap_aspect(size, "1536x1024", "1024x1536", "1024x1024")
        end

      String.starts_with?(model, "dall-e-3") ->
        if size in ["1024x1024", "1024x1792", "1792x1024"] do
          size
        else
          snap_aspect(size, "1792x1024", "1024x1792", "1024x1024")
        end

      true ->
        size
    end
  end

  defp snap_aspect(size, landscape, portrait, square) do
    case Regex.run(~r/^(\d+)x(\d+)$/, size) do
      [_, ws, hs] ->
        w = String.to_integer(ws)
        h = String.to_integer(hs)

        cond do
          w > h -> landscape
          h > w -> portrait
          true -> square
        end

      _ ->
        square
    end
  end

  @impl true
  def generate(opts, params) do
    api_key = opts[:api_key] || System.get_env("OPENAI_API_KEY") || ""

    base_url =
      Helpers.strip_base_url(
        opts[:base_url] || System.get_env("OPENAI_BASE_URL") || @default_base_url
      )

    model = params["model"] || opts[:default_model] || @default_model
    size = normalize_size(params["size"] || opts[:default_size] || @default_size, model)
    quality = params["quality"] || opts[:default_quality]

    format_fields =
      cond do
        String.starts_with?(model, "gpt-image") -> %{"output_format" => "png"}
        params["responseFormat"] == "base64" -> %{"response_format" => "b64_json"}
        true -> %{}
      end

    body =
      %{
        "model" => model,
        "prompt" => params["prompt"],
        "n" => params["n"] || 1,
        "size" => size
      }
      |> Map.merge(format_fields)
      |> then(&if(quality, do: Map.put(&1, "quality", quality), else: &1))

    resp =
      request_with_retry(
        opts,
        [
          method: :post,
          url: base_url <> "/v1/images/generations",
          headers: [
            {"content-type", "application/json"},
            {"authorization", "Bearer #{api_key}"}
          ],
          body: Jason.encode!(body)
        ],
        0
      )

    normalize_response(resp, model)
  end

  @impl true
  def edit(opts, params) do
    api_key = opts[:api_key] || System.get_env("OPENAI_API_KEY") || ""

    base_url =
      Helpers.strip_base_url(
        opts[:base_url] || System.get_env("OPENAI_BASE_URL") || @default_base_url
      )

    model = params["model"] || opts[:default_model] || @default_model
    {img_bytes, _mime, _ext} = Helpers.decode_image_bytes(params["image"])

    parts =
      [
        {:field, "model", model},
        {:field, "prompt", params["prompt"]},
        {:file, "image", "image.png", "image/png", img_bytes}
      ]
      |> then(&if(params["n"], do: &1 ++ [{:field, "n", params["n"]}], else: &1))
      |> then(&if(params["size"], do: &1 ++ [{:field, "size", params["size"]}], else: &1))
      |> then(fn p ->
        if params["mask"] do
          {mask_bytes, _, _} = Helpers.decode_image_bytes(params["mask"])
          p ++ [{:file, "mask", "mask.png", "image/png", mask_bytes}]
        else
          p
        end
      end)

    {ct, body} = Helpers.encode_multipart(parts)

    resp =
      request_with_retry(
        opts,
        [
          method: :post,
          url: base_url <> "/v1/images/edits",
          headers: [
            {"content-type", ct},
            {"authorization", "Bearer #{api_key}"}
          ],
          body: body
        ],
        0
      )

    normalize_response(resp, model)
  end

  defp request_with_retry(opts, base_args, attempt) do
    args =
      base_args ++
        [redirect: false, retry: false, receive_timeout: 120_000, decode_body: false] ++
        Keyword.take(opts, [:plug])

    resp = Req.request!(Molecule.Services.connection(args))

    cond do
      resp.status in [429, 503, 529] and attempt < @max_retries ->
        ms =
          Helpers.parse_retry_after(
            resp,
            min(1000 * Integer.pow(2, attempt), 30_000)
          )

        if opts[:sleep_fn], do: opts[:sleep_fn].(ms), else: Process.sleep(ms)
        request_with_retry(opts, base_args, attempt + 1)

      resp.status in 200..299 ->
        resp

      true ->
        raw = to_string(resp.body)

        detail =
          case Jason.decode(raw) do
            {:ok, %{"error" => %{"message" => m}}} when is_binary(m) and m != "" -> m
            _ -> if String.length(raw) in 1..199, do: raw, else: "HTTP #{resp.status}"
          end

        raise "OpenAI Images API error: #{detail}"
    end
  end

  defp normalize_response(resp, model) do
    data = Jason.decode!(to_string(resp.body))

    images =
      Enum.map(data["data"] || [], fn item ->
        %{}
        |> then(&if(item["url"], do: Map.put(&1, "url", item["url"]), else: &1))
        |> then(&if(item["b64_json"], do: Map.put(&1, "base64", item["b64_json"]), else: &1))
        |> then(
          &if(item["revised_prompt"],
            do: Map.put(&1, "revisedPrompt", item["revised_prompt"]),
            else: &1
          )
        )
      end)

    %{"images" => images, "model" => model}
  end
end

defmodule Molecule.AiImageGeneration.Stability do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-image-generation-stability`.
  """
  @behaviour Molecule.AiImageGeneration
  alias Molecule.AiMedia.Helpers

  @default_base_url "https://api.stability.ai"
  @default_model "sd3.5-large"
  @sd3_models MapSet.new([
                "sd3.5-large",
                "sd3.5-large-turbo",
                "sd3.5-medium",
                "sd3-large",
                "sd3-large-turbo",
                "sd3-medium"
              ])
  @aspect_ratios [
    {"1:1", 1.0},
    {"16:9", 16 / 9},
    {"9:16", 9 / 16},
    {"21:9", 21 / 9},
    {"9:21", 9 / 21},
    {"2:3", 2 / 3},
    {"3:2", 3 / 2},
    {"4:5", 4 / 5},
    {"5:4", 5 / 4}
  ]

  def name, do: "stability"

  def create_provider(opts \\ []) do
    api_key = opts[:api_key] || System.get_env("STABILITY_API_KEY")

    if api_key in [nil, ""] do
      raise "Stability AI API key is required. Set STABILITY_API_KEY or pass apiKey in config."
    end

    opts
    |> Keyword.put(:api_key, api_key)
    |> Keyword.put_new(:base_url, System.get_env("STABILITY_BASE_URL") || @default_base_url)
    |> Keyword.put_new(:default_model, @default_model)
    |> Keyword.put_new(:max_retries, 3)
  end

  def snap_aspect_ratio(width, height)
      when is_number(width) and is_number(height) and height > 0 do
    ratio = width / height
    {label, _} = Enum.min_by(@aspect_ratios, fn {_, r} -> abs(ratio - r) end)
    label
  end

  @impl true
  def generate(opts, params) do
    generate_image(opts, params)
  end

  @impl true
  def generate_image(opts, params) do
    cfg = create_provider(opts)
    model = params["model"] || cfg[:default_model] || @default_model
    count = params["count"] || params["n"] || 1
    out_fmt = params["outputFormat"] || "png"

    {path, is_sd3} =
      cond do
        model == "core" -> {"/v2beta/stable-image/generate/core", false}
        model == "ultra" -> {"/v2beta/stable-image/generate/ultra", false}
        MapSet.member?(@sd3_models, model) -> {"/v2beta/stable-image/generate/sd3", true}
        true -> {"/v2beta/stable-image/generate/sd3", false}
      end

    images =
      for i <- 0..(count - 1) do
        parts =
          [{:field, "prompt", params["prompt"]}, {:field, "output_format", out_fmt}]
          |> maybe_field("negative_prompt", params["negativePrompt"])
          |> then(&if(is_sd3, do: &1 ++ [{:field, "model", model}], else: &1))
          |> maybe_aspect_or_dims(params, model in ["core", "ultra"])
          |> maybe_field("seed", if(params["seed"], do: params["seed"] + i, else: nil))
          |> maybe_field("cfg_scale", params["guidanceScale"])
          |> then(&if(is_sd3, do: maybe_field(&1, "steps", params["steps"]), else: &1))
          |> then(
            &if(not is_sd3,
              do: maybe_field(&1, "style_preset", params["stylePreset"]),
              else: &1
            )
          )

        post_stability(cfg, path, parts, out_fmt)
      end

    %{"images" => images, "model" => model}
  end

  @impl true
  def image_to_image(opts, params) do
    cfg = create_provider(opts)
    model = params["model"] || cfg[:default_model] || @default_model
    is_sd3 = MapSet.member?(@sd3_models, model)
    count = params["count"] || 1
    out_fmt = params["outputFormat"] || "png"
    {img_bytes, _, _} = Helpers.decode_image_bytes(params["image"])

    images =
      for i <- 0..(count - 1) do
        parts =
          [
            {:field, "prompt", params["prompt"]},
            {:field, "mode", "image-to-image"},
            {:file, "image", "image.png", "image/png", img_bytes},
            {:field, "output_format", out_fmt}
          ]
          |> then(&if(is_sd3, do: &1 ++ [{:field, "model", model}], else: &1))
          |> maybe_field("strength", params["strength"])
          |> maybe_field("negative_prompt", params["negativePrompt"])
          |> maybe_field("seed", if(params["seed"], do: params["seed"] + i, else: nil))

        post_stability(cfg, "/v2beta/stable-image/generate/sd3", parts, out_fmt)
      end

    %{"images" => images, "model" => model}
  end

  @impl true
  def upscale(opts, params) do
    cfg = create_provider(opts)
    out_fmt = params["outputFormat"] || "png"
    {img_bytes, _, _} = Helpers.decode_image_bytes(params["image"])

    parts =
      [
        {:file, "image", "image.png", "image/png", img_bytes},
        {:field, "output_format", out_fmt}
      ]
      |> maybe_field("prompt", params["prompt"])
      |> maybe_field("width", params["width"])
      |> maybe_field("height", params["height"])

    image = post_stability(cfg, "/v2beta/stable-image/upscale/conservative", parts, out_fmt)
    %{"images" => [image], "model" => "upscale-conservative"}
  end

  defp maybe_aspect_or_dims(parts, params, core_or_ultra?) do
    cond do
      params["aspectRatio"] ->
        parts ++ [{:field, "aspect_ratio", params["aspectRatio"]}]

      core_or_ultra? and is_number(params["width"]) and is_number(params["height"]) ->
        parts ++ [{:field, "aspect_ratio", snap_aspect_ratio(params["width"], params["height"])}]

      true ->
        parts
        |> maybe_field("width", params["width"])
        |> maybe_field("height", params["height"])
    end
  end

  defp maybe_field(parts, _name, nil), do: parts
  defp maybe_field(parts, name, value), do: parts ++ [{:field, name, value}]

  defp post_stability(cfg, path, parts, out_fmt, attempt \\ 1) do
    {ct, body} = Helpers.encode_multipart(parts)
    base = String.trim_trailing(cfg[:base_url], "/")
    max_retries = cfg[:max_retries] || 3

    args =
      [
        method: :post,
        url: base <> path,
        headers: [
          {"content-type", ct},
          {"authorization", "Bearer #{cfg[:api_key]}"},
          {"accept", "application/json"}
        ],
        body: body,
        redirect: false,
        retry: false,
        receive_timeout: 120_000,
        decode_body: false
      ] ++ Keyword.take(cfg, [:plug])

    resp = Req.request!(Molecule.Services.connection(args))

    cond do
      resp.status in [429, 500, 502, 503, 529] and attempt <= max_retries ->
        ms =
          Helpers.parse_retry_after(
            resp,
            min(1000 * Integer.pow(2, attempt - 1), 30_000)
          )

        if cfg[:sleep_fn], do: cfg[:sleep_fn].(ms), else: Process.sleep(ms)
        post_stability(cfg, path, parts, out_fmt, attempt + 1)

      resp.status in 200..299 ->
        resp_ct = List.first(Req.Response.get_header(resp, "content-type")) || ""

        cond do
          String.contains?(resp_ct, "application/json") ->
            case Jason.decode(to_string(resp.body)) do
              {:ok, %{"image" => b64} = data} when is_binary(b64) ->
                %{
                  "data" => Base.decode64!(b64),
                  "mimeType" => "image/#{out_fmt}",
                  "base64" => b64
                }
                |> then(&if(data["seed"], do: Map.put(&1, "seed", data["seed"]), else: &1))

              _ ->
                raise "Stability AI returned an unexpected response format."
            end

          String.starts_with?(resp_ct, "image/") ->
            seed =
              case List.first(Req.Response.get_header(resp, "x-seed")) do
                s when is_binary(s) ->
                  case Integer.parse(s) do
                    {n, _} -> n
                    _ -> nil
                  end

                _ ->
                  nil
              end

            %{
              "data" => resp.body,
              "mimeType" => resp_ct
            }
            |> then(&if(seed, do: Map.put(&1, "seed", seed), else: &1))

          true ->
            raise "Stability AI returned an unexpected response format."
        end

      true ->
        raw = to_string(resp.body)

        detail =
          case Jason.decode(raw) do
            {:ok, %{"message" => m}} when is_binary(m) -> m
            {:ok, %{"name" => n}} when is_binary(n) -> n
            _ -> if raw != "", do: raw, else: "HTTP #{resp.status}"
          end

        raise "Stability AI API error (#{resp.status}): #{detail}"
    end
  end
end

defmodule Molecule.AiImageGeneration.VllmOmni do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-image-generation-vllm-omni`.
  """
  @behaviour Molecule.AiImageGeneration
  alias Molecule.AiMedia.Helpers

  @default_timeout_ms 300_000
  @qwen_model "Qwen/Qwen-Image-2.1"
  @qwen_sizes ~w(2048x2048 2400x1792 1792x2400 2528x1696 1696x2528 2752x1536 1536x2752)
  @qwen_max_refs 10

  @minimax_model "MiniMaxAI/MiniMax-H3-Image"
  @minimax_sizes ~w(4096x4096 4736x3552 3552x4736 5024x3360 3360x5024 5472x3072 3072x5472 6272x2688)
  @minimax_max_refs 16
  @minimax_steps 6
  @minimax_guidance 1
  @minimax_default_size "4096x4096"

  defmodule Error do
    defexception [:message, :status, :code, :cause]
  end

  def name, do: "vllm-omni"
  def default_timeout_ms, do: @default_timeout_ms
  def qwen_model, do: @qwen_model
  def qwen_sizes, do: @qwen_sizes
  def minimax_model, do: @minimax_model
  def minimax_sizes, do: @minimax_sizes

  def qwen_image_2_1?(model) when is_binary(model), do: Regex.match?(~r/qwen-image-2\.1$/i, model)
  def qwen_image_2_1?(_), do: false

  def minimax_h3_image?(model) when is_binary(model),
    do: Regex.match?(~r/minimax-h3-image/i, model)

  def minimax_h3_image?(_), do: false

  def nearest_qwen_image_2_1_size(size), do: Helpers.nearest_ratio_size(size, @qwen_sizes)
  def nearest_minimax_h3_image_size(size), do: Helpers.nearest_ratio_size(size, @minimax_sizes)

  def transparent_prompt(desc) when is_binary(desc) do
    cleaned = desc |> String.trim() |> String.trim_trailing(".")

    "This is an RGBA image with transparency. #{cleaned}. The image has alpha channel and the background is transparent."
  end

  @impl true
  def generate(opts, params) do
    cfg = resolve_config(opts)
    model = params["model"] || cfg.default_model
    size = resolve_size(params["size"], model)

    body =
      %{
        "model" => model,
        "prompt" => params["prompt"],
        "n" => params["n"] || 1,
        "response_format" => "b64_json"
      }
      |> then(&if(size, do: Map.put(&1, "size", size), else: &1))

    post_json(cfg, "/v1/images/generations", body, model, opts)
  end

  @impl true
  def generate_image(opts, params) do
    cfg = resolve_config(opts)
    model = params["model"] || cfg.default_model
    validate_minimax_rules!(model, params)

    raw_size =
      params["size"] ||
        if(params["width"] && params["height"],
          do: "#{params["width"]}x#{params["height"]}",
          else: nil
        )

    size = resolve_size(raw_size, model)
    is_h3 = minimax_h3_image?(model)

    body =
      %{
        "model" => model,
        "prompt" => params["prompt"],
        "n" => params["count"] || params["n"] || 1,
        "response_format" => "b64_json"
      }
      |> then(&if(size, do: Map.put(&1, "size", size), else: &1))
      |> then(
        &if(not is_h3 and params["negativePrompt"],
          do: Map.put(&1, "negative_prompt", params["negativePrompt"]),
          else: &1
        )
      )
      |> then(
        &if(not is_h3 and params["steps"],
          do: Map.put(&1, "num_inference_steps", params["steps"]),
          else: &1
        )
      )
      |> then(
        &if(not is_h3 and params["guidanceScale"],
          do: Map.put(&1, "true_cfg_scale", params["guidanceScale"]),
          else: &1
        )
      )
      |> then(&if(params["seed"], do: Map.put(&1, "seed", params["seed"]), else: &1))

    post_json(cfg, "/v1/images/generations", body, model, opts)
  end

  @impl true
  def edit(opts, params) do
    cfg = resolve_config(opts)
    model = params["model"] || cfg.default_model

    if minimax_h3_image?(model) and not is_nil(params["mask"]) do
      raise "#{model} has no masked editing — its edits API has no mask field. Describe the edit in the prompt and pass reference images instead."
    end

    refs = [params["image"] | params["images"] || []] |> Enum.reject(&is_nil/1)

    cap =
      cond do
        qwen_image_2_1?(model) -> @qwen_max_refs
        minimax_h3_image?(model) -> @minimax_max_refs
        true -> nil
      end

    if cap && length(refs) > cap do
      raise "#{model} accepts at most #{cap} reference images per edit; got #{length(refs)} (image + images)."
    end

    size = resolve_size(params["size"], model)

    image_parts =
      refs
      |> Enum.with_index()
      |> Enum.map(fn {ref, idx} ->
        {bytes, mime, ext} = Helpers.decode_image_bytes(ref)
        {:file, "image", "image-#{idx}.#{ext}", mime, bytes}
      end)

    parts =
      [
        {:field, "model", model},
        {:field, "prompt", params["prompt"]},
        {:field, "response_format", "b64_json"}
      ] ++
        if(params["n"], do: [{:field, "n", params["n"]}], else: []) ++
        if(size, do: [{:field, "size", size}], else: []) ++
        image_parts ++
        if params["mask"] do
          {mbytes, mmime, mext} = Helpers.decode_image_bytes(params["mask"])
          [{:file, "mask_image", "mask.#{mext}", mmime, mbytes}]
        else
          []
        end

    post_multipart(cfg, "/v1/images/edits", parts, model, opts)
  end

  @impl true
  def image_to_image(opts, params) do
    cfg = resolve_config(opts)
    model = params["model"] || cfg.default_model
    validate_minimax_rules!(model, params)
    is_h3 = minimax_h3_image?(model)

    raw_size =
      params["size"] ||
        if(params["width"] && params["height"],
          do: "#{params["width"]}x#{params["height"]}",
          else: nil
        )

    size = resolve_size(raw_size, model)
    {bytes, mime, ext} = Helpers.decode_image_bytes(params["image"])

    parts =
      [
        {:field, "model", model},
        {:field, "prompt", params["prompt"]},
        {:field, "response_format", "b64_json"},
        {:file, "image", "image-0.#{ext}", mime, bytes}
      ] ++
        if(params["count"] || params["n"],
          do: [{:field, "n", params["count"] || params["n"]}],
          else: []
        ) ++
        if(size, do: [{:field, "size", size}], else: []) ++
        if(not is_h3 and params["outputFormat"],
          do: [{:field, "output_format", params["outputFormat"]}],
          else: []
        ) ++
        if(not is_h3 and params["negativePrompt"],
          do: [{:field, "negative_prompt", params["negativePrompt"]}],
          else: []
        ) ++
        if(not is_h3 and params["steps"],
          do: [{:field, "num_inference_steps", params["steps"]}],
          else: []
        ) ++
        if(not is_h3 and params["guidanceScale"],
          do: [{:field, "guidance_scale", params["guidanceScale"]}],
          else: []
        ) ++
        if(params["seed"], do: [{:field, "seed", params["seed"]}], else: [])

    post_multipart(cfg, "/v1/images/edits", parts, model, opts)
  end

  defp resolve_config(opts) do
    base = opts[:base_url] || System.get_env("VLLM_OMNI_BASE_URL")

    if base in [nil, ""] do
      raise Helpers.config_not_configured_error(
              "VLLM_OMNI_BASE_URL",
              "vLLM-Omni image generation"
            )
    end

    %{
      base_url: Helpers.strip_base_url(base),
      api_key: opts[:api_key] || System.get_env("VLLM_OMNI_API_KEY"),
      default_model: opts[:default_model] || System.get_env("VLLM_OMNI_MODEL") || @qwen_model,
      timeout_ms: opts[:timeout_ms] || @default_timeout_ms
    }
  end

  defp resolve_size(nil, model) do
    if minimax_h3_image?(model), do: @minimax_default_size, else: nil
  end

  defp resolve_size(size, model) do
    cond do
      qwen_image_2_1?(model) -> nearest_qwen_image_2_1_size(size)
      minimax_h3_image?(model) -> nearest_minimax_h3_image_size(size)
      true -> size
    end
  end

  defp validate_minimax_rules!(model, params) do
    if minimax_h3_image?(model) do
      if not is_nil(params["steps"]) and params["steps"] != @minimax_steps do
        raise "#{model} accepts 6 inference steps or none (it is distilled to 6 NFEs) — got #{params["steps"]}."
      end

      if not is_nil(params["guidanceScale"]) and params["guidanceScale"] != @minimax_guidance do
        raise "#{model} accepts a guidance scale of 1 or none (no classifier-free guidance) — got #{params["guidanceScale"]}."
      end

      if not is_nil(params["negativePrompt"]) do
        raise "#{model} has no negative-prompt support — the server rejects the field."
      end

      if not is_nil(params["outputFormat"]) and params["outputFormat"] != "png" do
        raise "#{model} always returns PNG — output_format is not supported."
      end
    end
  end

  defp post_json(cfg, path, body, model, opts) do
    headers =
      [{"content-type", "application/json"}] ++
        if(cfg.api_key not in [nil, ""],
          do: [{"authorization", "Bearer #{cfg.api_key}"}],
          else: []
        )

    do_request(cfg, path, headers, Jason.encode!(body), model, opts)
  end

  defp post_multipart(cfg, path, parts, model, opts) do
    {ct, body} = Helpers.encode_multipart(parts)

    headers =
      [{"content-type", ct}] ++
        if(cfg.api_key not in [nil, ""],
          do: [{"authorization", "Bearer #{cfg.api_key}"}],
          else: []
        )

    do_request(cfg, path, headers, body, model, opts)
  end

  defp do_request(cfg, path, headers, body, model, opts) do
    url = cfg.base_url <> path

    req_opts =
      [
        method: :post,
        url: url,
        headers: headers,
        body: body,
        redirect: false,
        retry: false,
        receive_timeout: cfg.timeout_ms,
        decode_body: false
      ] ++ Keyword.take(opts, [:plug])

    case Helpers.req_send(req_opts) do
      {:error, reason} ->
        raise Error, message: "vLLM-Omni request to #{url} failed: #{reason}", status: 0

      {:ok, resp} when resp.status in 200..299 ->
        data = Jason.decode!(to_string(resp.body))

        images =
          Enum.map(data["data"] || [], fn item ->
            %{}
            |> then(&if(item["url"], do: Map.put(&1, "url", item["url"]), else: &1))
            |> then(fn m ->
              if item["b64_json"] do
                mime =
                  case Base.decode64(item["b64_json"]) do
                    {:ok, bin} -> elem(Helpers.sniff_image(bin), 0)
                    _ -> "image/png"
                  end

                m |> Map.put("base64", item["b64_json"]) |> Map.put("mimeType", mime)
              else
                m
              end
            end)
            |> then(
              &if(item["revised_prompt"],
                do: Map.put(&1, "revisedPrompt", item["revised_prompt"]),
                else: &1
              )
            )
          end)

        %{"images" => images, "model" => model}

      {:ok, resp} ->
        raw = to_string(resp.body)

        {detail, code} =
          case Jason.decode(raw) do
            {:ok, parsed} when is_map(parsed) ->
              err = parsed["error"]

              msg =
                cond do
                  is_map(err) and is_binary(err["message"]) -> err["message"]
                  is_binary(parsed["message"]) -> parsed["message"]
                  is_binary(parsed["detail"]) -> parsed["detail"]
                  true -> "HTTP #{resp.status}"
                end

              c = if is_map(err), do: err["code"] || err["type"], else: nil
              {msg, c}

            _ ->
              {if(raw != "", do: raw, else: "HTTP #{resp.status}"), nil}
          end

        raise Error,
          message: "vLLM-Omni Images API error (#{resp.status}): #{detail}",
          status: resp.status,
          code: code
    end
  end
end
