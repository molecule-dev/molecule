# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ai-image-generation.
  module AiImageGeneration
    extend Interface

    configure_interface 'ai-image-generation',
                        missing: 'AIImageGeneration provider not configured. Bond a ' \
                                 'ai-image-generation provider first.'
  end
end
