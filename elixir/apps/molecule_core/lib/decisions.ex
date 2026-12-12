defmodule Molecule.AiDecisions.Error do
  defexception [:message, :status]
end

defmodule Molecule.AiDecisions.SystemOne do
  @moduledoc "Typed decisions over System One and Intern-Decision transports."
  alias Molecule.AiDecisions.Error
  @intern "intern-decision"
  @defaults %{
    "kev" => {"Kev", "KEV", "http://localhost:8008", "kev-latest", 255},
    "jeff" => {"Jeff", "JEFF", "http://localhost:8000", "jeff-latest", 26},
    "jev" => {"Jev", "TYPESAFE", "https://api.typesafe.ai", "jev-latest", nil},
    "laya" => {"Laya", "LAYA", "http://localhost:8000", nil, nil},
    @intern => {"Intern-Decision", "INTERN_DECISION", "http://127.0.0.1:7860", nil, 62}
  }

  def decide(name, opts, input) do
    {label, env, default, model, limit} = Map.fetch!(@defaults, name)

    url =
      opts[:base_url] ||
        System.get_env(if(name == "jev", do: "TYPESAFE_BASE_URL", else: env <> "_URL")) || default

    key = opts[:api_key] || System.get_env(env <> "_API_KEY")
    questions = input["questions"]
    images = input["images"] || []

    if is_nil(input["state"]),
      do: raise(ArgumentError, "ai-decisions: decide() requires a `state`")

    unless is_map(questions) and map_size(questions) > 0,
      do: raise(ArgumentError, "ai-decisions: decide() requires at least one question")

    if images != [] and name not in ["jeff", @intern],
      do:
        invalid(
          name,
          "#{label} reads text only, so `images` is not supported. Bond @molecule/api-ai-decisions-intern-decision or @molecule/api-ai-decisions-llm (over a vision model) to ask about images."
        )

    if name == "jev" and key in [nil, ""],
      do:
        invalid(
          name,
          "TYPESAFE_API_KEY is not set. Create a key at typesafe.ai, or bond @molecule/api-ai-decisions-laya to self-host."
        )

    if name == @intern and map_size(questions) > 16,
      do:
        invalid(
          name,
          "#{map_size(questions)} questions passed; Intern-Decision answers at most 16 per request. Split them across calls."
        )

    max_options = if name in ["jeff", "kev"], do: opts[:max_options] || limit, else: limit

    wire =
      Map.new(questions, fn {id, q} ->
        if max_options, do: validate(name, label, id, q, max_options)
        {id, question(id, q)}
      end)

    model = if name != @intern, do: input["model"] || opts[:model] || model
    body = %{"state" => input["state"], "questions" => wire}
    body = if model in [nil, ""], do: body, else: Map.put(body, "model", model)
    body = if images == [], do: body, else: Map.put(body, "images", encode_images(name, images))
    path = if name == @intern, do: "/v1/decisions", else: "/v1/systemone"
    headers = if key in [nil, ""], do: %{}, else: %{"authorization" => "Bearer " <> key}
    headers = if opts[:headers], do: Map.merge(headers, opts[:headers].()), else: headers
    timeout = opts[:timeout_ms] || if(name == "kev", do: 120_000, else: :infinity)

    args =
      [
        method: :post,
        url: String.trim_trailing(url, "/") <> path,
        headers: headers,
        json: body,
        retry: false,
        redirect: false,
        decode_body: false,
        receive_timeout: timeout
      ] ++ Keyword.take(opts, [:plug])

    response = post(args, label, 0)
    decode(questions, response, input["minConfidence"])
  end

  defp invalid(name, msg), do: raise(ArgumentError, "ai-decisions-#{name}: " <> msg)
  defp validate(_, _, _, %{"type" => "yesNo"}, _), do: :ok

  defp validate(name, label, id, q, limit) do
    score = q["type"] == "score"
    count = Enum.count(q["criteria"] || [])
    {low, high} = if score and name == "jeff", do: {2, 10}, else: {1, limit}

    if count not in low..high do
      units = if score and name != @intern, do: "score levels", else: "options"

      extra =
        if !score and name != @intern,
          do: " Shortlist the options first, or split the question.",
          else: ""

      invalid(
        name,
        "question \"#{id}\" has #{count} #{units}; #{label} answers #{low}–#{high}." <> extra
      )
    end
  end

  defp encode_images(name, images) do
    {types, limit, service} =
      if name == "jeff",
        do: {~w(image/png image/jpeg image/webp), 4, "jeff-serve"},
        else: {~w(image/png image/jpeg image/webp image/gif), 8, "the service"}

    if length(images) > limit,
      do: invalid(name, "#{length(images)} images passed; #{service} accepts at most #{limit}.")

    {result, total} =
      Enum.map_reduce(images, 0, fn %{"mimeType" => type, "data" => data}, sum ->
        if type not in types,
          do:
            invalid(
              name,
              "image type \"#{type}\" is not supported; use #{Enum.join(types, ", ")}."
            )

        if name == "jeff" do
          {"data:#{type};base64,#{data}", sum}
        else
          clean = String.replace(data, ~r/\s+/, "")

          bytes =
            div(byte_size(clean) * 3, 4) -
              min(2, byte_size(clean) - byte_size(String.trim_trailing(clean, "=")))

          if bytes not in 1..12_582_912,
            do: invalid(name, "each image must be 1 byte to 12 MB (got #{bytes} bytes).")

          {%{"type" => type, "data" => data}, sum + bytes}
        end
      end)

    if total > 33_554_432,
      do:
        invalid(
          name,
          "images total #{total} bytes; the service accepts at most 32 MB per request."
        )

    result
  end

  def question(_, %{"type" => type} = q) when type in ["choice", "score"],
    do: Map.take(q, ~w(type instructions criteria))

  def question(_, %{"type" => "yesNo"} = q) do
    criteria =
      for {k, v} <- q["criteria"] || %{},
          k in ["yes", "no"],
          v not in [nil, ""],
          into: %{},
          do: {to_string(k == "yes"), v}

    wire = Map.put(Map.take(q, ["instructions"]), "type", "noul")
    if criteria == %{}, do: wire, else: Map.put(wire, "criteria", criteria)
  end

  def question(id, q),
    do: raise(ArgumentError, "ai-decisions: question \"#{id}\" has unknown type \"#{q["type"]}\"")

  def decode(questions, body, min_confidence) do
    answers =
      Map.new(questions, fn {id, q} ->
        wire = get_in(body, ["answers", id])

        unless is_map(wire),
          do:
            raise(
              ArgumentError,
              "ai-decisions: the provider returned no answer for question \"#{id}\""
            )

        result = answer(id, q, wire)

        {id,
         if(is_number(min_confidence),
           do: Map.put(result, "lowConfidence", result["confidence"] < min_confidence),
           else: result
         )}
      end)

    result = %{"answers" => answers}

    result =
      if is_binary(body["model"]), do: Map.put(result, "model", body["model"]), else: result

    if u = body["usage"],
      do:
        Map.put(result, "usage", %{
          "inputTokens" => num(u["input_tokens"]),
          "outputTokens" => num(u["output_tokens"])
        }),
      else: result
  end

  defp num(x) when is_number(x), do: x
  defp num(_), do: 0
  defp prob(x), do: min(1, max(0, num(x)))

  defp answer(_, %{"type" => "choice", "criteria" => choices}, wire) do
    labels = Map.keys(choices)
    probs = Map.new(labels, fn k -> {k, prob(get_in(wire, ["probabilities", k]))} end)

    key =
      if wire["choice"] in labels,
        do: wire["choice"],
        else: Enum.max_by(labels, &probs[&1], fn -> "" end)

    %{
      "type" => "choice",
      "choice" => key,
      "probabilities" => probs,
      "confidence" => probs[key] || 0
    }
  end

  defp answer(_, %{"type" => "score", "criteria" => levels}, wire) do
    probs =
      Enum.with_index(levels, fn _, i -> prob(get_in(wire, ["probabilities", to_string(i)])) end)

    {confidence, index} = Enum.max_by(Enum.with_index(probs), &elem(&1, 0), fn -> {0, 0} end)

    score =
      if is_number(wire["score"]), do: wire["score"], else: Enum.sum(Enum.with_index(probs, &*/2))

    %{
      "type" => "score",
      "score" => score,
      "level" => index,
      "probabilities" => probs,
      "confidence" => confidence
    }
  end

  defp answer(id, _, wire) do
    unless is_number(wire["noul"]),
      do:
        raise(
          ArgumentError,
          "ai-decisions: the provider's answer to \"#{id}\" has no noul probability"
        )

    p = prob(wire["noul"])
    %{"type" => "yesNo", "answer" => p >= 0.5, "probability" => p, "confidence" => max(p, 1 - p)}
  end

  def post(args, label, attempt, refresh \\ nil) do
    request =
      if refresh, do: Keyword.update!(args, :headers, &Map.merge(&1, refresh.())), else: args

    %{status: status, body: text} = res = Req.request!(request)

    cond do
      status in 200..299 ->
        case Jason.decode(text) do
          {:ok, data} ->
            data

          {:error, e} when label == "Liquid d1" ->
            raise Error,
              status: 502,
              message:
                "#{label} decision request failed (502): 2xx response with a non-JSON body (HTTP #{status}): #{Exception.message(e)}"

          {:error, e} ->
            raise e
        end

      status in [429, 502, 503, 504, 529] and attempt < 3 ->
        delay =
          case Float.parse(List.first(Req.Response.get_header(res, "retry-after"), "")) do
            {s, ""} when s > 0 -> min(10_000, round(s * 1000))
            _ -> 250 * Integer.pow(2, attempt)
          end

        Process.sleep(delay)
        post(args, label, attempt + 1, refresh)

      true ->
        detail =
          case Jason.decode(text) do
            {:ok, %{"detail" => d}} when is_binary(d) ->
              d

            {:ok, %{"detail" => list}}
            when is_list(list) and label not in ["Jev", "Laya", "Liquid d1"] ->
              Enum.map_join(list, "; ", fn item ->
                [Enum.join(item["loc"] || [], "."), item["msg"]]
                |> Enum.reject(&(&1 in [nil, ""]))
                |> Enum.join(": ")
              end)

            {:ok, %{"error" => %{"message" => d}}} when is_binary(d) ->
              d

            _ ->
              if String.length(text) in 1..299, do: text, else: "HTTP #{status}"
          end

        raise Error,
          status: status,
          message: "#{label} decision request failed (#{status}): #{detail}"
    end
  end
