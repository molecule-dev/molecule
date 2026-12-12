# frozen_string_literal: true

require_relative 'bond'

module Molecule
  # Each interface is loaded separately. Only a required interface loaded by the app
  # contributes an expectation to boot validation. Calls resolve the current provider.
  module Core
    def bond_type(type, error:, required: true)
      @type = type
      @missing = error
      Bond.expect_bond(type) if required
    end

    def provider=(provider)
      Bond.bond(@type, provider)
    end

    def provider
      Bond.require(@type)
    rescue Bond::ConfigurationError
      raise Bond::ConfigurationError, @missing
    end

    def provider? = Bond.bonded?(@type)

    def optional_provider
      define_singleton_method(:get_optional_provider) { Bond.get(@type) }
    end
  end
end
