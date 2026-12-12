# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-screenshots.
  module Screenshots
    extend Core

    bond_type 'screenshots', error: 'Screenshot provider not configured. Call setProvider() first.'

    def self.capture(source, options = nil)
      provider.capture(source, options)
    end
  end
end
