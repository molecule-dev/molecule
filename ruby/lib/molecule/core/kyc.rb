# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-kyc.
  module Kyc
    extend Core

    bond_type 'kyc', error: "KYC provider not configured. Bond one first using bond('kyc', provider).", required: false
    optional_provider

    def self.create_verification_session(options)
      provider.create_verification_session(options)
    end

    def self.get_verification_status(session_id)
      provider.get_verification_status(session_id)
    end

    def self.cancel_verification_session(session_id)
      provider.cancel_verification_session(session_id)
    end

    def self.process_webhook(headers, body)
      provider.process_webhook(headers, body)
    end
  end
end
