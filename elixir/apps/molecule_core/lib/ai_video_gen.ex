defmodule Molecule.AiVideoGeneration.Kandinsky do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-video-generation-kandinsky`.
  """
  @behaviour Molecule.AiVideoGeneration
  alias Molecule.AiMedia.Helpers

  @default_timeout_ms 300_000
  @default_model "kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers"
  @default_size "864x480"
  @default_fps 24
  @distill_steps 10
  @distill_guidance_scale 1.0
  @dimension_multiple 16
  @valid_code_regex ~r/^[a-zA-Z0-9_.:-]{1,50}$/

  defmodule Error do
    defexception [:message, :status, :code, :cause]
  end

  def name, do: "kandinsky"
  def default_timeout_ms, do: @default_timeout_ms
  def default_model, do: @default_model
  def default_size, do: @default_size
  def default_fps, do: @default_fps
  def distill_steps, do: @distill_steps
  def distill_guidance_scale, do: @distill_guidance_scale
  def dimension_multiple, do: @dimension_multiple

  def distilled?(model) when is_binary(model), do: Regex.match?(~r/-distill/i, model)
  def distilled?(_), do: false

  def kandinsky_dimension(v) when is_number(v) do
    max(@dimension_multiple, round(v / @dimension_multiple) * @dimension_multiple)
  end

  def frames_for_duration(duration_seconds, fps \\ @default_fps)
      when is_number(duration_seconds) and is_number(fps) do
    prod = duration_seconds * fps

    if prod <= 0 or prod > 1_000_000 do
      raise Error,
        message:
          "Kandinsky clips need a finite frame count (got duration=#{duration_seconds}, fps=#{fps}).",
        status: 400
    end

    target = max(1, round(prod))
    1 + 4 * max(0, round((target - 1) / 4))
  end

  @impl true
  def generate(opts, params) do
    cfg = resolve_config(opts)
    model = params["model"] || cfg.default_model

    Enum.each(
      ["durationSeconds", "fps", "seed", "steps", "guidanceScale", "width", "height"],
      fn field ->
        val = params[field]

        if not is_nil(val) and not is_number(val) do
          raise Error,
            message: ~s|"#{field}" must be a finite number (got #{inspect(val)}).|,
            status: 400
        end
      end
    )

    is_distill = distilled?(model)

    if is_distill and not is_nil(params["guidanceScale"]) and params["guidanceScale"] != 1 do
      raise Error, message: "Kandinsky distilled models require guidanceScale 1.", status: 400
    end

    size =
      cond do
        is_binary(params["resolution"]) ->
          params["resolution"]

        not is_nil(params["width"]) or not is_nil(params["height"]) ->
          w = kandinsky_dimension(params["width"] || 864)
          h = kandinsky_dimension(params["height"] || 480)
          "#{w}x#{h}"

        true ->
          @default_size
      end

    steps =
      cond do
        not is_nil(params["steps"]) -> params["steps"]
        is_distill -> @distill_steps
        true -> nil
      end

    guidance =
      cond do
        not is_nil(params["guidanceScale"]) -> params["guidanceScale"]
        is_distill -> @distill_guidance_scale
        true -> nil
      end

    fps = params["fps"]

    num_frames =
      if not is_nil(params["durationSeconds"]) do
        frames_for_duration(params["durationSeconds"], fps || @default_fps)
      else
        nil
      end

    parts =
      [
        {:field, "model", model},
        {:field, "prompt", params["prompt"]},
        {:field, "size", size}
      ] ++
        opt_field("negative_prompt", params["negativePrompt"]) ++
        opt_field("fps", fps) ++
        opt_field("num_frames", num_frames) ++
        opt_field("num_inference_steps", steps) ++
        opt_field("guidance_scale", guidance) ++
        opt_field("seed", params["seed"]) ++
        opt_field(
          "sample_audio",
          if(is_boolean(params["generateAudio"]),
            do: to_string(params["generateAudio"]),
            else: nil
          )
        ) ++
        if params["image"] do
          {bytes, mime, ext} = Helpers.decode_image_bytes(params["image"])
          [{:file, "input_reference", "first-frame.#{ext}", mime, bytes}]
        else
          []
        end

    {ct, body} = Helpers.encode_multipart(parts)
    headers = [{"content-type", ct}] ++ auth_headers(cfg)
    data = request_json!(cfg, :post, "/v1/videos", headers, body, opts)

    job_id = data["id"]

    cond do
      job_id in [nil, ""] ->
        raise Error,
          message: "Kandinsky server returned no job id from POST /v1/videos.",
          status: 502

      not Helpers.pollable_job_id?(job_id) ->
        raise Error,
          message: "Kandinsky server returned an invalid job id from POST /v1/videos.",
          status: 502

      true ->
        %{"id" => job_id, "model" => model}
        |> then(fn m ->
          case Helpers.unix_to_iso(data["created_at"]) do
            nil -> m
            iso -> Map.put(m, "createdAt", iso)
          end
        end)
    end
  end

  @impl true
  def get_status(opts, job_id) do
    cfg = resolve_config(opts)

    if not Helpers.pollable_job_id?(job_id) do
      raise Error, message: "Invalid Kandinsky job id.", status: 400
    end

    encoded = URI.encode_www_form(job_id)
    data = request_json!(cfg, :get, "/v1/videos/#{encoded}", auth_headers(cfg), nil, opts)

    status =
      case data["status"] do
        s when s in ["queued", "pending"] -> "pending"
        s when s in ["in_progress", "processing"] -> "processing"
        "completed" -> "completed"
        "failed" -> "failed"
        _ -> raise Error, message: "Kandinsky returned an unrecognized job status.", status: 502
      end

    base = %{"id" => job_id, "status" => status}

    case status do
      "completed" ->
        content_path = "/v1/videos/#{encoded}/content"
        mime = data["media_type"] || "video/mp4"

        result =
          if cfg.api_key not in [nil, ""] do
            bytes = fetch_content!(cfg, content_path, opts)
            %{"data" => bytes, "mimeType" => mime}
          else
            %{"url" => cfg.base_url <> content_path, "mimeType" => mime}
          end
          |> then(
            &if(is_number(data["duration_s"]),
              do: Map.put(&1, "durationSeconds", data["duration_s"]),
              else: &1
            )
          )
          |> then(
            &if(data["expires_at"],
              do: Map.put(&1, "expiresAt", Helpers.unix_to_iso(data["expires_at"])),
              else: &1
            )
          )

        Map.put(base, "result", result)

      "failed" ->
        raw_code = get_in(data, ["error", "code"])
        code = safe_code(raw_code, cfg.api_key)

        err =
          %{"message" => "Kandinsky video generation failed."}
          |> then(&if(code, do: Map.put(&1, "type", code), else: &1))

        Map.put(base, "error", err)

      _ ->
        base
    end
  end

  defp resolve_config(opts) do
    base = opts[:base_url] || System.get_env("KANDINSKY_BASE_URL")

    if base in [nil, ""] do
      raise Helpers.config_not_configured_error(
              "KANDINSKY_BASE_URL",
              "Kandinsky video generation"
            )
    end

    %{
      base_url: Helpers.strip_base_url(base),
      api_key: opts[:api_key] || System.get_env("KANDINSKY_API_KEY"),
      default_model: opts[:default_model] || System.get_env("KANDINSKY_MODEL") || @default_model,
      timeout_ms: opts[:timeout_ms] || @default_timeout_ms
    }
  end

  defp auth_headers(%{api_key: k}) when is_binary(k) and k != "",
    do: [{"authorization", "Bearer #{k}"}]

  defp auth_headers(_), do: []

  defp opt_field(_name, nil), do: []
  defp opt_field(name, val), do: [{:field, name, val}]

  defp safe_code(code, api_key) when is_binary(code) do
    if Regex.match?(@valid_code_regex, code) and
         (api_key in [nil, ""] or not String.contains?(code, api_key)) do
      code
    else
      nil
    end
  end

  defp safe_code(_, _), do: nil

  defp request_json!(cfg, method, path, headers, body, opts) do
    url = cfg.base_url <> path

    args =
      [
        method: method,
        url: url,
        headers: headers,
        redirect: false,
        retry: false,
        receive_timeout: cfg.timeout_ms,
        decode_body: false
      ] ++
        if(body, do: [body: body], else: []) ++
        Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:error, _} ->
        raise Error, message: "Kandinsky request failed.", status: 0

      {:ok, resp} when resp.status in 200..299 ->
        case Jason.decode(to_string(resp.body)) do
          {:ok, map} when is_map(map) ->
            map

          _ ->
            raise Error,
              message: "Kandinsky returned an invalid response body (HTTP #{resp.status}).",
              status: 502
        end

      {:ok, resp} ->
        code =
          case Jason.decode(to_string(resp.body)) do
            {:ok, %{"error" => %{"code" => c}}} -> safe_code(c, cfg.api_key)
            _ -> nil
          end

        raise Error,
          message: "Kandinsky returned HTTP #{resp.status}.",
          status: resp.status,
          code: code
    end
  end

  defp fetch_content!(cfg, path, opts) do
    url = cfg.base_url <> path

    args =
      [
        method: :get,
        url: url,
        headers: auth_headers(cfg),
        redirect: false,
        retry: false,
        receive_timeout: cfg.timeout_ms,
        decode_body: false
      ] ++ Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:ok, resp} when resp.status in 200..299 ->
        resp.body

      {:ok, resp} ->
        raise Error, message: "Kandinsky returned HTTP #{resp.status}.", status: resp.status

      {:error, _} ->
        raise Error, message: "Kandinsky request failed.", status: 0
    end
  end
end

defmodule Molecule.AiVideoGeneration.Ltx do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-video-generation-ltx`.
  """
  @behaviour Molecule.AiVideoGeneration
  alias Molecule.AiMedia.Helpers

  @default_base_url "https://api.ltx.io"
  @default_model "ltx-2-5-fast"
  @default_resolution "1280x720"
  @models ["ltx-2-3-fast", "ltx-2-3-pro", "ltx-2-5-fast", "ltx-2-5-pro"]
  @camera_motions ~w(dolly_in dolly_out dolly_left dolly_right jib_up jib_down static focus_shift)
  @default_timeout_ms 120_000

  defmodule Error do
    defexception [:message, :status, :code, :cause]
  end

  def name, do: "ltx"
  def default_base_url, do: @default_base_url
  def default_model, do: @default_model
  def default_resolution, do: @default_resolution
  def models, do: @models
  def camera_motions, do: @camera_motions

  @impl true
  def generate(opts, params) do
    cfg = resolve_config(opts)
    model = params["model"] || cfg.default_model

    if model not in @models do
      raise Error,
        message: ~s|"model" must be one of: #{Enum.join(@models, ", ")} (got "#{model}").|,
        status: 400
    end

    duration =
      case params["durationSeconds"] do
        nil ->
          if String.starts_with?(model, "ltx-2-5") do
            nil
          else
            raise Error,
              message:
                ~s|"durationSeconds" is required for #{model} — only the ltx-2-5 tiers support automatic duration (duration: null).|,
              status: 400
          end

        d when is_number(d) ->
          max(1, round(d))

        other ->
          raise Error,
            message: ~s|"durationSeconds" must be a finite number (got #{inspect(other)}).|,
            status: 400
      end

    resolution =
      params["resolution"] ||
        if(params["width"] && params["height"],
          do: "#{params["width"]}x#{params["height"]}",
          else: @default_resolution
        )

    if not is_binary(resolution) or not Regex.match?(~r/^\d+x\d+$/, resolution) do
      raise Error,
        message: ~s|"resolution" must be a "WIDTHxHEIGHT" string (got "#{inspect(resolution)}").|,
        status: 400
    end

    fps =
      case params["fps"] do
        nil ->
          nil

        f when is_number(f) ->
          round(f)

        other ->
          raise Error,
            message: ~s|"fps" must be a finite number (got #{inspect(other)}).|,
            status: 400
      end

    camera_motion = params["cameraMotion"]

    if not is_nil(camera_motion) and camera_motion not in @camera_motions do
      raise Error,
        message:
          ~s|"cameraMotion" must be one of: #{Enum.join(@camera_motions, ", ")} (got "#{camera_motion}").|,
        status: 400
    end

    image_uri =
      if params["image"] do
        resolve_image_uri!(cfg, params["image"], opts)
      else
        nil
      end

    endpoint = if image_uri, do: "image-to-video", else: "text-to-video"

    body =
      %{
        "prompt" => params["prompt"],
        "model" => model,
        "duration" => duration,
        "resolution" => resolution
      }
      |> then(&if(fps, do: Map.put(&1, "fps", fps), else: &1))
      |> then(
        &if(is_boolean(params["generateAudio"]),
          do: Map.put(&1, "generate_audio", params["generateAudio"]),
          else: &1
        )
      )
      |> then(&if(camera_motion, do: Map.put(&1, "camera_motion", camera_motion), else: &1))
      |> then(&if(image_uri, do: Map.put(&1, "image_uri", image_uri), else: &1))

    data = request_json!(cfg, :post, "/v2/#{endpoint}", body, opts)
    api_id = data["id"]

    if api_id in [nil, ""] or not Helpers.pollable_job_id?(api_id) do
      raise Error, message: "LTX API returned an invalid job id.", status: 502
    end

    %{
      "id" => "ltx/#{endpoint}/#{model}/#{api_id}",
      "model" => model
    }
    |> then(&if(data["created_at"], do: Map.put(&1, "createdAt", data["created_at"]), else: &1))
  end

  @impl true
  def get_status(opts, job_id) do
    cfg = resolve_config(opts)
    {endpoint, model, api_id} = parse_job_id!(job_id)

    encoded_id = api_id |> String.split("/") |> Enum.map_join("/", &URI.encode_www_form/1)
    data = request_json!(cfg, :get, "/v2/#{endpoint}/#{encoded_id}", nil, opts)
    raw_status = data["status"]

    case raw_status do
      s when s in ["pending", "processing"] ->
        %{"id" => job_id, "model" => model, "status" => s}

      "completed" ->
        url = get_in(data, ["result", "video_url"])

        if url in [nil, ""] do
          raise Error,
            message: "LTX API reported a completed job with no result.video_url.",
            status: 502
        end

        %{
          "id" => job_id,
          "model" => model,
          "status" => "completed",
          "result" => %{"url" => url, "mimeType" => "video/mp4"}
        }

      "failed" ->
        err = data["error"] || %{}

        err_obj =
          %{"message" => err["message"] || "LTX video generation failed."}
          |> then(&if(err["type"], do: Map.put(&1, "type", err["type"]), else: &1))

        %{"id" => job_id, "model" => model, "status" => "failed", "error" => err_obj}

      other ->
        raise ~s(LTX API reported an unrecognized job status "#{other}" — the API may have changed.)
    end
  end

  defp parse_job_id!(job_id) when is_binary(job_id) do
    case String.split(job_id, "/", parts: 4) do
      ["ltx", endpoint, model, api_id]
      when endpoint in ["text-to-video", "image-to-video"] ->
        if model not in @models or not Helpers.pollable_job_id?(api_id) do
          raise Error, message: "Invalid LTX job id: #{job_id}", status: 400
        end

        {endpoint, model, api_id}

      _ ->
        raise Error, message: "Invalid LTX job id: #{job_id}", status: 400
    end
  end

  defp parse_job_id!(other),
    do: raise(Error, message: "Invalid LTX job id: #{inspect(other)}", status: 400)

  defp resolve_image_uri!(cfg, image, opts) do
    cond do
      is_binary(image) and
          (String.starts_with?(image, "http://") or String.starts_with?(image, "https://") or
             String.starts_with?(image, "ltx:")) ->
        image

      true ->
        {bytes, mime, _ext} = Helpers.decode_image_bytes(image)
        upload = request_json!(cfg, :post, "/v1/upload", nil, opts)
        upload_url = upload["upload_url"]
        storage_uri = upload["storage_uri"]

        if upload_url in [nil, ""] or storage_uri in [nil, ""] do
          raise Error,
            message: "LTX upload endpoint returned no upload_url/storage_uri.",
            status: 502
        end

        req_headers =
          (upload["required_headers"] || %{})
          |> Enum.map(fn {k, v} -> {String.downcase(to_string(k)), to_string(v)} end)
          |> Kernel.++([{"content-type", mime}])

        put_args =
          [
            method: :put,
            url: upload_url,
            headers: req_headers,
            body: bytes,
            redirect: false,
            retry: false,
            receive_timeout: cfg.timeout_ms,
            decode_body: false
          ] ++ Keyword.take(opts, [:plug])

        case Helpers.req_send(put_args) do
          {:ok, resp} when resp.status in 200..299 ->
            storage_uri

          {:ok, resp} ->
            raise Error,
              message: "LTX API error (#{resp.status}): upload PUT failed",
              status: resp.status

          {:error, reason} ->
            raise Error, message: "LTX request to #{upload_url} failed: #{reason}", status: 0
        end
    end
  end

  defp resolve_config(opts) do
    api_key = opts[:api_key] || System.get_env("LTXV_API_KEY")

    if api_key in [nil, ""] do
      raise Helpers.config_not_configured_error("LTXV_API_KEY", "LTX video generation")
    end

    %{
      api_key: api_key,
      base_url:
        String.trim_trailing(
          opts[:base_url] || System.get_env("LTX_BASE_URL") || @default_base_url,
          "/"
        ),
      default_model: opts[:default_model] || System.get_env("LTX_MODEL") || @default_model,
      timeout_ms: opts[:timeout_ms] || @default_timeout_ms
    }
  end

  defp request_json!(cfg, method, path, body, opts) do
    url = cfg.base_url <> path

    headers =
      [{"authorization", "Bearer #{cfg.api_key}"}] ++
        if(body != nil, do: [{"content-type", "application/json"}], else: [])

    args =
      [
        method: method,
        url: url,
        headers: headers,
        redirect: false,
        retry: false,
        receive_timeout: cfg.timeout_ms,
        decode_body: false
      ] ++
        if(body != nil, do: [body: Jason.encode!(body)], else: []) ++
        Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:error, reason} ->
        raise Error, message: "LTX request to #{url} failed: #{reason}", status: 0

      {:ok, resp} when resp.status in 200..299 ->
        case Jason.decode(to_string(resp.body)) do
          {:ok, map} when is_map(map) ->
            map

          {:error, reason} ->
            raise Error,
              message:
                "LTX API error (502): 2xx response with a non-JSON body (HTTP #{resp.status}): #{inspect(reason)}",
              status: 502
        end

      {:ok, resp} ->
        raw = to_string(resp.body)

        {detail, code} =
          case Jason.decode(raw) do
            {:ok, %{"error" => err}} when is_map(err) ->
              {err["message"] || "HTTP #{resp.status}", err["type"] || err["code"]}

            {:ok, %{"detail" => d}} when is_binary(d) ->
              {d, nil}

            _ ->
              {if(String.length(raw) in 1..299, do: raw, else: "HTTP #{resp.status}"), nil}
          end

        raise Error,
          message: "LTX API error (#{resp.status}): #{detail}",
          status: resp.status,
          code: code
    end
  end
end

defmodule Molecule.AiVideoGeneration.Minimax do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-video-generation-minimax`.
  """
  @behaviour Molecule.AiVideoGeneration
  alias Molecule.AiMedia.Helpers

  @default_base_url "https://api.minimax.io"
  @default_model "MiniMax-H3"
  @models ["MiniMax-H3", "MiniMax-H3-Highspeed", "MiniMax-H3-Lite", "MiniMax-H3-Max"]
  @resolutions ["480P", "768P", "2K"]
  @ratios ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]
  @default_duration 5
  @default_resolution "768P"
  @default_ratio "16:9"
  @default_timeout_ms 120_000

  defmodule Error do
    defexception [:message, :status, :code, :cause]
  end

  def name, do: "minimax"
  def default_base_url, do: @default_base_url
  def default_model, do: @default_model
  def models, do: @models
  def resolutions, do: @resolutions
  def ratios, do: @ratios

  @impl true
  def generate(opts, params) do
    cfg = resolve_config(opts)
    model = params["model"] || cfg.default_model

    if model not in @models do
      raise Error,
        message: ~s|"model" must be one of: #{Enum.join(@models, ", ")} (got "#{model}").|,
        status: 400
    end

    prompt_exp = params["promptExpansionMode"] || cfg.prompt_expansion_mode

    if not is_nil(prompt_exp) and model != "MiniMax-H3-Max" do
      raise Error,
        message: ~s|"promptExpansionMode" is only supported by MiniMax-H3-Max (got "#{model}").|,
        status: 400
    end

    duration =
      case Map.get(params, "durationSeconds", @default_duration) do
        d when is_number(d) ->
          rd = round(d)
          min_d = if model == "MiniMax-H3-Max", do: 5, else: 4

          if rd < min_d or rd > 15 do
            raise Error,
              message:
                ~s|"durationSeconds" for #{model} must be between #{min_d} and 15 (got #{rd}).|,
              status: 400
          end

          rd

        other ->
          raise Error,
            message: ~s|"durationSeconds" must be a finite number (got #{inspect(other)}).|,
            status: 400
      end

    {dims, resolution} = resolve_resolution!(params, model)

    ratio =
      cond do
        not is_nil(params["image"]) ->
          if model == "MiniMax-H3-Lite" do
            raise Error,
              message: "MiniMax-H3-Lite does not support adaptive ratio for image-to-video.",
              status: 400
          end

          "adaptive"

        dims != nil ->
          {w, h} = dims
          target = :math.log(w / h)

          Enum.min_by(@ratios, fn r ->
            [rw, rh] = String.split(r, ":") |> Enum.map(&String.to_integer/1)
            abs(target - :math.log(rw / rh))
          end)

        true ->
          @default_ratio
      end

    content =
      [%{"type" => "text", "text" => params["prompt"]}] ++
        if params["image"] do
          [
            %{
              "type" => "image_url",
              "image_url" => %{"url" => Helpers.to_image_url(params["image"])},
              "role" => "first_frame"
            }
          ]
        else
          []
        end

    body =
      %{
        "model" => model,
        "content" => content,
        "duration" => duration,
        "resolution" => resolution,
        "ratio" => ratio
      }
      |> then(
        &if(prompt_exp,
          do: Map.put(&1, "extra", %{"prompt_expansion_mode" => prompt_exp}),
          else: &1
        )
      )

    data = request_json!(cfg, :post, "/v2/video_generation", body, opts)
    task_id = data["task_id"]

    if task_id in [nil, ""] or not Helpers.pollable_job_id?(task_id) do
      raise Error, message: "MiniMax API returned an invalid task_id.", status: 502
    end

    %{"id" => task_id, "model" => model}
  end

  @impl true
  def get_status(opts, job_id) do
    cfg = resolve_config(opts)

    if not Helpers.pollable_job_id?(job_id) do
      raise Error, message: "Invalid MiniMax task id: #{job_id}", status: 400
    end

    encoded = job_id |> String.split("/") |> Enum.map_join("/", &URI.encode_www_form/1)
    data = request_json!(cfg, :get, "/v2/query/video_generation/#{encoded}", nil, opts)
    task = data["task"]

    if not is_map(task) or task["id"] in [nil, ""] do
      raise Error,
        message:
          "MiniMax query endpoint returned no task object — the task id may be unknown, or older than the 7-day query window.",
        status: 502
    end

    raw_status = task["status"]

    status =
      case raw_status do
        "queued" ->
          "pending"

        "running" ->
          "processing"

        "succeeded" ->
          "completed"

        s when s in ["failed", "cancelled"] ->
          "failed"

        other ->
          raise ~s(MiniMax API reported an unrecognized task status "#{other}" — the API may have changed.)
      end

    base =
      %{"id" => job_id, "status" => status}
      |> then(fn m ->
        case Helpers.unix_to_iso(task["created_at"]) do
          nil -> m
          iso -> Map.put(m, "createdAt", iso)
        end
      end)
      |> then(fn m ->
        if status in ["completed", "failed"] do
          case Helpers.unix_to_iso(task["updated_at"]) do
            nil -> m
            iso -> Map.put(m, "completedAt", iso)
          end
        else
          m
        end
      end)

    case status do
      "completed" ->
        url = get_in(task, ["content", "url"])

        if url in [nil, ""] do
          raise Error,
            message: "MiniMax API reported a succeeded task with no content.url.",
            status: 502
        end

        result =
          %{"url" => url, "mimeType" => "video/mp4"}
          |> then(
            &if(is_number(task["duration"]),
              do: Map.put(&1, "durationSeconds", task["duration"]),
              else: &1
            )
          )

        Map.put(base, "result", result)

      "failed" ->
        err = task["error"] || %{}

        code =
          err["code"] || err["type"] || if(raw_status == "cancelled", do: "cancelled", else: nil)

        msg =
          err["message"] ||
            if(raw_status == "cancelled",
              do: "The MiniMax video task was cancelled.",
              else: "MiniMax video generation failed."
            )

        err_obj =
          %{"message" => msg}
          |> then(&if(code, do: Map.put(&1, "type", code), else: &1))

        Map.put(base, "error", err_obj)

      _ ->
        base
    end
  end

  defp resolve_resolution!(params, model) do
    {dims, res} =
      cond do
        is_binary(params["resolution"]) and params["resolution"] in @resolutions ->
          {nil, params["resolution"]}

        is_binary(params["resolution"]) ->
          case Regex.run(~r/^(\d+)x(\d+)$/, params["resolution"]) do
            [_, ws, hs] ->
              w = String.to_integer(ws)
              h = String.to_integer(hs)
              {{w, h}, bucket_resolution(w, h)}

            _ ->
              raise Error,
                message: ~s("resolution" must be "WIDTHxHEIGHT" or one of 480P, 768P, 2K.),
                status: 400
          end

        is_number(params["width"]) and is_number(params["height"]) ->
          w = trunc(params["width"])
          h = trunc(params["height"])
          {{w, h}, bucket_resolution(w, h)}

        true ->
          {nil, @default_resolution}
      end

    if res == "2K" and model != "MiniMax-H3" do
      raise Error,
        message: "2K resolution is only supported on MiniMax-H3 (got #{model}).",
        status: 400
    end

    if res == "480P" and model == "MiniMax-H3" do
      raise Error, message: "480P resolution is not supported on MiniMax-H3.", status: 400
    end

    {dims, res}
  end

  defp bucket_resolution(w, h) do
    short = min(w, h)

    cond do
      short <= 624 -> "480P"
      short <= 1104 -> "768P"
      true -> "2K"
    end
  end

  defp resolve_config(opts) do
    api_key = opts[:api_key] || System.get_env("MINIMAX_API_KEY")

    if api_key in [nil, ""] do
      raise Helpers.config_not_configured_error("MINIMAX_API_KEY", "MiniMax video generation")
    end

    %{
      api_key: api_key,
      base_url:
        String.trim_trailing(
          opts[:base_url] || System.get_env("MINIMAX_BASE_URL") || @default_base_url,
          "/"
        ),
      default_model:
        opts[:default_model] || System.get_env("MINIMAX_VIDEO_MODEL") || @default_model,
      prompt_expansion_mode: opts[:prompt_expansion_mode],
      timeout_ms: opts[:timeout_ms] || @default_timeout_ms
    }
  end

  defp request_json!(cfg, method, path, body, opts) do
    url = cfg.base_url <> path

    headers =
      [{"authorization", "Bearer #{cfg.api_key}"}] ++
        if(body != nil, do: [{"content-type", "application/json"}], else: [])

    args =
      [
        method: method,
        url: url,
        headers: headers,
        redirect: false,
        retry: false,
        receive_timeout: cfg.timeout_ms,
        decode_body: false
      ] ++
        if(body != nil, do: [body: Jason.encode!(body)], else: []) ++
        Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:error, reason} ->
        raise Error, message: "MiniMax request to #{url} failed: #{reason}", status: 0

      {:ok, resp} when resp.status in 200..299 ->
        case Jason.decode(to_string(resp.body)) do
          {:ok, map} when is_map(map) ->
            map

          {:error, reason} ->
            raise Error,
              message:
                "MiniMax API error (502): 2xx response with a non-JSON body (HTTP #{resp.status}): #{inspect(reason)}",
              status: 502
        end

      {:ok, resp} ->
        raw = to_string(resp.body)

        {detail, code} =
          case Jason.decode(raw) do
            {:ok, parsed} when is_map(parsed) ->
              err = parsed["error"]

              msg =
                (is_map(err) && err["message"]) ||
                  get_in(parsed, ["base_resp", "status_msg"]) ||
                  parsed["message"] ||
                  "HTTP #{resp.status}"

              c = if is_map(err), do: err["code"] || err["type"], else: nil
              {msg, c}

            _ ->
              {if(String.length(raw) in 1..299, do: raw, else: "HTTP #{resp.status}"), nil}
          end

        raise Error,
          message: "MiniMax API error (#{resp.status}): #{detail}",
          status: resp.status,
          code: code
    end
  end
end
