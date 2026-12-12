# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ai-embeddings.
  module AiEmbeddings
    extend Interface

    configure_interface 'ai-embeddings',
                        missing: 'AIEmbeddings provider not configured. Bond a ai-embeddings provider first.'
  end
end
