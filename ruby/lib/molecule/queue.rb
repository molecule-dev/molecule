# frozen_string_literal: true

require_relative 'core'

module Molecule
  # Operations always resolve the currently bonded queue provider.
  module Queue
    extend Core

    bond_type 'queue', error: 'Queue provider not configured. Call setProvider() first.'

    def self.queue(name) = provider.queue(name)
    def self.send_message(name, **message) = queue(name).send_message(**message)
    def self.receive(name, **) = queue(name).receive(**)
    def self.subscribe(name, **, &) = queue(name).subscribe(**, &)
  end
end
