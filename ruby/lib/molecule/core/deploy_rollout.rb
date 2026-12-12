# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Operations for the optional deploy-rollout service.
  module DeployRollout
    extend Core

    bond_type 'deploy-rollout', required: false,
                                error: 'No deploy-rollout provider set. Bond one ' \
                                       '(e.g. @molecule/api-deploy-rollout-default) at startup.'

    def self.run_rollout(options)
      provider.run(options)
    end

    def self.run_in_place_rollout(options)
      provider.run_in_place(options)
    end
  end
end
