# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-agent-run.
  module AgentRun
    extend Interface

    configure_interface 'agent-runtime',
                        missing: 'Agent runtime provider not configured. Bond an ' \
                                 'agent-runtime provider first (e.g. @molecule/api-agent-runtime-claude-code).'
  end
end
