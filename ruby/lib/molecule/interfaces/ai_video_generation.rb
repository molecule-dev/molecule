# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ai-video-generation.
  module AiVideoGeneration
    extend Interface

    configure_interface 'ai-video-generation',
                        missing: 'AIVideoGeneration provider not configured. Bond a ' \
                                 'ai-video-generation provider first.'
  end
end
