# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ai-translation.
  module AiTranslation
    extend Interface

    configure_interface 'ai-translation',
                        missing: 'AITranslation provider not configured. Bond a ai-translation provider first.'
  end
end
