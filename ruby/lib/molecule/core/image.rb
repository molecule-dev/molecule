# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-image.
  module Image
    extend Core

    bond_type 'image', error: 'Image provider not configured. Call setProvider() first.'

    def self.resize(input, options)
      provider.resize(input, options)
    end

    def self.crop(input, options)
      provider.crop(input, options)
    end

    def self.convert(input, format, quality = nil)
      provider.convert(input, format, quality)
    end

    def self.thumbnail(input, size)
      provider.thumbnail(input, size)
    end

    def self.optimize(input, options = nil)
      provider.optimize(input, options)
    end

    def self.get_metadata(input)
      provider.get_metadata(input)
    end

    def self.rotate(input, options)
      unless provider.respond_to?(:rotate)
        raise Bond::ConfigurationError, 'The bonded image provider does not support rotation.'
      end

      provider.rotate(input, options)
    end

    def self.flip(input)
      unless provider.respond_to?(:flip)
        raise Bond::ConfigurationError, 'The bonded image provider does not support flip.'
      end

      provider.flip(input)
    end

    def self.flop(input)
      unless provider.respond_to?(:flop)
        raise Bond::ConfigurationError, 'The bonded image provider does not support flop.'
      end

      provider.flop(input)
    end
  end
end
