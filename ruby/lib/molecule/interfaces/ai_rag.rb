# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ai-rag.
  module AiRag
    extend NamedInterface

    configure_interface 'ai-rag',
                        missing: 'AI RAG provider not configured. Bond an ai-rag provider first.'
  end
end
