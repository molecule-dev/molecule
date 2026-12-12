# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-nutrition-database.
  module NutritionDatabase
    extend Core

    bond_type 'nutrition-database',
              error: 'Nutrition-database provider not configured. ' \
                     "Bond one first using bond('nutrition-database', provider)."

    def self.search_food(query, options = nil)
      provider.search_food(query, options)
    end

    def self.get_food_by_barcode(barcode)
      provider.get_food_by_barcode(barcode)
    end

    def self.get_food(id)
      provider.get_food(id)
    end
  end
end
