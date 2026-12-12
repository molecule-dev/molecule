# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-text-provenance.
  module TextProvenance
    extend Core

    bond_type 'text-provenance',
              error: "Text provenance provider not configured. Bond one first using bond('text-provenance', provider)."

    def self.attribute_text(input)
      provider.attribute(input)
    end
  end
end
