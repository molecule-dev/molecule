# frozen_string_literal: true

require_relative '../bond'

module Molecule
  # Named slots are independent. Adding a provider never changes the default.
  module Named
    def register(name, instance)
      Bond.bond(self::TYPE, name, instance)
    end

    def optional_provider(name) = Bond.get(self::TYPE, name)
    def provider?(name) = Bond.bonded?(self::TYPE, name)
    def providers = Bond.get_all(self::TYPE)

    def require_provider(name)
      optional_provider(name) || raise(Bond::ConfigurationError, missing(name))
    end
  end
end
