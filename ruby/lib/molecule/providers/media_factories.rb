# frozen_string_literal: true

require_relative 'speech/openai'
require_relative 'speech/elevenlabs'
require_relative 'embeddings/openai'
require_relative 'embeddings/gemini'

module Molecule
  # Register media adapters lazily alongside the managed service adapters.
  module Providers
    MEDIA_FACTORIES = {
      'ai-embeddings-openai' => [:'ai-embeddings', -> { Embeddings::OpenAI.new }],
      'ai-embeddings-gemini' => [:'ai-embeddings', -> { Embeddings::Gemini.new }],
      'ai-speech-openai' => [:'ai-speech', -> { Speech::OpenAI.new }],
      'ai-speech-elevenlabs' => [:'ai-speech', -> { Speech::ElevenLabs.new }]
    }.freeze
  end
end
