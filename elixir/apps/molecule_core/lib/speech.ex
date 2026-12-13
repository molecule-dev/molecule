defmodule Molecule.AiSpeech.Transport do
  @moduledoc false
  def fetch(opts, kind, route, body, attempt \\ 0) do
    {host, headers, statuses} =
      case kind do
        :openai ->
          {opts[:base_url] || System.get_env("OPENAI_BASE_URL", "https://api.openai.com"),
           [
             {"authorization",
              "Bearer " <> (opts[:api_key] || System.get_env("OPENAI_API_KEY", ""))}
           ], [429, 503, 529]}

        :elevenlabs ->
          {opts[:base_url] || System.get_env("ELEVENLABS_BASE_URL", "https://api.elevenlabs.io"),
           [{"xi-api-key", opts[:api_key] || System.get_env("ELEVENLABS_API_KEY", "")}],
           [429, 503]}
      end

    args =
      [
        method: if(body == [], do: :get, else: :post),
        url: host <> "/v1/" <> route,
        headers: headers,
        redirect: false,
        retry: false,
        receive_timeout: 60000,
        decode_body: false
      ] ++ body ++ Keyword.take(opts, [:plug])

    response = Req.request!(Molecule.Services.connection(args))

    cond do
      response.status in statuses and attempt < 3 ->
        if is_struct(response.body, Req.Response.Async), do: Req.cancel_async_response(response)

        ms =
          case List.first(Req.Response.get_header(response, "retry-after")) do
            value when value in [nil, ""] ->
              1000 * Integer.pow(2, attempt)

            value ->
              case Integer.parse(String.trim(value)) do
                {n, _} -> max(0, min(n * 1000, 60000))
                _ -> 0
              end
          end

        Process.sleep(ms)
        fetch(opts, kind, route, body, attempt + 1)

      response.status in 200..299 ->
        response

      true ->
        error(response, kind)
    end
  end

  defp error(response, kind) do
    body = if is_binary(response.body), do: response.body, else: Enum.join(response.body)

    {vendor, key} =
      if kind == :openai, do: {"OpenAI Speech", "error"}, else: {"ElevenLabs", "detail"}

    detail =
      case Jason.decode(body) do
        {:ok, data} when is_map(data) -> if is_map(data[key]), do: data[key]["message"]
        {:error, _} -> if String.valid?(body) and String.length(body) in 1..199, do: body
        _ -> nil
      end

    reason = if detail in [nil, ""], do: "HTTP #{response.status}", else: detail
    raise "#{vendor} API error: #{reason}"
  end
end

defmodule Molecule.AiSpeech.OpenAI do
  @behaviour Molecule.AiSpeech
  alias Molecule.AiSpeech.Transport
  def name, do: "openai"
  @impl true
  def synthesize(opts, params) do
    fmt = params["responseFormat"] || opts[:default_response_format] || "mp3"

    data = %{
      "input" => params["input"],
      "voice" => params["voice"] || opts[:default_voice] || "alloy",
      "model" => params["model"] || opts[:default_tts_model] || "tts-1",
      "response_format" => fmt,
      "speed" => params["speed"] || opts[:default_speed] || 1
    }

    response =
      Transport.fetch(opts, :openai, "audio/speech",
        json: Map.merge(data, Map.take(params, ["instructions"]))
      )

    type =
      case fmt do
        "mp3" ->
          "audio/mpeg"

        other when other in ~w(opus aac flac wav pcm) ->
          "audio/" <> other

        _ ->
          List.first(Req.Response.get_header(response, "content-type")) ||
            "application/octet-stream"
      end

    %{"audio" => response.body, "contentType" => type}
  end

  @impl true
  def transcribe(opts, params), do: recognize(opts, params, "transcriptions")
  @impl true
  def translate(opts, params), do: recognize(opts, params, "translations")

  defp recognize(opts, p, route) do
    transcribe = route == "transcriptions"
    fmt = p["responseFormat"] || "verbose_json"

    file =
      {p["audio"],
       filename: p["filename"] || "audio.wav", content_type: "application/octet-stream"}

    base = [
      {"file", file},
      {"model", p["model"] || opts[:default_stt_model] || "whisper-1"},
      {"response_format", fmt}
    ]

    fields =
      for k <- ~w(language prompt temperature),
          transcribe or k != "language",
          Map.has_key?(p, k),
          do: {k, to_string(p[k])}

    times =
      for grain <- ~w(word segment),
          transcribe,
          p["timestampGranularity"] in ["both", grain],
          do: {"timestamp_granularities[]", grain}

    response =
      Transport.fetch(opts, :openai, "audio/" <> route, form_multipart: base ++ fields ++ times)

    if fmt in ~w(text srt vtt) do
      %{"text" => response.body}
    else
      data = Jason.decode!(response.body)

      for {key, fields} <- [{"segments", ~w(id start end text)}, {"words", ~w(word start end)}],
          transcribe or key != "words",
          is_list(data[key]),
          reduce: Map.take(data, ~w(text language duration)) do
        result -> Map.put(result, key, Enum.map(data[key], &Map.take(&1, fields)))
      end
    end
  end
