# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ai-classification.
  module AiClassification
    extend NamedInterface

    configure_interface 'ai-classification',
                        missing: 'AI classification provider not configured. Bond an ai-classification provider first.'
  end
end
