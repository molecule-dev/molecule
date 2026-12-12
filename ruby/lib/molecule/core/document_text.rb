# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-document-text.
  module DocumentText
    extend Core

    bond_type 'document-text', error: 'Document text provider not configured. Call setProvider() first.'

    def self.extract_document_text(input, options = nil)
      provider.extract(input, options)
    end
  end
end
