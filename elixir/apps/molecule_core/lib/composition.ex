defmodule Molecule.AI.Composition do
  @moduledoc "Draft emails and generate and grade quizzes using the bonded AI provider."
  alias Molecule.AI.DocumentExtraction
  @external_resource Path.expand("../priv/ai-prompts.json", __DIR__)
  @templates @external_resource |> File.read!() |> Jason.decode!()

  defp render(template, values) do
    Enum.reduce(values, @templates[template], fn {key, v}, s ->
      String.replace(s, "{{" <> key <> "}}", to_string(v), global: false)
    end)
  end

  def compose_email(opts) do
    tone = opts[:tone] || "professional"
    length = opts[:length] || "medium"

    reply =
      if msg = opts[:inReplyTo] do
        "\nThis is a REPLY to the following message:\nFrom: #{msg[:from] || "(unknown)"}\nSubject: #{msg[:subject] || "(no subject)"}\n#{msg.body}\n"
      else
        ""
      end

    prompt =
      render("PROMPT_TEMPLATE", [
        {"SENDER", opts[:senderName] || "the user"},
        {"BRIEF", opts.brief},
        {"AUDIENCE", opts[:audience] || "a general professional audience"},
        {"TONE_LABEL", tone},
        {"TONE", @templates["TONE_GUIDANCE"][tone]},
        {"LENGTH_LABEL", length},
        {"LENGTH", @templates["LENGTH_GUIDANCE"][length]},
        {"REPLY_BLOCK", reply}
      ])

    raw = DocumentExtraction.complete(prompt, Map.take(opts, [:model]), 0.4)

    DocumentExtraction.parse_json(raw, %{
      "subject" => "(draft failed)",
      "body" => raw,
      "reasoning" => "malformed JSON"
    })
  end

  def generate_quiz(opts) do
    prompt =
      render("GENERATE_PROMPT", [
        {"COUNT", opts[:questionCount] || 5},
        {"TYPES", Enum.join(opts[:types] || ~w(multiple_choice short_answer), ", ")},
        {"DIFFICULTY", opts[:difficulty] || "medium"},
        {"SOURCE", opts.source}
      ])

    raw = DocumentExtraction.complete(prompt, Map.take(opts, [:model]), 0.3)

    case DocumentExtraction.parse_json(raw, nil) do
      nil -> %{"questions" => []}
      quiz -> quiz
    end
  end

  defp ordered(rows, keys) do
    for row <- rows do
      Jason.OrderedObject.new(for key <- keys, Map.has_key?(row, key), do: {key, row[key]})
    end
    |> Jason.encode!(pretty: true)
  end

  def grade_responses(opts) do
    questions = opts.quiz["questions"]

    prompt =
      render("GRADE_PROMPT", [
        {"ANSWER_KEY", ordered(questions, ~w(id type prompt answer options))},
        {"RESPONSES", ordered(opts.responses, ~w(question_id submitted))}
      ])

    raw = DocumentExtraction.complete(prompt, Map.take(opts, [:model]), 0.3)
    rows = DocumentExtraction.parse_json(raw, nil) || []
    total = length(questions)
    earned = Enum.sum(Enum.map(rows, &(&1["score"] || 0)))

    %{
      "responses" => rows,
      "earned" => floor(earned * 100 + 0.5) / 100,
      "total" => total,
      "percentage" => if(total == 0, do: 0, else: floor(earned / total * 100 + 0.5))
    }
  end
end
