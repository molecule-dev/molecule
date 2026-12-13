# frozen_string_literal: true

require_relative 'bond'

module Molecule
  # Optional reads return nil. Required reads explain which bond must be installed.
  module Interface
    def configure_interface(type, missing:)
      @type = type
      @missing = missing
      Bond.expect_bond(type)
    end

    def provider=(instance)
      Bond.bond(@type, instance)
    end

    def provider = Bond.get(@type)
    def provider? = Bond.bonded?(@type)

    def require_provider
      provider || raise(Bond::ConfigurationError, @missing)
    end
  end

  # Some AI interfaces require explicit selection once several providers exist.
  module NamedInterface
    include Interface

    def reject_ambiguity(message)
      @ambiguity = message
    end

    def register(name, instance)
      Bond.bond(@type, name, instance)
      return if Bond.bonded?(@type)

      Bond.bond(@type, instance)
      @promoted = true
    end

    def provider=(instance)
      super
      @promoted = false
    end

    def providers = Bond.get_all(@type)
    def provider_by_name(name) = Bond.get(@type, name)
    def provider?(name = nil) = name ? Bond.bonded?(@type, name) : !provider.nil?

    def provider
      selected = super
      return if selected && @promoted && @ambiguity && providers.size > 1
      return selected if selected

      named = providers
      named.values.first if named.size == 1
    end

    def require_provider
      selected = provider
      return selected if selected

      raise Bond::ConfigurationError, @ambiguity if @ambiguity && providers.size > 1

      super
    end
  end
end
