# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-drug-database.
  module DrugDatabase
    extend Core

    bond_type 'drug-database',
              error: "Drug-database provider not configured. Bond one first using bond('drug-database', provider)."

    def self.search_drug(query)
      provider.search_drug(query)
    end

    def self.get_drug(id)
      provider.get_drug(id)
    end

    def self.check_interactions(drug_ids)
      provider.check_interactions(drug_ids)
    end

    def self.get_ndcs(drug_id)
      provider.get_ndcs(drug_id)
    end
  end
end
