# frozen_string_literal: true

require 'monitor'
require_relative 'core'

module Molecule
  # Register before application boot, then replay active registrations on each provider swap.
  module ProcessLifecycle
    extend Core

    bond_type 'process-lifecycle', required: false,
                                   error: 'No process-lifecycle provider set. Bond one ' \
                                          '(e.g. @molecule/api-process-lifecycle-express) at startup.'
    Registration = Struct.new(:item, :undo)
    TYPES = %i[register_readiness_check register_liveness_check register_shutdown_hook
               register_warmup_step register_drain_hook].freeze
    @registrations = TYPES.to_h { |type| [type, []] }
    @lock = Monitor.new

    class << self
      def provider=(instance)
        @lock.synchronize do
          super
          @registrations.each do |type, entries|
            entries.each { |entry| entry.undo = instance.public_send(type, entry.item) }
          end
        end
      end

      def reset_registrations_for_tests
        @lock.synchronize { @registrations.each_value(&:clear) }
      end

      TYPES.each do |type|
        define_method(type) do |item|
          entry = Registration.new(item)
          @lock.synchronize do
            @registrations[type] << entry
            entry.undo = provider.public_send(type, item) if provider?
          end
          -> { cancel(type, entry) }
        end
      end

      def start_draining(*)
        provider.start_draining(*)
        nil
      end

      %i[is_ready is_live is_draining begin_request in_flight_requests
         run_shutdown_hooks run_warmup is_warm run_drain_hooks].each do |method|
        define_method(method) { |*args| provider.public_send(method, *args) }
      end

      private

      def cancel(type, entry)
        @lock.synchronize do
          @registrations[type].delete_if { |registered| registered.equal?(entry) }
          undo = entry.undo
          entry.undo = nil
          undo&.call
        end
        nil
      end
    end
  end
end
