# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ai-summarization.
  module AiSummarization
    extend NamedInterface

    configure_interface 'ai-summarization',
                        missing: 'AI summarization provider not configured. Bond an AI summarization provider first.'
  end
end
