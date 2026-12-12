# frozen_string_literal: true

require_relative '../bond'

module Molecule
  # Broadcast is a destination, never a valid agent ID.
  module Paracrine
    BROADCAST = '*'
    AGENT_ID = /\A[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}\z/
    MISSING = 'No paracrine store is bonded. Bond one with setProvider(provider) — ' \
              '@molecule/api-paracrine-file is the zero-config local one.'

    def self.agent_id?(value) = value.is_a?(String) && AGENT_ID.match?(value)

    def self.provider=(instance)
      Bond.bond(:paracrine, instance)
    end

    def self.provider = Bond.get(:paracrine)
    def self.provider? = Bond.bonded?(:paracrine)
    def self.require_provider = provider || raise(Bond::ConfigurationError, MISSING)
  end
end
