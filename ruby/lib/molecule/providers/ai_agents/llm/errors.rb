# frozen_string_literal: true

module Molecule
  module Providers
    module AiAgents
      # Typed error carrying partial token usage and steps from a failed agent run.
      class AgentRunError < StandardError
        attr_reader :usage, :steps, :cause_error

        def initialize(message, usage, steps, cause: nil)
          @usage = usage
          @steps = steps
          @cause_error = cause
          super(message)
        end

        def name = 'AgentRunError'
      end
    end
  end
end
