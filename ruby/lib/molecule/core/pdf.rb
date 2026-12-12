# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-pdf.
  module Pdf
    extend Core

    bond_type 'pdf', error: 'PDF provider not configured. Call setProvider() first.'

    def self.from_html(html, options = nil)
      provider.from_html(html, options)
    end

    def self.from_template(template, data, options = nil)
      provider.from_template(template, data, options)
    end

    def self.merge(pdfs)
      provider.merge(pdfs)
    end

    def self.add_watermark(pdf, text, options = nil)
      provider.add_watermark(pdf, text, options)
    end

    def self.get_page_count(pdf)
      provider.get_page_count(pdf)
    end

    def self.get_metadata(pdf)
      unless provider.respond_to?(:get_metadata)
        raise Bond::ConfigurationError, 'The bonded PDF provider does not support metadata extraction.'
      end

      provider.get_metadata(pdf)
    end

    def self.to_images(pdf, options = nil)
      unless provider.respond_to?(:to_images)
        raise Bond::ConfigurationError, 'The bonded PDF provider does not support rendering to images.'
      end

      provider.to_images(pdf, options)
    end
  end
end
