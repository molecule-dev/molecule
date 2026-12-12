# frozen_string_literal: true

require_relative 'core'
require_relative 'providers/passwords'

module Molecule
  # The facade and each adapter honor the configured bcrypt work factor.
  module Password
    extend Core

    bond_type 'password', error: "No 'password' provider bonded. Bond one first using bond('password', provider)."

    def self.hash_password(value, rounds = nil)
      provider.hash_password(value, rounds || PasswordCost.default)
    end

    def self.compare(value, digest)
      provider.compare(value, digest)
    end
  end
end
