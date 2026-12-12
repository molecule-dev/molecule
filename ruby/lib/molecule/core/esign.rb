# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-esign.
  module Esign
    extend Core

    bond_type 'esign', error: "E-signature provider not configured. Bond one first using bond('esign', provider)."

    def self.create_signature_request(input)
      provider.create_signature_request(input)
    end

    def self.get_signature_request(id)
      provider.get_signature_request(id)
    end

    def self.cancel_signature_request(id)
      provider.cancel_signature_request(id)
    end

    def self.get_signed_document(id)
      provider.get_signed_document(id)
    end

    def self.process_webhook(headers, body)
      provider.process_webhook(headers, body)
    end
  end
end
