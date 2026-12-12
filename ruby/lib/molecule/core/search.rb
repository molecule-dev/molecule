# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-search.
  module Search
    extend Core

    bond_type 'search', error: "Search provider not configured. Bond one first using bond('search', provider)."

    def self.create_index(name, schema = nil)
      provider.create_index(name, schema)
    end

    def self.delete_index(name)
      provider.delete_index(name)
    end

    def self.index(index_name, id, document)
      provider.index(index_name, id, document)
    end

    def self.bulk_index(index_name, documents)
      provider.bulk_index(index_name, documents)
    end

    def self.search(index_name, query)
      provider.search(index_name, query)
    end

    def self.delete_document(index_name, id)
      provider.delete(index_name, id)
    end

    def self.suggest(index_name, query, options = nil)
      provider.suggest(index_name, query, options)
    end

    def self.get_document(index_name, id)
      provider.get_document(index_name, id)
    end
  end
end
