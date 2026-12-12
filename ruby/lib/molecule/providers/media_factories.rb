# frozen_string_literal: true

require_relative 'structured/classification'
require_relative 'structured/decisions'
require_relative 'structured/ocr'
require_relative 'structured/rag'
require_relative 'summaries/llm'
require_relative 'translations/llm'
require_relative 'translations/deepl'
require_relative 'translations/amazon'
require_relative 'translations/google'
require_relative 'images/openai'
require_relative 'images/minimax'
require_relative 'images/omni'
require_relative 'images/stability'
require_relative 'speech/openai'
require_relative 'speech/elevenlabs'
require_relative 'embeddings/openai'
require_relative 'embeddings/gemini'

module Molecule
  # Register media adapters lazily alongside the managed service adapters.
  module Providers
    MEDIA_FACTORIES = {
      'ocr-llm' => [:ocr, -> { Structured::Ocr.new }],
      'ai-rag-llm' => [:'ai-rag', -> { Structured::Rag.new }],
      'ai-decisions-llm' => [:'ai-decisions', -> { Structured::Decisions.new }],
      'ai-classification-llm' => [:'ai-classification', -> { Structured::Classification.new }],
      'ai-summarization-llm' => [:'ai-summarization', -> { Summaries::Llm.new }],
      'ai-translation-llm' => [:'ai-translation', -> { Translations::Llm.new }],
      'ai-translation-amazon' => [:'ai-translation', -> { Translations::Amazon.new }],
      'ai-translation-google' => [:'ai-translation', -> { Translations::Google.new }],
      'ai-translation-deepl' => [:'ai-translation', -> { Translations::DeepL.new }],
      'ai-image-generation-vllm-omni' => [:'ai-image-generation', -> { Images::Omni.new }],
      'ai-image-generation-minimax' => [:'ai-image-generation', -> { Images::MiniMax.new }],
      'ai-image-generation-stability' => [:'ai-image-generation', -> { Images::Stability.new }],
      'ai-image-generation-openai' => [:'ai-image-generation', -> { Images::OpenAI.new }],
      'ai-embeddings-openai' => [:'ai-embeddings', -> { Embeddings::OpenAI.new }],
      'ai-embeddings-gemini' => [:'ai-embeddings', -> { Embeddings::Gemini.new }],
      'ai-speech-openai' => [:'ai-speech', -> { Speech::OpenAI.new }],
      'ai-speech-elevenlabs' => [:'ai-speech', -> { Speech::ElevenLabs.new }]
    }.freeze
  end
end
