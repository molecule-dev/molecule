# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-compliance.
  module Compliance
    extend Core

    bond_type 'compliance', error: 'Compliance provider not configured. Call setProvider() first.'

    def self.export_user_data(user_id, format = nil)
      provider.export_user_data(user_id, format)
    end

    def self.delete_user_data(user_id, options = nil)
      provider.delete_user_data(user_id, options)
    end

    def self.get_consent(user_id)
      provider.get_consent(user_id)
    end

    def self.set_consent(user_id, consent)
      provider.set_consent(user_id, consent)
    end

    def self.get_data_processing_log(user_id)
      provider.get_data_processing_log(user_id)
    end
  end
end
