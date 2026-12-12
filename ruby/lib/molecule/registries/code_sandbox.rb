# frozen_string_literal: true

require_relative 'named'

module Molecule
  # Sandbox selection supports both an explicit default and independent named overrides.
  module CodeSandbox
    extend Named

    TYPE = 'code-sandbox' unless const_defined?(:TYPE, false)
    Bond.expect_bond(TYPE)

    def self.provider=(instance)
      Bond.bond(TYPE, instance)
    end

    def self.provider(name = nil) = optional_provider(name)
    def self.provider?(name = nil) = super
    def self.require_provider(name = nil) = super

    def self.missing(name)
      message = 'Code sandbox provider not configured. Bond a code-sandbox provider first.'
      name ? "#{message} (named provider: '#{name}')" : message
    end
  end
end
