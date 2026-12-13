# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-two-factor.
  module TwoFactor
    extend Core

    bond_type 'two-factor', error: "No 'two-factor' provider bonded. Bond one first using bond('two-factor', provider)."

    def self.generate_secret
      provider.generate_secret
    end

    def self.get_urls(params)
      provider.get_urls(params)
    end

    def self.verify(params)
      provider.verify(params)
    end
  end
end
