# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-web-content.
  module WebContent
    extend Core

    bond_type 'web-content', error: 'Web content provider not configured. Call setProvider() first.'

    def self.fetch_content(source, options = nil)
      provider.fetch(source, options)
    end

    def self.extract_content(source, options = nil)
      provider.extract(source, options)
    end
  end
end
