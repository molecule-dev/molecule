# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-ai-decisions.
  module AiDecisions
    extend NamedInterface

    configure_interface 'ai-decisions',
                        missing: 'AI decisions provider not configured. Bond an ' \
                                 'ai-decisions provider (Laya, Jev or the LLM bond) first.'
  end
end
