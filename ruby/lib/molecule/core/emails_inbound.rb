# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Reply dispatch is available only when the bonded provider advertises support.
  module EmailsInbound
    extend Core

    bond_type 'emails-inbound', error: 'Inbound-emails provider not configured. Bond one first using ' \
                                       "bond('emails-inbound', provider)."

    def self.parse_webhook_payload(headers, body) = provider.parse_webhook_payload(headers, body)
    def self.verify_signature(headers, body) = provider.verify_signature(headers, body)

    def self.supports_reply
      current = provider
      current.respond_to?(:reply_to) && current.supports_reply
    end

    def self.reply_to(email, reply)
      current = provider
      unless current.respond_to?(:reply_to) && current.supports_reply
        raise Bond::ConfigurationError, 'Bonded inbound-emails provider does not support reply dispatch. ' \
                                        'Use the outbound @molecule/api-emails bond instead.'
      end

      current.reply_to(email, reply)
    end
  end
end
