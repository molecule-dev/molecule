# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-hotels.
  module Hotels
    extend Core

    bond_type 'hotels', error: "Hotels provider not configured. Bond one first using bond('hotels', provider)."

    def self.search_hotels(criteria)
      provider.search_hotels(criteria)
    end

    def self.get_hotel_offers(hotel_id, criteria)
      provider.get_hotel_offers(hotel_id, criteria)
    end

    def self.book_hotel(offer_id, guest_info)
      provider.book_hotel(offer_id, guest_info)
    end
  end
end
