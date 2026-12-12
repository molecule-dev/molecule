# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-audit.
  module Audit
    extend Core

    bond_type 'audit', error: "Audit provider not configured. Bond one first using bond('audit', provider)."

    def self.log(entry)
      provider.log(entry)
    end

    def self.query(options)
      provider.query(options)
    end

    def self.audit_export(options, format)
      provider.export(options, format)
    end
  end
end
