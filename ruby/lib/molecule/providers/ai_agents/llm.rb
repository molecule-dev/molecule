# frozen_string_literal: true

require_relative '../../interfaces/ai'
require_relative 'llm/errors'
require_relative 'llm/helpers'
require_relative 'llm/runner'

module Molecule
  module Providers
    module AiAgents
      # Default LLM-backed AI agents provider over the bonded @molecule/api-ai chat provider.
      class LLM
        NOT_FOUND_DEFAULT = 'AI provider "{{name}}" is not bonded.'

        def self.provider = @provider ||= new

        def name = 'llm'

        def run(input)
          opts = input.transform_keys(&:to_sym)
          tool_limit, max_steps = LlmHelpers.validate_input!(opts)
          LlmRunSession.new(provider: resolve_ai(opts[:provider]), input: opts, max_steps:, tool_limit:).execute
        end

        private

        def resolve_ai(provider_name)
          ai = provider_name ? Molecule::Ai.provider_by_name(provider_name) : Molecule::Ai.require_provider
          return ai if ai

          raise I18n.t('ai-agents.error.aiProviderNotFound', { name: provider_name.to_s }, default: NOT_FOUND_DEFAULT)
        end
      end
    end
  end
end
