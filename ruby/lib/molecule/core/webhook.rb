# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-webhook.
  module Webhook
    extend Core

    bond_type 'webhook', error: "Webhook provider not configured. Bond one first using bond('webhook', provider)."

    def self.register(url, events, options = nil)
      provider.register(url, events, options)
    end

    def self.unregister(webhook_id)
      provider.unregister(webhook_id)
    end

    def self.dispatch(event, payload)
      provider.dispatch(event, payload)
    end

    def self.list
      provider.list
    end

    def self.get_delivery_log(webhook_id, options = nil)
      provider.get_delivery_log(webhook_id, options)
    end

    def self.retry(delivery_id)
      provider.retry(delivery_id)
    end
  end
end
