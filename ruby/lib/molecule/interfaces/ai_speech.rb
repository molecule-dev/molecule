# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ai-speech.
  module AiSpeech
    extend Interface

    configure_interface 'ai-speech',
                        missing: 'AISpeech provider not configured. Bond a ai-speech provider first.'
  end
end
