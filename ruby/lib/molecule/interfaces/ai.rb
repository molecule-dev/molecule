# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ai.
  module Ai
    extend NamedInterface

    configure_interface 'ai',
                        missing: 'AI provider not configured. Bond an AI provider first.'
    reject_ambiguity 'Multiple named AI providers are bonded and no default was set. Use ' \
                     'getProviderByName(name) to select one.'

    def self.estimate_image_input_tokens(provider, image)
      estimate = provider.estimate_image_input_tokens(image) if provider.respond_to?(:estimate_image_input_tokens)
      bound = estimate && estimate[:upper_bound_tokens]
      return { known: false } unless bound.is_a?(Numeric) && bound.finite? && bound >= 0 && estimate[:known] == true

      estimate
    end
  end
end
