# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # The first named channel becomes the default until explicitly replaced or removed.
  module Channel
    extend NamedInterface

    configure_interface 'channel', missing: 'Channel provider not configured. Bond a channel provider first.'

    def self.provider = Bond.get('channel')

    def self.require_provider_by_name(name)
      provider_by_name(name) ||
        raise(Bond::ConfigurationError, %(Channel provider "#{name}" not configured. Bond it first.))
    end
  end
end
