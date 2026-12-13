defmodule Molecule.AiSpeech.PCM do
  @moduledoc """
  Shared PCM16 / WAV decoding, linear resampling, WAV encoding, and block framing
  for `@molecule/api-ai-speech-{audio8,confucius4,nemo-speech}`.
  """

  @target_sample_rate 16_000

  def target_sample_rate, do: @target_sample_rate

  def wav?(<<"RIFF", _::binary-size(4), "WAVE", _::binary>>), do: true
  def wav?(_), do: false

  def decode_wav(bytes) when is_binary(bytes) do
    if not wav?(bytes) do
      raise "Audio is not a WAV file. This speech server accepts 16-bit PCM WAV only — convert m4a/webm/mp3 to WAV (e.g. with ffmpeg) before transcribing."
    end

    parsed =
      parse_chunks(bytes, 12, %{format: 0, channels: 0, sample_rate: 0, bits: 0, data: nil})

    if parsed.format not in [1, 0xFFFE] or parsed.bits != 16 or parsed.channels < 1 or
         is_nil(parsed.data) do
      raise "Unsupported WAV encoding (format #{parsed.format}, #{parsed.bits}-bit, #{parsed.channels} channel(s)). Only 16-bit PCM WAV is supported."
    end

    channels = parsed.channels
    data = parsed.data
    frame_bytes = 2 * channels
    frames = div(byte_size(data), frame_bytes)
    usable = binary_part(data, 0, frames * frame_bytes)

    samples =
      if channels == 1 do
        for <<s::signed-little-16 <- usable>>, do: s
      else
        extract_mono_frames(usable, channels, [])
      end

    %{
      sample_rate: parsed.sample_rate,
      channels: channels,
      samples: samples
    }
  end

  defp parse_chunks(bytes, offset, acc) when offset + 8 > byte_size(bytes), do: acc

  defp parse_chunks(bytes, offset, acc) do
    id = binary_part(bytes, offset, 4)
    <<size::unsigned-little-32>> = binary_part(bytes, offset + 4, 4)
    body = offset + 8

    acc =
      case id do
        "fmt " when body + 16 <= byte_size(bytes) ->
          <<fmt::unsigned-little-16, ch::unsigned-little-16, sr::unsigned-little-32,
            _byte_rate::unsigned-little-32, _align::unsigned-little-16,
            bps::unsigned-little-16>> = binary_part(bytes, body, 16)

          %{acc | format: fmt, channels: ch, sample_rate: sr, bits: bps}

        "data" when body <= byte_size(bytes) ->
          len = min(size, byte_size(bytes) - body)
          %{acc | data: binary_part(bytes, body, len)}

        _ ->
          acc
      end

    next = body + size + rem(size, 2)
    parse_chunks(bytes, next, acc)
  end

  defp extract_mono_frames(<<>>, _channels, acc), do: Enum.reverse(acc)

  defp extract_mono_frames(bin, channels, acc) do
    {sum, rest} = sum_channels(bin, channels, 0)
    avg = round(sum / channels) |> max(-32_768) |> min(32_767)
    extract_mono_frames(rest, channels, [avg | acc])
  end

  defp sum_channels(bin, 0, sum), do: {sum, bin}

  defp sum_channels(<<s::signed-little-16, rest::binary>>, rem_ch, sum) do
    sum_channels(rest, rem_ch - 1, sum + s)
  end

  def resample_pcm16(samples, from_rate, to_rate \\ @target_sample_rate) when is_list(samples) do
    if not is_number(from_rate) or not is_number(to_rate) or from_rate <= 0 or to_rate <= 0 do
      raise "Invalid sample rate: #{from_rate} → #{to_rate}"
    end

    cond do
      from_rate == to_rate or samples == [] ->
        samples

      true ->
        tuple = List.to_tuple(samples)
        in_len = tuple_size(tuple)
        out_len = max(1, round(in_len * to_rate / from_rate))
        ratio = from_rate / to_rate

        for i <- 0..(out_len - 1) do
          pos = i * ratio
          idx = trunc(pos)
          frac = pos - idx

          s0 = elem(tuple, min(idx, in_len - 1))
          s1 = elem(tuple, min(idx + 1, in_len - 1))
          round(s0 + (s1 - s0) * frac) |> max(-32_768) |> min(32_767)
        end
    end
  end

  def samples_to_pcm16_le(samples) when is_list(samples) do
    for s <- samples, into: <<>>, do: <<s::signed-little-16>>
  end

  def pcm16_le_to_samples(bin) when is_binary(bin) do
    usable = binary_part(bin, 0, div(byte_size(bin), 2) * 2)
    for <<s::signed-little-16 <- usable>>, do: s
  end

  def encode_wav(samples, sample_rate \\ @target_sample_rate) when is_list(samples) do
    pcm = samples_to_pcm16_le(samples)
    data_size = byte_size(pcm)
    byte_rate = sample_rate * 2

    <<
      "RIFF",
      36 + data_size::unsigned-little-32,
      "WAVE",
      "fmt ",
      16::unsigned-little-32,
      1::unsigned-little-16,
      1::unsigned-little-16,
      sample_rate::unsigned-little-32,
      byte_rate::unsigned-little-32,
      2::unsigned-little-16,
      16::unsigned-little-16,
      "data",
      data_size::unsigned-little-32,
      pcm::binary
    >>
  end

  def wav_to_target_pcm(bytes) when is_binary(bytes) do
    decoded = decode_wav(bytes)
    resampled = resample_pcm16(decoded.samples, decoded.sample_rate, @target_sample_rate)
    samples_to_pcm16_le(resampled)
  end

  def to_target_wav(bytes) when is_binary(bytes) do
    decoded = decode_wav(bytes)
    resampled = resample_pcm16(decoded.samples, decoded.sample_rate, @target_sample_rate)
    encode_wav(resampled, @target_sample_rate)
  end

  def to_target_blocks(audio_chunks, sample_rate, block_bytes) do
    if not is_number(sample_rate) or sample_rate <= 0 do
      raise "Invalid sample rate: #{sample_rate} → #{@target_sample_rate}"
    end

    raw =
      audio_chunks
      |> Enum.map(fn
        b when is_binary(b) -> b
        list when is_list(list) -> IO.iodata_to_binary(list)
      end)
      |> IO.iodata_to_binary()

    samples = pcm16_le_to_samples(raw)
    resampled = resample_pcm16(samples, sample_rate, @target_sample_rate)
    pcm = samples_to_pcm16_le(resampled)
    chunk_binary(pcm, block_bytes, [])
  end

  defp chunk_binary(<<>>, _size, acc), do: Enum.reverse(acc)

  defp chunk_binary(bin, size, acc) when byte_size(bin) >= size do
    <<chunk::binary-size(size), rest::binary>> = bin
    chunk_binary(rest, size, [chunk | acc])
  end

  defp chunk_binary(bin, _size, acc), do: Enum.reverse([bin | acc])

  def to_websocket_url(url) when is_binary(url) do
    cond do
      String.starts_with?(url, "https://") -> "wss://" <> String.trim_leading(url, "https://")
      String.starts_with?(url, "http://") -> "ws://" <> String.trim_leading(url, "http://")
      true -> url
    end
  end

  def parse_frame(text) when is_binary(text) do
    case Jason.decode(text) do
      {:ok, map} when is_map(map) -> {:ok, map}
      _ -> :error
    end
  end
