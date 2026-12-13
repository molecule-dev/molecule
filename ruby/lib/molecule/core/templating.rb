# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-templating.
  module Templating
    extend Core

    bond_type 'templating', error: 'Template provider not configured. Call setProvider() first.'

    def self.render(template, data, options = nil)
      provider.render(template, data, options)
    end

    def self.compile(template)
      provider.compile(template)
    end

    def self.render_compiled(compiled, data)
      provider.render_compiled(compiled, data)
    end

    def self.register_helper(name, handler)
      provider.register_helper(name, handler)
      nil
    end

    def self.register_partial(name, template)
      provider.register_partial(name, template)
      nil
    end
  end
end
