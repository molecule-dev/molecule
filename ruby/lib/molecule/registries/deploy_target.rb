# frozen_string_literal: true

require_relative 'named'

module Molecule
  # Deploy targets are individually addressable by slot.
  module DeployTarget
    extend Named

    TYPE = 'deploy-target'

    def self.provider(name) = optional_provider(name)

    def self.missing(name)
      "No deploy target is bonded as '#{name}'. Bond one with setProvider('#{name}', provider)."
    end
  end
end
