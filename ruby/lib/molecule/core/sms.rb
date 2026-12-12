# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-sms.
  module Sms
    extend Core

    bond_type 'sms', error: "SMS provider not configured. Bond one first using bond('sms', provider)."

    def self.send(to, message, options = nil)
      provider.send(to, message, options)
    end

    def self.send_bulk(messages)
      provider.send_bulk(messages)
    end

    def self.get_status(message_id)
      provider.get_status(message_id)
    end
  end
end
