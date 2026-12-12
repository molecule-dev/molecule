# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ai-agents.
  module AiAgents
    extend NamedInterface

    configure_interface 'ai-agents',
                        missing: 'AI agents provider not configured. Bond an ai-agents provider first.'
    reject_ambiguity 'Multiple named AI agents providers are bonded and no default was ' \
                     'set. Use getProviderByName(name) to select one.'
  end
end
