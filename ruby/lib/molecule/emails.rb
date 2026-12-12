# frozen_string_literal: true

require_relative 'core'

module Molecule
  # The same envelope is passed to the active transport on each delivery.
  module Emails
    extend Core

    bond_type 'email', error: 'Email transport not configured. Call setTransport() first.'

    class << self
      alias transport provider
      alias transport= provider=
      alias transport? provider?

      def send_mail(**message) = transport.send_mail(**message)
    end
  end
end
