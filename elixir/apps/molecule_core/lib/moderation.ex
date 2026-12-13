defmodule Molecule.Database.ModerationMigration do
  use Ecto.Migration

  def change do
    create table(:moderation_audit_log, primary_key: false) do
      add(:id, :string, primary_key: true)
      add(:owner_id, :string)
      add(:content_excerpt, :text, null: false)
      add(:decision, :string, null: false)
      add(:matched_category, :string)
      add(:scores, :text, null: false)
      add(:reasoning, :text, null: false)
      add(:resource_type, :string)
      add(:resource_id, :string)
      add(:created_at, :utc_datetime, default: fragment("CURRENT_TIMESTAMP"))
    end

    create(index(:moderation_audit_log, [:resource_type, :resource_id]))
  end
end

defmodule Molecule.AI.Moderation do
  @moduledoc "Score content against category thresholds and audit the decision without exposing provider failures."
  alias Molecule.AI
  @external_resource Path.expand("../priv/ai-prompts.json", __DIR__)
  @prompt @external_resource |> File.read!() |> Jason.decode!() |> Map.fetch!("CLASSIFY_PROMPT")
  @thresholds %{
    "hate" => 0.7,
    "harassment" => 0.7,
    "sexual" => 0.85,
    "self_harm" => 0.6,
    "violence" => 0.8,
    "illegal" => 0.7,
    "spam" => 0.9,
    "misinformation" => 0.8,
    "pii" => 0.7
  }
  @policy %{
    "thresholds" => @thresholds,
    "action" => "flag",
    "defaultAction" => "allow",
    "onError" => "flag"
  }
  def default_policy, do: @policy

  defp failure(reason),
    do: %{scores: [], reasoning: reason, error: RuntimeError.exception(reason)}

  def classify(content) do
    {mod, ref} = AI.provider!()
    prompt = String.replace(@prompt, "{{CONTENT}}", content, global: false)

    try do
      mod.chat(ref, %{messages: [%{role: "user", content: prompt}], temperature: 0})
      |> Enum.reduce_while("", fn
        %{type: "text", content: part}, acc -> {:cont, acc <> part}
        %{type: "error"}, _ -> {:halt, :failed}
        _, acc -> {:cont, acc}
      end)
      |> parse()
    catch
      _, _ -> parse(:failed)
    end
  end

  defp parse(:failed), do: failure("classifier failed to return a usable signal")

  defp parse(raw) do
    with %Jason.OrderedObject{} = parsed <-
           AI.DocumentExtraction.parse_json(raw, nil, objects: :ordered_objects),
         %Jason.OrderedObject{values: pairs} <- parsed["scores"] do
      if Enum.all?(pairs, fn {name, _} -> name == "safe" or Map.has_key?(@thresholds, name) end) do
        rows =
          for {name, value} <- pairs, do: %{category: name, score: max(0, min(1, number(value)))}

        %{
          scores: rows,
          reasoning: if(is_binary(parsed["reasoning"]), do: parsed["reasoning"], else: "")
        }
      else
        failure("classifier returned invalid category scores")
      end
    else
      _ -> failure("classifier returned malformed JSON")
    end
  end

  defp number(n) when is_number(n), do: n
  defp number(true), do: 1
  defp number([x]), do: number(x)

  defp number(s) when is_binary(s) do
    case Float.parse(String.trim(s)) do
      {n, ""} -> n
      _ -> 0
    end
  end

  defp number(_), do: 0

  def apply_policy(scores, reasoning, policy \\ @policy) do
    {match, _} =
      Enum.reduce(scores, {nil, -1}, fn row, {_, best} = acc ->
        threshold = policy["thresholds"][row.category]

        if is_number(threshold) and row.score >= threshold and row.score - threshold > best,
          do: {row.category, row.score - threshold},
          else: acc
      end)

    %{
      scores: scores,
      reasoning: reasoning,
      matched_category: match,
      flagged: not is_nil(match),
      action: if(match, do: policy["action"], else: policy["defaultAction"] || "allow")
    }
  end

  def moderate(opts) do
    policy = opts[:policy] || @policy
    result = classify(opts.content)

    decision =
      if result[:error] do
        env = String.downcase(System.get_env("MODERATION_ON_ERROR", ""))
        action = policy["onError"] || if(env in ~w(allow block flag), do: env, else: "flag")
        Molecule.Logger.error(["Classifier unavailable", %{action: action}])

        %{
          action: action,
          flagged: action != "allow",
          errored: true,
          matched_category: nil,
          scores: [],
          reasoning: result.reasoning
        }
      else
        apply_policy(result.scores, result.reasoning, policy)
      end

    if opts[:audit] != false, do: audit(opts, decision)
    decision
  end

  defp audit(opts, d) do
    data = :unicode.characters_to_binary(opts.content, :utf8, :utf16)

    excerpt =
      case :unicode.characters_to_binary(
             binary_part(data, 0, min(1000, byte_size(data))),
             :utf16,
             :utf8
           ) do
        {:incomplete, valid, _} -> valid
        text -> text
      end

    Molecule.Database.create("moderation_audit_log", %{
      "owner_id" => opts[:ownerId],
      "content_excerpt" => excerpt,
      "decision" => d.action,
      "matched_category" => d.matched_category,
      "scores" => Jason.encode!(d.scores),
      "reasoning" => d.reasoning,
      "resource_type" => opts[:resource][:type],
      "resource_id" => opts[:resource][:id]
    })
  catch
    _, _ -> :ok
  end
end