end

for {mod, name} <- [
      {Molecule.AiDecisions.Jeff, "jeff"},
      {Molecule.AiDecisions.Kev, "kev"},
      {Molecule.AiDecisions.Jev, "jev"},
      {Molecule.AiDecisions.Laya, "laya"},
      {Molecule.AiDecisions.InternDecision, "intern-decision"}
    ] do
  defmodule mod do
    @behaviour Molecule.AiDecisions
    @name name
    def name, do: @name
    @impl true
    def decide(opts, input), do: Molecule.AiDecisions.SystemOne.decide(@name, opts, input)
  end
end

defmodule Molecule.AiDecisions.LiquidD1 do
  @behaviour Molecule.AiDecisions
  alias Molecule.AiDecisions.SystemOne
  @types ~w(image/jpeg image/png image/webp image/gif)
  def name, do: "liquid-d1"
  @impl true
  def decide(opts, input) do
    key = opts[:api_key] || System.get_env("LIQUID_API_KEY")
    base = opts[:base_url] || System.get_env("LIQUID_BASE_URL") || "https://api.liquid.ai"

    local =
      String.trim_trailing(
        opts[:decisions_url] || System.get_env("LIQUID_DECISIONS_URL", ""),
        "/"
      )

    model = input["model"] || opts[:model] || "d1"
    images = input["images"] || []
    questions = input["questions"]

    if is_nil(input["state"]),
      do: raise(ArgumentError, "ai-decisions: decide() requires a `state`")

    unless is_map(questions) and map_size(questions) > 0,
      do: raise(ArgumentError, "ai-decisions: decide() requires at least one question")

    if images != [] and model == "d1:free",
      do:
        invalid(
          "model 'd1:free' does not accept images (it is text-only); use model 'd1', or self-host d1-3B with LIQUID_DECISIONS_URL."
        )

    for {id, %{"type" => "score", "criteria" => levels}} <- questions,
        length(levels) not in 2..10 do
      invalid(
        "score question \"#{id}\" has #{length(levels)} levels; d1 answers 2–10, lowest first."
      )
    end

    if length(images) > 8,
      do: invalid("#{length(images)} images passed; the API accepts at most 8.")

    encoded =
      for image <- images do
        if image["mimeType"] not in @types,
          do:
            invalid(
              "image type \"#{image["mimeType"]}\" is not supported; use #{Enum.join(@types, ", ")}."
            )

        if image["data"] in [nil, ""],
          do: invalid("each image needs base64 `data` (no `data:` URL prefix).")

        %{content_type: image["mimeType"], base64: image["data"]}
      end

    if local == "" and key in [nil, ""],
      do:
        invalid(
          "LIQUID_API_KEY is not set. Create a key at console.liquid.ai (Dashboard > API Keys), or set LIQUID_DECISIONS_URL to a llama-server running d1 (llama-server -hf LiquidAI/d1-3B-GGUF:Q8_0) to self-host without a key."
        )

    url =
      if local == "",
        do: String.trim_trailing(base, "/") <> "/decisions/v1/systemone",
        else: local <> "/v1/systemone"

    body = %{
      model: model,
      state: input["state"],
      questions: Map.new(questions, fn {id, q} -> {id, SystemOne.question(id, q)} end)
    }

    body = if encoded == [], do: body, else: Map.put(body, :images, encoded)
    headers = if key in [nil, ""], do: %{}, else: %{"authorization" => "Bearer " <> key}

    args =
      [
        method: :post,
        url: url,
        json: body,
        headers: headers,
        retry: false,
        redirect: false,
        decode_body: false,
        receive_timeout: opts[:timeout_ms] || 30_000
      ] ++ Keyword.take(opts, [:plug])

    response = SystemOne.post(args, "Liquid d1", 0, opts[:headers])
    SystemOne.decode(questions, response, input["minConfidence"])
  end

  defp invalid(msg), do: raise(ArgumentError, "ai-decisions-liquid-d1: " <> msg)
end
