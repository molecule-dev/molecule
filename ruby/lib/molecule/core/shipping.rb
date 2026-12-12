# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-shipping.
  module Shipping
    extend Core

    bond_type 'shipping', error: "Shipping provider not configured. Bond one first using bond('shipping', provider)."

    def self.list_supported_carriers
      provider.list_supported_carriers
    end

    def self.create_shipment(shipment)
      provider.create_shipment(shipment)
    end

    def self.get_rates(shipment)
      provider.get_rates(shipment)
    end

    def self.create_label(shipment_id, rate)
      provider.create_label(shipment_id, rate)
    end

    def self.void_label(label_id)
      provider.void_label(label_id)
    end

    def self.track_package(carrier, tracking_number)
      provider.track_package(carrier, tracking_number)
    end
  end
end