end

defmodule Molecule.AiSpeech.Audio8 do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-speech-audio8`.
  """
  @behaviour Molecule.AiSpeech
  alias Molecule.AiSpeech.PCM

  @default_realtime_url "ws://127.0.0.1:18191/v1/realtime"
  @default_target_delay_ms 480
  @default_model "audio8-asr-infinite"
  @default_final_timeout_ms 30_000

  defmodule Error do
    defexception [:message, status: 0, code: nil]
  end

  def name, do: "audio8"
  def streaming_append_only?, do: false
  def default_realtime_url, do: @default_realtime_url
  def default_target_delay_ms, do: @default_target_delay_ms
  def default_model, do: @default_model

  def to_audio8_language(lang, fallback \\ "en") do
    raw = if lang in [nil, ""], do: fallback, else: lang
    primary = raw |> String.downcase() |> String.split(~r/[-_]/) |> List.first()

    if primary in ["zh", "en"] do
      primary
    else
      raise "Audio8-ASR-Infinite supports Chinese (zh) and English (en) only, got '#{raw}'"
    end
  end

  def assert_target_delay(ms) when is_integer(ms) do
    if ms >= 240 and ms <= 560 and (rem(ms, 80) == 0 or rem(ms, 120) == 0 or rem(ms, 160) == 0) do
      ms
    else
      raise "Audio8 target delay must be 240–560 ms and a multiple of the audio clock (80/120/160), got #{ms}"
    end
  end

  def assert_target_delay(ms) do
    raise "Audio8 target delay must be 240–560 ms and a multiple of the audio clock (80/120/160), got #{inspect(ms)}"
  end

  @impl true
  def transcribe_stream(opts, audio_chunks, params \\ %{}) do
    url = opts[:realtime_url] || System.get_env("AUDIO8_REALTIME_URL") || @default_realtime_url

    delay_ms =
      case opts[:target_delay_ms] || System.get_env("AUDIO8_TARGET_DELAY_MS") do
        nil -> @default_target_delay_ms
        n when is_integer(n) -> n
        s when is_binary(s) -> String.to_integer(s)
      end

    delay_ms = assert_target_delay(delay_ms)
    language = to_audio8_language(params["language"], opts[:default_language] || "en")
    model = params["model"] || opts[:model] || @default_model
    chunk_ms = opts[:chunk_ms] || 100
    block_bytes = max(2, div(16_000 * chunk_ms, 1000) * 2)
    sample_rate = params["sampleRate"] || PCM.target_sample_rate()
    blocks = PCM.to_target_blocks(audio_chunks, sample_rate, block_bytes)

    socket_factory =
      opts[:socket_factory] ||
        raise(Error, message: "No WebSocket socket_factory configured for Audio8")

    sock = socket_factory.(url, [])

    sock.send_text.(
      Jason.encode!(%{
        "type" => "session.update",
        "model" => model,
        "language" => language,
        "target_delay_ms" => delay_ms
      })
    )

    sock.send_text.(Jason.encode!(%{"type" => "input_audio_buffer.commit", "final" => false}))

    Enum.each(blocks, fn block ->
      sock.send_text.(
        Jason.encode!(%{
          "type" => "input_audio_buffer.append",
          "audio" => Base.encode64(block)
        })
      )
    end)

    sock.send_text.(Jason.encode!(%{"type" => "input_audio_buffer.commit", "final" => true}))

    frames = sock.recv_all.(opts[:final_timeout_ms] || @default_final_timeout_ms)
    process_audio8_frames(frames, sock, [])
  end

  defp process_audio8_frames([], _sock, acc) do
    Enum.reverse([
      %{
        "type" => "error",
        "message" => "Audio8 realtime connection closed before transcription.done (1006)"
      }
      | acc
    ])
  end

  defp process_audio8_frames([{:close, code, reason} | _], _sock, acc) do
    suffix = if reason in [nil, ""], do: "", else: ": #{reason}"

    Enum.reverse([
      %{
        "type" => "error",
        "message" =>
          "Audio8 realtime connection closed before transcription.done (#{code}#{suffix})"
      }
      | acc
    ])
  end

  defp process_audio8_frames([{:timeout, ms} | _], _sock, acc) do
    Enum.reverse([
      %{"type" => "error", "message" => "Audio8 sent no transcription.done within #{ms} ms"}
      | acc
    ])
  end

  defp process_audio8_frames([{:text, raw} | rest], sock, acc) do
    case PCM.parse_frame(raw) do
      {:ok, %{"type" => "transcription.delta", "delta" => delta}}
      when is_binary(delta) and delta != "" ->
        process_audio8_frames(rest, sock, [%{"type" => "partial", "text" => delta} | acc])

      {:ok, %{"type" => "transcription.done"} = ev} ->
        if is_function(sock[:close], 1), do: sock.close.(1000)
        Enum.reverse([%{"type" => "final", "text" => ev["text"] || ""} | acc])

      {:ok, %{"type" => "error"} = ev} ->
        msg = ev["message"] || get_in(ev, ["error", "message"]) || "unknown error"
        Enum.reverse([%{"type" => "error", "message" => "Audio8 realtime error: #{msg}"} | acc])

      _ ->
        process_audio8_frames(rest, sock, acc)
    end
  end

  @impl true
  def transcribe(opts, params) do
    language = to_audio8_language(params["language"], opts[:default_language] || "en")
    pcm = PCM.wav_to_target_pcm(params["audio"])

    events =
      transcribe_stream(opts, [pcm], Map.put(params, "sampleRate", PCM.target_sample_rate()))

    case Enum.find(events, &(&1["type"] == "error")) do
      %{"message" => msg} ->
        raise Error, message: msg

      nil ->
        text =
          events
          |> Enum.filter(&(&1["type"] == "final"))
          |> Enum.map_join("", & &1["text"])

        %{"text" => text, "language" => language}
    end
  end
end

defmodule Molecule.AiSpeech.Confucius4 do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-speech-confucius4`.
  """
  @behaviour Molecule.AiSpeech
  alias Molecule.AiSpeech.PCM

  @default_ws_url "ws://127.0.0.1:8272/asr_stream_api_v1"
  @eos "YOUDAO_ONETIME_ASR_STREAM_EOS"
  @max_system_prompt_chars 4000
  @close_bad_secret_key 4401
  @default_final_timeout_ms 30_000
  @block_bytes 5120

  defmodule Error do
    defexception [:message, status: 0]
  end

  def name, do: "confucius4"
  def streaming_append_only?, do: true
  def default_ws_url, do: @default_ws_url
  def eos_marker, do: @eos
  def close_bad_secret_key, do: @close_bad_secret_key

  @impl true
  def transcribe_stream(opts, audio_chunks, params \\ %{}) do
    url = opts[:ws_url] || System.get_env("CONFUCIUS4_WS_URL") || @default_ws_url
    secret_key = opts[:secret_key] || System.get_env("CONFUCIUS4_SECRET_KEY")

    if secret_key in [nil, ""] do
      raise "Confucius4 requires CONFUCIUS4_SECRET_KEY"
    end

    sys_prompt = opts[:system_prompt] || System.get_env("CONFUCIUS4_SYSTEM_PROMPT")

    if is_binary(sys_prompt) and String.length(sys_prompt) > @max_system_prompt_chars do
      raise "Confucius4 system_prompt is #{String.length(sys_prompt)} characters; the server accepts at most #{@max_system_prompt_chars}"
    end

    sample_rate = params["sampleRate"] || PCM.target_sample_rate()
    blocks = PCM.to_target_blocks(audio_chunks, sample_rate, @block_bytes)

    socket_factory =
      opts[:socket_factory] ||
        raise(Error, message: "No WebSocket socket_factory configured for Confucius4")

    sock = socket_factory.(url, [])

    header =
      %{
        "channels" => 1,
        "sample_rate" => 16_000,
        "requestId" => Ecto.UUID.generate(),
        "language" => params["language"] || opts[:default_language] || "zhen",
        "use_vad" => Keyword.get(opts, :use_vad, false),
        "secret_key" => secret_key,
        "mode" => opts[:mode] || "slow"
      }
      |> then(&if(not is_nil(opts[:smooth]), do: Map.put(&1, "smooth", opts[:smooth]), else: &1))
      |> then(
        &if(sys_prompt not in [nil, ""], do: Map.put(&1, "system_prompt", sys_prompt), else: &1)
      )

    sock.send_text.(Jason.encode!(header))
    Enum.each(blocks, fn block -> sock.send_binary.(block) end)
    sock.send_text.(@eos)

    frames = sock.recv_all.(opts[:final_timeout_ms] || @default_final_timeout_ms)
    process_confucius_frames(frames, sock, "", [])
  end

  defp process_confucius_frames([], _sock, seg, acc) do
    acc = if seg != "", do: [%{"type" => "final", "text" => seg} | acc], else: acc
    Enum.reverse(acc)
  end

  defp process_confucius_frames([{:close, 1000, _} | _], _sock, seg, acc) do
    acc = if seg != "", do: [%{"type" => "final", "text" => seg} | acc], else: acc
    Enum.reverse(acc)
  end

  defp process_confucius_frames([{:close, @close_bad_secret_key, _} | _], _sock, _seg, acc) do
    Enum.reverse([
      %{
        "type" => "error",
        "code" => @close_bad_secret_key,
        "message" =>
          "Confucius4 rejected the secret key (close 4401) — check CONFUCIUS4_SECRET_KEY"
      }
      | acc
    ])
  end

  defp process_confucius_frames([{:close, code, reason} | _], _sock, _seg, acc) do
    suffix = if reason in [nil, ""], do: "", else: ": #{reason}"

    Enum.reverse([
      %{
        "type" => "error",
        "code" => code,
        "message" => "Confucius4 connection closed (#{code}#{suffix})"
      }
      | acc
    ])
  end

  defp process_confucius_frames([{:timeout, ms} | _], _sock, _seg, acc) do
    Enum.reverse([
      %{
        "type" => "error",
        "message" => "Confucius4 did not close the stream within #{ms} ms of end-of-stream"
      }
      | acc
    ])
  end

  defp process_confucius_frames([{:text, raw} | rest], sock, seg, acc) do
    case PCM.parse_frame(raw) do
      {:ok, %{"status" => "error"}} ->
        if is_function(sock[:close], 1), do: sock.close.(1000)

        Enum.reverse([
          %{"type" => "error", "message" => "Confucius4 server returned an error"} | acc
        ])

      {:ok, %{"msg" => msg}} when is_map(msg) ->
        {seg, acc} =
          case msg["text"] do
            t when is_binary(t) and t != "" ->
              {seg <> t, [%{"type" => "delta", "text" => t} | acc]}

            _ ->
              {seg, acc}
          end

        {seg, acc} =
          if msg["reset"] == true do
            acc2 = if seg != "", do: [%{"type" => "final", "text" => seg} | acc], else: acc
            {"", [%{"type" => "turn-end"} | acc2]}
          else
            {seg, acc}
          end

        process_confucius_frames(rest, sock, seg, acc)

      _ ->
        process_confucius_frames(rest, sock, seg, acc)
    end
  end

  @impl true
  def transcribe(opts, params) do
    pcm = PCM.wav_to_target_pcm(params["audio"])

    events =
      transcribe_stream(opts, [pcm], Map.put(params, "sampleRate", PCM.target_sample_rate()))

    case Enum.find(events, &(&1["type"] == "error")) do
      %{"message" => msg} = ev ->
        raise Error, message: msg, status: ev["code"] || 0

      nil ->
        text =
          events
          |> Enum.filter(&(&1["type"] == "final"))
          |> Enum.map_join("", & &1["text"])

        %{"text" => text}
    end
  end
end

defmodule Molecule.AiSpeech.LLM do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-speech-llm`.
  """
  @behaviour Molecule.AiSpeech

  defmodule Error do
    defexception [:message, :error_key]
  end

  def name, do: "llm"

  def audio_media_type(nil), do: "audio/wav"

  def audio_media_type(filename) when is_binary(filename) do
    ext = filename |> Path.extname() |> String.downcase() |> String.trim_leading(".")

    case ext do
      "wav" -> "audio/wav"
      e when e in ["mp3", "mpga", "mpeg"] -> "audio/mpeg"
      e when e in ["m4a", "mp4"] -> "audio/mp4"
      "aac" -> "audio/aac"
      e when e in ["ogg", "oga", "opus"] -> "audio/ogg"
      "webm" -> "audio/webm"
      "flac" -> "audio/flac"
      _ -> "audio/wav"
    end
  end

  def system_prompt(opts \\ %{}) do
    lines = [
      "You are a speech-to-text engine. Transcribe EXACTLY the words spoken in the audio.",
      "- Output only the transcript: no commentary, no markdown fences, no preamble.",
      "- Transcribe in the language spoken; do not translate, summarize or correct the speaker.",
      "- Inaudible words become a single \"?\" each — never guess a plausible word.",
      "- If the audio contains no speech, return an empty response."
    ]

    lines =
      if opts[:diarize] || opts["diarize"] do
        base =
          lines ++
            [
              "- Label who is speaking: start every line with \"speaker_<n>: \" where speakers are numbered 0, 1, 2, … in the order they first speak, and start a new line whenever the speaker changes."
            ]

        max_sp = opts[:max_speakers] || opts["maxSpeakers"]
        if max_sp, do: base ++ ["- There are at most #{max_sp} speakers."], else: base
      else
        lines
      end

    instr = opts[:instructions] || opts["instructions"]
    lines = if instr not in [nil, ""], do: lines ++ ["- #{instr}"], else: lines
    Enum.join(lines, "\n")
  end

  def user_prompt(lang \\ nil, ctx \\ nil) do
    "Transcribe this audio." <>
      if(lang not in [nil, ""], do: ~s( The speech is expected to be in "#{lang}".), else: "") <>
      if(ctx not in [nil, ""], do: " Context and spellings to expect: #{ctx}", else: "")
  end

  def parse_speaker_lines(text) when is_binary(text) do
    lines = String.split(text, ~r/\r?\n/)

    segments =
      Enum.reduce(lines, [], fn raw_line, acc ->
        trimmed = String.trim(raw_line)

        if trimmed == "" do
          acc
        else
          case Regex.run(~r/^\**\s*speaker[_\s-]?(\d+)\s*\**\s*:\s*(.*)$/i, trimmed) do
            [_, num, body] ->
              id = length(acc)

              acc ++
                [
                  %{
                    "id" => id,
                    "start" => 0,
                    "end" => 0,
                    "text" => String.trim(body),
                    "speaker" => "speaker_#{num}"
                  }
                ]

            nil ->
              case List.pop_at(acc, -1) do
                {nil, _} ->
                  acc

                {last, init} ->
                  joined =
                    if last["text"] == "", do: trimmed, else: last["text"] <> " " <> trimmed

                  init ++ [Map.put(last, "text", joined)]
              end
          end
        end
      end)

    segments
  end

  @impl true
  def transcribe(opts, params) do
    fmt = params["responseFormat"] || "json"

    if fmt in ["srt", "vtt"] do
      raise "The llm speech provider cannot produce '#{fmt}' — a chat model returns no timings"
    end

    {mod, ref} = opts[:ai] || Molecule.AI.provider!()
    bytes = params["audio"]
    lang = params["language"] || opts[:language]
    media_type = audio_media_type(params["filename"])
    max_tokens = opts[:max_output_tokens] || max(1024, min(32_000, ceil(byte_size(bytes) / 64)))

    sys =
      system_prompt(%{
        diarize: params["diarize"] == true,
        max_speakers: params["maxSpeakers"],
        instructions: opts[:instructions]
      })

    req =
      %{
        system: sys,
        messages: [
          %{
            role: "user",
            content: [
              %{type: "audio", mediaType: media_type, data: Base.encode64(bytes)},
              %{type: "text", text: user_prompt(lang, params["prompt"])}
            ]
          }
        ],
        maxTokens: max_tokens
      }
      |> then(
        &if(params["model"] || opts[:model],
          do: Map.put(&1, :model, params["model"] || opts[:model]),
          else: &1
        )
      )
      |> then(
        &if(not is_nil(params["temperature"]),
          do: Map.put(&1, :temperature, params["temperature"]),
          else: &1
        )
      )

    answer =
      mod.chat(ref, req)
      |> Enum.reduce([], fn
        %{type: "text", content: t}, acc ->
          [t | acc]

        %{"type" => "text", "content" => t}, acc ->
          [t | acc]

        %{type: "error"} = e, _ ->
          raise Error,
            message: "Transcription model error: #{e[:message] || "unknown error"}",
            error_key: e[:errorKey]

        %{"type" => "error"} = e, _ ->
          raise Error,
            message: "Transcription model error: #{e["message"] || "unknown error"}",
            error_key: e["errorKey"]

        _, acc ->
          acc
      end)
      |> Enum.reverse()
      |> IO.iodata_to_binary()
      |> String.trim()

    cleaned =
      case Regex.run(~r/^```[a-zA-Z]*\n([\s\S]*?)\n```$/, answer) do
        [_, inner] -> inner
        _ -> answer
      end

    base =
      if params["diarize"] == true do
        segs = parse_speaker_lines(cleaned)

        if segs != [] do
          %{"text" => Enum.map_join(segs, "\n", & &1["text"]), "segments" => segs}
        else
          %{"text" => cleaned}
        end
      else
        %{"text" => cleaned}
      end

    if lang not in [nil, ""], do: Map.put(base, "language", lang), else: base
  end
