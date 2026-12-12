# frozen_string_literal: true

require_relative 'resource_input'

module Molecule
  # Only the authenticated session can set userId.
  class AddressInput < ResourceInput
    REQUIRED = %w[recipientName line1 city postalCode countryIso].freeze
    LIMITS = { 'label' => 100, 'recipientName' => 255, 'line1' => 255, 'line2' => 255, 'city' => 255,
               'region' => 255, 'postalCode' => 32 }.freeze

    def parse(action)
      if action == 'set_default'
        field('kind', :choice, choices: %w[shipping billing], required: true)
      else
        parse_fields(action == 'create')
      end
      @data.transform_keys(&:underscore)
    end

    def country(key, value)
      return unless string(key, value)

      size = value.encode('UTF-16LE').bytesize / 2
      if size != 2
        comparison = size < 2 ? 'small' : 'big'
        issue(key, "too_#{comparison}", "Too #{comparison}: expected string to have exactly 2 characters")
      end
      unless /\A[A-Za-z]{2}\z/.match?(value)
        issue(key, 'invalid_format', 'Invalid string: must match pattern /^[A-Za-z]{2}$/')
      end
      value.upcase
    end

    private

    def parse_fields(create)
      LIMITS.each do |key, max|
        field(key, :string, min: 1, max:, required: create && REQUIRED.include?(key))
      end
      field('countryIso', :country, required: create)
      field('phone', :string, min: 1, max: 64)
      field('isDefaultShipping', :boolean)
      field('isDefaultBilling', :boolean)
    end
  end
end