end

defmodule Molecule.AiSpeech.ElevenLabs do
  @behaviour Molecule.AiSpeech
  alias Molecule.AiSpeech.Transport
  def name, do: "elevenlabs"
  @impl true
  def list_voices(opts) do
    data = Transport.fetch(opts, :elevenlabs, "voices", []).body |> Jason.decode!()

    for voice <- data["voices"] do
      for {key, target} <- [
            {"voice_id", "voiceId"},
            {"name", "name"},
            {"category", "category"},
            {"labels", "labels"},
            {"preview_url", "previewUrl"}
          ],
          Map.has_key?(voice, key),
          into: %{},
          do: {target, voice[key]}
    end
  end

  @impl true
  def synthesize_speech(opts, p) do
    {response, fmt} = speak(opts, p, false)

    type =
      case fmt do
        s when s in ~w(pcm_16000 pcm_22050 pcm_24000 pcm_44100) -> "audio/pcm"
        "ulaw_8000" -> "audio/basic"
        s when s in ~w(opus aac flac) -> "audio/" <> s
        _ -> "audio/mpeg"
      end

    %{"audio" => response.body, "contentType" => type}
  end

  @impl true
  def synthesize_stream(opts, p) do
    Stream.flat_map([p], fn input ->
      {response, _} = speak(opts, input, true)
      response.body
    end)
  end

  defp speak(opts, p, stream) do
    voice =
      if p["voiceId"] in [nil, ""],
        do: opts[:default_voice_id] || "JBFqnCBsd6RMkjVDRZzb",
        else: p["voiceId"]

    fmt = p["outputFormat"] || opts[:default_output_format] || "mp3_44100_128"

    route =
      "text-to-speech/" <>
        Molecule.Lookup.segment(voice) <>
        if(stream, do: "/stream", else: "") <> "?output_format=" <> Molecule.Lookup.segment(fmt)

    settings =
      Map.merge(Map.take(p, ~w(style speed)), %{
        "stability" => p["stability"] || opts[:default_stability] || 0.5,
        "similarity_boost" => p["similarityBoost"] || opts[:default_similarity_boost] || 0.75
      })

    settings =
      if Map.has_key?(p, "useSpeakerBoost"),
        do: Map.put(settings, "use_speaker_boost", p["useSpeakerBoost"]),
        else: settings

    body = %{
      "voice_settings" => settings,
      "text" => p["text"],
      "model_id" => p["model"] || opts[:default_model] || "eleven_multilingual_v2"
    }

    body =
      if p["languageCode"] in [nil, ""],
        do: body,
        else: Map.put(body, "language_code", p["languageCode"])

    args = if stream, do: [json: body, into: :self], else: [json: body]
    {Transport.fetch(opts, :elevenlabs, route, args), fmt}
  end
end
