defmodule Molecule.AI do
  use Molecule.ProviderRegistry, "ai"

  def estimate_image_input_tokens({provider, opts}, image) do
    if Code.ensure_loaded?(provider) and
         function_exported?(provider, :estimate_image_input_tokens, 2) do
      case provider.estimate_image_input_tokens(opts, image) do
        %{known: true, upperBoundTokens: n} = v when is_number(n) and n >= 0 -> v
        %{"known" => true, "upperBoundTokens" => n} = v when is_number(n) and n >= 0 -> v
        _ -> %{known: false}
      end
    else
      %{known: false}
    end
  end

  def estimate_image_input_tokens(nil, _), do: %{known: false}

  def chat(params) do
    {provider, opts} = provider!()
    provider.chat(opts, params)
  end

  def chat(name, params) do
    {provider, opts} = Molecule.Bond.fetch!("ai", name)
    provider.chat(opts, params)
  end

  def events(fun) do
    Stream.flat_map([:start], fn _ ->
      case fun.() do
        {:ok, events} ->
          events

        {:error, _} ->
          [
            %{
              type: "error",
              message: Molecule.Locales.messages!("ai", "en")["ai.error.apiError"],
              errorKey: "ai.error.apiError"
            }
          ]
      end
    end)
  end

  def done(usage) do
    %{
      type: "done",
      usage: %{
        inputTokens: usage["input_tokens"] || usage["prompt_tokens"] || 0,
        outputTokens: usage["output_tokens"] || usage["completion_tokens"] || 0
      }
    }
  end
end

defmodule Molecule.AI.Anthropic do
  @behaviour Molecule.AI
  @impl true
  def chat(opts, params) do
    Molecule.AI.events(fn ->
      with {:ok, token} <- Molecule.Services.credential(opts, "ANTHROPIC_API_KEY") do
        data = %{
          model: params[:model] || "claude-opus-5-5",
          messages: params.messages,
          max_tokens: params[:maxTokens] || 4096,
          stream: false
        }

        data = if params[:system], do: Map.put(data, :system, params.system), else: data

        case Molecule.Services.request(opts,
               method: :post,
               url: "https://api.anthropic.com/v1/messages",
               headers: [{"x-api-key", token}, {"anthropic-version", "2023-06-01"}],
               json: data
             ) do
          {:ok, %{"content" => blocks} = body} ->
            events =
              Enum.flat_map(blocks, fn
                %{"type" => "text", "text" => text} ->
                  [%{type: "text", content: text}]

                %{"type" => "thinking", "thinking" => text} ->
                  [%{type: "thinking", content: text}]

                %{"type" => "tool_use", "id" => id, "name" => name, "input" => input} ->
                  [%{type: "tool_use", id: id, name: name, input: input}]

                _ ->
                  []
              end)

            {:ok, events ++ [Molecule.AI.done(body["usage"] || %{})]}

          _ ->
            {:error, :provider}
        end
      end
    end)
  end
end

defmodule Molecule.AI.Compatible do
  @behaviour Molecule.AI
  @providers %{
    "openai" => {"OPENAI_API_KEY", "https://api.openai.com/v1"},
    "deepseek" => {"DEEPSEEK_API_KEY", "https://api.deepseek.com/v1"},
    "xai" => {"XAI_API_KEY", "https://api.x.ai/v1"},
    "moonshot" => {"MOONSHOT_API_KEY", "https://api.moonshot.ai/v1"},
    "alibaba" => {"DASHSCOPE_API_KEY", "https://dashscope-us.aliyuncs.com/compatible-mode/v1"},
    "zhipu" => {"ZHIPU_API_KEY", "https://api.z.ai/api/paas/v4"}
  }
  @defaults %{
    "openai" => "gpt-6-luna",
    "deepseek" => "deepseek-flash",
    "alibaba" => "qwen4-max",
    "moonshot" => "kimi-k3.1-pro-highspeed",
    "xai" => "grok-4.7",
    "zhipu" => "glm-5.4"
  }
  def providers, do: Map.keys(@providers)

  def list_models(name) do
    {key, base} = Map.fetch!(@providers, name)

    with {:ok, token} <- Molecule.Services.credential([], key),
         {:ok, %{"data" => models}} when is_list(models) <-
           Molecule.Services.request([], url: base <> "/models", auth: {:bearer, token}) do
      {:ok, Enum.map(models, & &1["id"])}
    else
      {:error, reason} -> {:error, reason}
      _ -> {:error, :invalid_response}
    end
  end

  @impl true
  def chat(opts, %{messages: messages} = params) do
    model = params[:model] || opts[:default_model] || Map.fetch!(@defaults, opts[:provider])

    messages =
      if params[:system] in [nil, ""],
        do: messages,
        else: [%{role: "system", content: params.system} | messages]

    {key, base} = Map.fetch!(@providers, Keyword.fetch!(opts, :provider))

    Molecule.AI.events(fn ->
      with {:ok, token} <- Molecule.Services.credential(opts, key) do
        body =
          %{model: model, messages: messages, stream: false}
          |> Map.merge(Map.take(params, [:temperature]))

        body = if params[:maxTokens], do: Map.put(body, :max_tokens, params.maxTokens), else: body

        case Molecule.Services.request(opts,
               url: base <> "/chat/completions",
               method: :post,
               auth: {:bearer, token},
               json: body
             ) do
          {:ok, %{"choices" => [%{"message" => %{"content" => text}} | _]} = response}
          when is_binary(text) ->
            {:ok, [%{type: "text", content: text}, Molecule.AI.done(response["usage"] || %{})]}

          _ ->
            {:error, :provider}
        end
      end
    end)
  end
end
