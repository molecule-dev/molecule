defmodule Molecule.AgentRun do
  use Molecule.ProviderRegistry, "agent-run"
end

defmodule Molecule.AiEmbeddings do
  use Molecule.ProviderRegistry, "ai-embeddings"
end

defmodule Molecule.AiImageGeneration do
  use Molecule.ProviderRegistry, "ai-image-generation"
end

defmodule Molecule.AiSpeech do
  use Molecule.ProviderRegistry, "ai-speech"
end

defmodule Molecule.AiTranslation do
  use Molecule.ProviderRegistry, "ai-translation"
end

defmodule Molecule.AiVectorStore do
  use Molecule.ProviderRegistry, "ai-vector-store"
end

defmodule Molecule.AiVideoGeneration do
  use Molecule.ProviderRegistry, "ai-video-generation"
end

defmodule Molecule.CodeSandbox do
  use Molecule.ProviderRegistry, "code-sandbox"
end

defmodule Molecule.Ocr do
  use Molecule.ProviderRegistry, "ocr"
end

defmodule Molecule.WebSearch do
  use Molecule.ProviderRegistry, "web-search"
end

defmodule Molecule.AiAgents do
  use Molecule.ProviderRegistry, "ai-agents"
end

defmodule Molecule.AiClassification do
  use Molecule.ProviderRegistry, "ai-classification"
end

defmodule Molecule.AiDecisions do
  use Molecule.ProviderRegistry, "ai-decisions"
end

defmodule Molecule.AiRag do
  use Molecule.ProviderRegistry, "ai-rag"
end

defmodule Molecule.AiSummarization do
  use Molecule.ProviderRegistry, "ai-summarization"
end

defmodule Molecule.Moderation do
  use Molecule.ProviderRegistry, "moderation"
  def set_classifier(provider), do: Bond.bond("content-classifier", provider)
  def classifier, do: Bond.get("content-classifier")
  def has_classifier?, do: Bond.bonded?("content-classifier")

  def classifier!,
    do:
      classifier() ||
        raise(
          ArgumentError,
          "Content classifier not configured. Bond one with setClassifier() (e.g. @molecule/api-content-moderation-openai)."
        )
end

defmodule Molecule.ProjectArchive do
  use Molecule.ProviderRegistry, "project-archive"
  def format_version, do: 3

  def set_external(%{"kind" => kind} = provider),
    do: Bond.bond("project-archive-external-state", kind, provider)

  def external, do: Bond.get_all("project-archive-external-state")
  def external(kind), do: Bond.get("project-archive-external-state", kind)
  def has_external?, do: map_size(external()) > 0
end

defmodule Molecule.Paracrine do
  use Molecule.ProviderRegistry, "paracrine"
  def broadcast, do: "*"

  def agent_id?(v),
    do: is_binary(v) and Regex.match?(~r/\A[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}\z/, v)
end

defmodule Molecule.Staging do
  use Molecule.ProviderRegistry, "staging"

  def branch_to_slug(branch, limit \\ 40) do
    slug =
      branch
      |> String.downcase()
      |> String.replace_prefix("refs/heads/", "")
      |> String.replace(~r/[^a-z0-9]+/u, "-")
      |> String.trim("-")

    n = if limit < 0, do: max(0, byte_size(slug) + limit), else: limit
    slug |> String.slice(0, n) |> String.trim_trailing("-")
  end
end

defmodule Molecule.Channel do
  use Molecule.ProviderRegistry, "channel"

  def provider!(name),
    do:
      by_name(name) ||
        raise(ArgumentError, ~s(Channel provider "#{name}" not configured. Bond it first.))
end