end

defmodule Molecule.AiSpeech.NemoSpeech do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-speech-nemo-speech`.
  """
  @behaviour Molecule.AiSpeech
  alias Molecule.AiMedia.Helpers
  alias Molecule.AiSpeech.PCM

  @default_url "http://127.0.0.1:8080"
  @default_timeout_ms 300_000
  @default_final_timeout_ms 30_000
  @max_diarization_speakers 8

  defmodule Error do
    defexception [:message, :status, :code, :cause]
  end

  def name, do: "nemo-speech"
  def streaming_append_only?, do: false
  def default_url, do: @default_url
  def max_diarization_speakers, do: @max_diarization_speakers

  def speaker_label(nil), do: nil
  def speaker_label(n) when is_integer(n) and n >= 0, do: "speaker_#{n}"

  def speaker_label(s) when is_binary(s) do
    case Regex.run(~r/^(?:speaker[_\s-]?)?(\d+)$/i, String.trim(s)) do
      [_, digits] -> "speaker_#{String.to_integer(digits)}"
      _ -> nil
    end
  end

  def speaker_label(_), do: nil

  def segments_from_words(words) when is_list(words) do
    words
    |> Enum.reduce([], fn w, acc ->
      sp = w["speaker"]
      word_text = w["word"] || w["text"] || ""

      case acc do
        [prev | rest] ->
          if Map.get(prev, "speaker") == sp do
            merged = %{
              prev
              | "end" => w["end"] || prev["end"],
                "text" => String.trim("#{prev["text"]} #{word_text}")
            }

            [merged | rest]
          else
            seg =
              %{
                "id" => length(acc),
                "start" => w["start"] || 0,
                "end" => w["end"] || 0,
                "text" => word_text
              }
              |> then(&if(sp, do: Map.put(&1, "speaker", sp), else: &1))

            [seg | acc]
          end

        [] ->
          seg =
            %{
              "id" => 0,
              "start" => w["start"] || 0,
              "end" => w["end"] || 0,
              "text" => word_text
            }
            |> then(&if(sp, do: Map.put(&1, "speaker", sp), else: &1))

          [seg]
      end
    end)
    |> Enum.reverse()
    |> Enum.with_index()
    |> Enum.map(fn {seg, idx} -> Map.put(seg, "id", idx) end)
  end

  @impl true
  def transcribe(opts, params) do
    validate_max_speakers!(params["maxSpeakers"])
    fmt = params["responseFormat"] || "verbose_json"

    if params["diarize"] == true and fmt != "verbose_json" do
      raise "diarize requires responseFormat 'verbose_json' (got '#{fmt}') — the server only returns speakers there"
    end

    cfg = resolve_config(opts)
    wav = PCM.to_target_wav(params["audio"])
    model = params["model"] || opts[:default_model]

    parts =
      [{:file, "file", "audio.wav", "audio/wav", wav}, {:field, "response_format", fmt}] ++
        if(model, do: [{:field, "model", model}], else: []) ++
        if(params["language"], do: [{:field, "language", params["language"]}], else: []) ++
        if(params["diarize"] == true, do: [{:field, "diarization", "true"}], else: [])

    resp = post_multipart!(cfg, "/v1/audio/transcriptions", parts, opts)

    if fmt in ["text", "srt", "vtt"] do
      %{"text" => to_string(resp.body)}
    else
      data = Jason.decode!(to_string(resp.body))

      words =
        if is_list(data["words"]) do
          Enum.map(data["words"], fn w ->
            sp = speaker_label(w["speaker"])
            if sp, do: Map.put(w, "speaker", sp), else: Map.delete(w, "speaker")
          end)
        else
          nil
        end

      base = %{"text" => data["text"] || ""}

      if is_list(words) do
        base
        |> Map.put("words", words)
        |> Map.put("segments", segments_from_words(words))
      else
        base
      end
    end
  end

  @impl true
  def diarize(opts, params) do
    validate_max_speakers!(params["maxSpeakers"])
    cfg = resolve_config(opts)
    wav = PCM.to_target_wav(params["audio"])
    parts = [{:file, "file", "audio.wav", "audio/wav", wav}]
    resp = post_multipart!(cfg, "/v1/audio/diarizations", parts, opts)
    data = Jason.decode!(to_string(resp.body))

    segs =
      (data["segments"] || [])
      |> Enum.map(fn s ->
        %{
          "start" => s["start"],
          "end" => s["end"],
          "speaker" => speaker_label(s["speaker"]) || "speaker_unknown"
        }
      end)
      |> Enum.sort_by(& &1["start"])

    %{"segments" => segs}
  end

  @impl true
  def transcribe_stream(opts, audio_chunks, params \\ %{}) do
    cfg = resolve_config(opts)
    ws_url = PCM.to_websocket_url(cfg.base_url) <> "/v1/audio/transcriptions/realtime"

    headers =
      if cfg.api_key not in [nil, ""], do: [{"authorization", "Bearer #{cfg.api_key}"}], else: []

    sample_rate = params["sampleRate"] || PCM.target_sample_rate()
    blocks = PCM.to_target_blocks(audio_chunks, sample_rate, 3200)

    socket_factory =
      opts[:socket_factory] ||
        raise(Error, message: "No WebSocket socket_factory configured for NeMo-Speech")

    sock = socket_factory.(ws_url, headers)
    timeout_ms = opts[:final_timeout_ms] || @default_final_timeout_ms

    case sock.recv_one.(timeout_ms) do
      {:text, raw} ->
        case PCM.parse_frame(raw) do
          {:ok, %{"type" => "session.created"}} ->
            if is_map(opts[:session_update]) do
              sock.send_text.(
                Jason.encode!(Map.put(opts[:session_update], "type", "session.update"))
              )
            end

            Enum.each(blocks, fn b -> sock.send_binary.(b) end)
            sock.send_text.(Jason.encode!(%{"type" => "input_audio_buffer.commit"}))
            frames = sock.recv_all.(timeout_ms)
            process_nemo_frames(frames, sock, [])

          _ ->
            [%{"type" => "error", "message" => "no session.created within #{timeout_ms} ms"}]
        end

      _ ->
        [%{"type" => "error", "message" => "no session.created within #{timeout_ms} ms"}]
    end
  end

  defp process_nemo_frames([], _sock, acc), do: Enum.reverse(acc)

  defp process_nemo_frames([{:timeout, ms} | _], _sock, acc) do
    Enum.reverse([
      %{
        "type" => "error",
        "message" => "NeMo-Speech sent no completed transcription within #{ms} ms"
      }
      | acc
    ])
  end

  defp process_nemo_frames([{:text, raw} | rest], sock, acc) do
    case PCM.parse_frame(raw) do
      {:ok, %{"type" => "conversation.item.input_audio_transcription.delta"} = ev} ->
        txt = ev["delta"] || ev["text"] || ""
        process_nemo_frames(rest, sock, [%{"type" => "partial", "text" => txt} | acc])

      {:ok, %{"type" => "conversation.item.input_audio_transcription.completed"} = ev} ->
        txt = ev["transcript"] || ev["text"] || ""

        item =
          %{"type" => "final", "text" => txt}
          |> then(&if(ev["words"], do: Map.put(&1, "words", ev["words"]), else: &1))

        if is_function(sock[:close], 1), do: sock.close.(1000)
        Enum.reverse([item | acc])

      {:ok, ev} when is_map(ev) ->
        if ev["type"] == "error" or not is_nil(ev["error"]) do
          msg = get_in(ev, ["error", "message"]) || ev["message"] || "unknown error"

          Enum.reverse([
            %{"type" => "error", "message" => "NeMo-Speech realtime error: #{msg}"} | acc
          ])
        else
          process_nemo_frames(rest, sock, acc)
        end

      _ ->
        process_nemo_frames(rest, sock, acc)
    end
  end

  defp process_nemo_frames([_ | rest], sock, acc), do: process_nemo_frames(rest, sock, acc)

  defp validate_max_speakers!(nil), do: :ok

  defp validate_max_speakers!(v) when is_integer(v) and v >= 1 and v <= @max_diarization_speakers,
    do: :ok

  defp validate_max_speakers!(v) when is_integer(v) and v > @max_diarization_speakers do
    raise "maxSpeakers #{v} exceeds the diarizer's limit of #{@max_diarization_speakers} speakers"
  end

  defp validate_max_speakers!(v) do
    raise "maxSpeakers must be a positive integer, got #{inspect(v)}"
  end

  defp resolve_config(opts) do
    base =
      (opts[:base_url] || System.get_env("NEMO_SPEECH_URL") || @default_url)
      |> Helpers.strip_base_url()

    %{
      base_url: base,
      api_key: opts[:api_key] || System.get_env("NEMO_SPEECH_API_KEY"),
      timeout_ms: opts[:timeout_ms] || @default_timeout_ms
    }
  end

  defp post_multipart!(cfg, path, parts, opts) do
    {ct, body} = Helpers.encode_multipart(parts)

    headers =
      [{"content-type", ct}] ++
        if(cfg.api_key not in [nil, ""],
          do: [{"authorization", "Bearer #{cfg.api_key}"}],
          else: []
        )

    args =
      [
        method: :post,
        url: cfg.base_url <> path,
        headers: headers,
        body: body,
        redirect: false,
        retry: false,
        receive_timeout: cfg.timeout_ms,
        decode_body: false
      ] ++ Keyword.take(opts, [:plug])

    case Helpers.req_send(args) do
      {:error, msg} ->
        raise Error,
          message: "NeMo-Speech server unreachable at #{cfg.base_url}: #{msg}",
          status: 0

      {:ok, resp} when resp.status in 200..299 ->
        resp

      {:ok, resp} ->
        raw = to_string(resp.body)

        {detail, code} =
          case Jason.decode(raw) do
            {:ok, %{"error" => %{"message" => m} = err}} when is_binary(m) -> {m, err["type"]}
            _ -> {if(String.length(raw) in 1..199, do: raw, else: "HTTP #{resp.status}"), nil}
          end

        raise Error, message: "NeMo-Speech error: #{detail}", status: resp.status, code: code
    end
  end
end

defmodule Molecule.AiSpeech.Whistle do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-ai-speech-whistle`.
  """
  @behaviour Molecule.AiSpeech

  @languages ~w(en de fr es it nl pl)
  @sample_rate 16_000
  @max_clip_seconds 30
  @default_engine_url "https://huggingface.co/Cactus-Compute/needle3/resolve/main/wasm/needle.js"
  @default_weights_url "https://huggingface.co/Cactus-Compute/whistle/resolve/main/whistle.cact"

  defmodule EngineError do
    defexception [:code, :message, :cause]
  end

  defmodule WavError do
    defexception [:code, :message]
  end

  def name, do: "whistle"
  def streaming_append_only?, do: true
  def languages, do: @languages
  def sample_rate, do: @sample_rate
  def max_clip_seconds, do: @max_clip_seconds
  def default_engine_url, do: @default_engine_url
  def default_weights_url, do: @default_weights_url

  def resolve_language(nil), do: nil
  def resolve_language(""), do: nil

  def resolve_language(lang) when is_binary(lang) do
    primary = lang |> String.split("-") |> List.first() |> String.downcase()

    if primary in @languages do
      primary
    else
      raise "Whistle transcribes en, de, fr, es, it, nl, pl — not '#{lang}' (use @molecule/api-ai-speech-openai for other languages)"
    end
  end

  def normalize_keywords(nil), do: nil

  def normalize_keywords(list) when is_list(list) do
    joined = Enum.map_join(list, "\n", &to_string/1)
    if joined == "", do: nil, else: joined
  end

  def normalize_keywords(str) when is_binary(str) do
    if str == "", do: nil, else: str
  end

  def validate_engine_paths!(opts) do
    ep = opts[:engine_path] || System.get_env("NEEDLE_ENGINE_PATH")
    wp = opts[:wasm_path] || System.get_env("NEEDLE_WASM_PATH")

    if (ep not in [nil, ""] and wp in [nil, ""]) or (ep in [nil, ""] and wp not in [nil, ""]) do
      raise "enginePath and wasmPath must be set together (local needle.js and needle.wasm)"
    end

    :ok
  end

  def decode_wav_to_mono_16k(bytes) when is_binary(bytes) do
    if byte_size(bytes) < 12 or binary_part(bytes, 0, 4) != "RIFF" or
         binary_part(bytes, 8, 4) != "WAVE" do
      raise WavError, code: "not-wav", message: "Input is not a RIFF/WAVE file."
    end

    parsed = parse_wav(bytes, 12, %{fmt: nil, channels: 0, sample_rate: 0, bits: 0, data: nil})

    cond do
      is_nil(parsed.fmt) or is_nil(parsed.data) ->
        raise WavError, code: "truncated", message: "WAV file is missing fmt or data chunk."

      parsed.sample_rate < 4000 or parsed.sample_rate > 384_000 ->
        raise WavError,
          code: "unsupported-format",
          message: "Unsupported WAV sample rate #{parsed.sample_rate}."

      parsed.fmt == 1 and parsed.bits in [8, 16, 24, 32] and parsed.channels >= 1 ->
        floats = decode_int_pcm(parsed.data, parsed.bits, parsed.channels)
        resample_linear(floats, parsed.sample_rate, @sample_rate)

      parsed.fmt == 3 and parsed.bits == 32 and parsed.channels >= 1 ->
        floats = decode_float32_pcm(parsed.data, parsed.channels)
        resample_linear(floats, parsed.sample_rate, @sample_rate)

      true ->
        raise WavError,
          code: "unsupported-format",
          message: "Unsupported WAV format #{parsed.fmt} (#{parsed.bits}-bit)."
    end
  end

  defp parse_wav(bytes, offset, acc) when offset + 8 > byte_size(bytes), do: acc

  defp parse_wav(bytes, offset, acc) do
    id = binary_part(bytes, offset, 4)
    <<size::unsigned-little-32>> = binary_part(bytes, offset + 4, 4)
    body = offset + 8

    acc =
      case id do
        "fmt " when body + 16 <= byte_size(bytes) ->
          <<fmt::unsigned-little-16, ch::unsigned-little-16, sr::unsigned-little-32,
            _br::unsigned-little-32, _al::unsigned-little-16,
            bps::unsigned-little-16>> =
            binary_part(bytes, body, 16)

          %{acc | fmt: fmt, channels: ch, sample_rate: sr, bits: bps}

        "data" when body <= byte_size(bytes) ->
          len = min(size, byte_size(bytes) - body)
          %{acc | data: binary_part(bytes, body, len)}

        _ ->
          acc
      end

    parse_wav(bytes, body + size + rem(size, 2), acc)
  end

  defp decode_int_pcm(data, bits, channels) do
    bps = div(bits, 8)
    frame_bytes = bps * channels
    frames = div(byte_size(data), frame_bytes)
    usable = binary_part(data, 0, frames * frame_bytes)

    decode_frames(usable, bits, channels, [])
  end

  defp decode_frames(<<>>, _bits, _ch, acc), do: Enum.reverse(acc)

  defp decode_frames(bin, bits, ch, acc) do
    {sum, rest} = read_int_channels(bin, bits, ch, 0.0)
    decode_frames(rest, bits, ch, [sum / ch | acc])
  end

  defp read_int_channels(bin, _bits, 0, sum), do: {sum, bin}

  defp read_int_channels(<<u::unsigned-8, rest::binary>>, 8, ch, sum) do
    read_int_channels(rest, 8, ch - 1, sum + (u - 128) / 128.0)
  end

  defp read_int_channels(<<s::signed-little-16, rest::binary>>, 16, ch, sum) do
    read_int_channels(rest, 16, ch - 1, sum + s / 32_768.0)
  end

  defp read_int_channels(<<b0, b1, b2, rest::binary>>, 24, ch, sum) do
    <<s::signed-little-24>> = <<b0, b1, b2>>
    read_int_channels(rest, 24, ch - 1, sum + s / 8_388_608.0)
  end

  defp read_int_channels(<<s::signed-little-32, rest::binary>>, 32, ch, sum) do
    read_int_channels(rest, 32, ch - 1, sum + s / 2_147_483_648.0)
  end

  defp decode_float32_pcm(data, channels) do
    frame_bytes = 4 * channels
    frames = div(byte_size(data), frame_bytes)
    usable = binary_part(data, 0, frames * frame_bytes)
    decode_f32_frames(usable, channels, [])
  end

  defp decode_f32_frames(<<>>, _ch, acc), do: Enum.reverse(acc)

  defp decode_f32_frames(bin, ch, acc) do
    {sum, rest} = read_f32_channels(bin, ch, 0.0)
    decode_f32_frames(rest, ch, [sum / ch | acc])
  end

  defp read_f32_channels(bin, 0, sum), do: {sum, bin}

  defp read_f32_channels(<<f::float-little-32, rest::binary>>, ch, sum) do
    read_f32_channels(rest, ch - 1, sum + f)
  end

  def resample_linear(samples, from_rate, to_rate \\ @sample_rate) do
    cond do
      samples == [] or from_rate == to_rate ->
        samples

      true ->
        tuple = List.to_tuple(samples)
        in_len = tuple_size(tuple)
        out_len = max(1, round(in_len * to_rate / from_rate))
        ratio = from_rate / to_rate

        for i <- 0..(out_len - 1) do
          pos = i * ratio
          idx = trunc(pos)
          frac = pos - idx
          s0 = elem(tuple, min(idx, in_len - 1))
          s1 = elem(tuple, min(idx + 1, in_len - 1))
          s0 + (s1 - s0) * frac
        end
    end
  end

  @impl true
  def transcribe(opts, params) do
    validate_engine_paths!(opts)
    lang = resolve_language(params["language"] || opts[:default_language])
    keywords = normalize_keywords(params["prompt"] || opts[:default_keywords])
    floats = decode_wav_to_mono_16k(params["audio"])
    duration = length(floats) / @sample_rate
    window_size = @sample_rate * @max_clip_seconds
    windows = Enum.chunk_every(floats, window_size)

    engine =
      opts[:engine] ||
        raise(EngineError,
          code: "load-failed",
          message:
            "No Whistle engine loaded (pass :engine or configure local needle WASM worker)."
        )

    {texts, segments, words} =
      windows
      |> Enum.with_index()
      |> Enum.reduce({[], [], []}, fn {win, idx}, {ts, segs, ws} ->
        offset = idx * @max_clip_seconds
        res = engine.transcribe.(win, lang, keywords, params["timestamps"] == true)
        txt = String.trim(res["text"] || "")
        ts = if txt != "", do: ts ++ [txt], else: ts

        segs =
          segs ++
            Enum.map(res["segments"] || [], fn s ->
              Map.merge(s, %{
                "start" => (s["start"] || 0) + offset,
                "end" => (s["end"] || 0) + offset
              })
            end)

        ws =
          ws ++
            Enum.map(res["words"] || [], fn w ->
              Map.merge(w, %{
                "start" => (w["start"] || 0) + offset,
                "end" => (w["end"] || 0) + offset
              })
            end)

        {ts, segs, ws}
      end)

    %{
      "text" => Enum.join(texts, " "),
      "duration" => duration
    }
    |> then(&if(lang, do: Map.put(&1, "language", lang), else: &1))
    |> then(&if(segments != [], do: Map.put(&1, "segments", segments), else: &1))
    |> then(&if(words != [], do: Map.put(&1, "words", words), else: &1))
  end

  @impl true
  def transcribe_stream(opts, audio_chunks, params \\ %{}) do
    validate_engine_paths!(opts)
    lang = resolve_language(params["language"] || opts[:default_language])
    sr = params["sampleRate"] || @sample_rate

    if not is_number(sr) or sr <= 0 do
      raise "Whistle streaming needs a finite, positive sampleRate (got #{inspect(sr)})."
    end

    engine =
      opts[:engine] ||
        raise(EngineError, code: "load-failed", message: "No Whistle engine loaded.")

    raw = audio_chunks |> Enum.map(&IO.iodata_to_binary/1) |> IO.iodata_to_binary()
    usable = binary_part(raw, 0, div(byte_size(raw), 2) * 2)
    floats = for <<s::signed-little-16 <- usable>>, do: s / 32_768.0
    resampled = resample_linear(floats, sr, @sample_rate)
    blocks = Enum.chunk_every(resampled, @sample_rate)

    {events, committed, _last_pending} =
      Enum.reduce(blocks, {[], "", ""}, fn block, {evs, comm, last_pend} ->
        pass = engine.stream_process.(block, lang)
        t = String.trim(pass["text"] || "")
        p = String.trim(pass["pending"] || "")

        {evs, comm} =
          if t != "" do
            next_comm = if comm == "", do: t, else: comm <> " " <> t
            {evs ++ [%{"type" => "delta", "text" => t}], next_comm}
          else
            {evs, comm}
          end

        {evs, last_pend} =
          if p != "" and p != last_pend do
            {evs ++ [%{"type" => "partial", "text" => p}], p}
          else
            {evs, last_pend}
          end

        {evs, comm, last_pend}
      end)

    stop_res = engine.stream_stop.()
    tail_text = String.trim(stop_res["text"] || "")

    {events, committed} =
      if tail_text != "" do
        next_comm = if committed == "", do: tail_text, else: committed <> " " <> tail_text
        {events ++ [%{"type" => "delta", "text" => tail_text}], next_comm}
      else
        {events, committed}
      end

    if committed != "" do
      events ++ [%{"type" => "final", "text" => committed}]
    else
      events
    end
  end
end
