# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Provider-neutral content parsing and validation error detection.
  module Content
    extend Core

    bond_type 'content', error: "Content provider not configured. Bond one first using bond('content', provider)."

    def self.parse_content(input, options = nil) = provider.parse(input, options)
    def self.read_content_directory(dir, options = nil) = provider.read_directory(dir, options)

    def self.validation_error?(error)
      if error.is_a?(Hash)
        return (error[:code] || error['code']) == 'CONTENT_VALIDATION' && (error[:path] || error['path']).is_a?(String)
      end

      validation_exception?(error)
    end

    def self.validation_exception?(error)
      error.respond_to?(:code) && error.respond_to?(:path) && error.code == 'CONTENT_VALIDATION' &&
        error.path.is_a?(String)
    end
  end
end
