# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ai-vector-store.
  module AiVectorStore
    extend Interface

    configure_interface 'ai-vector-store',
                        missing: 'AIVectorStore provider not configured. Bond a ai-vector-store provider first.'
  end
end
