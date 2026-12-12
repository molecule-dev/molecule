# frozen_string_literal: true

require_relative 'rollout_grow'
require_relative 'rollout_in_place'

module Molecule
  module Providers
    module Deploy
      # Default provider-agnostic deploy-rollout state machine.
      class RolloutDefault
        def name = 'default'
        def run(options) = GrowThenShrink.new(options).run
        def run_in_place(options) = InPlaceRollout.new(options).run
      end
    end
  end
end
