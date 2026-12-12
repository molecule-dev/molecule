# frozen_string_literal: true

require 'json'
require 'time'
require 'monitor'
require_relative '../payments'
require_relative 'payments_capture/subscriptions'
require_relative 'payments_capture/cards'
require_relative 'payments_capture/refusals'
require_relative 'payments_capture/webhooks'

module Molecule
  module Providers
    # In-memory hosted checkout simulator. A shared ledger serializes account changes.
    class PaymentsCapture
      # Error codes exposed by the simulator.
      class Error < StandardError
        attr_reader :error_key, :status_code

        def initialize(kind, message)
          @error_key = "payments.capture.#{kind}"
          @status_code = { unsupported: 501, notFound: 404, invalidState: 409 }.fetch(kind)
          super(message)
        end
      end

      # Per-prefix identifiers and isolated snapshots.
      class Ledger < Monitor
        attr_reader :records

        def initialize
          super
          @records = %i[customers checkoutSessions subscriptions setupIntents paymentMethods refunds
                        portalSessions webhookEvents webhookDeliveries operations].to_h { |key| [key, []] }
          @counts = Hash.new(0)
        end

        def next_id(prefix)
          synchronize { format('%<prefix>s_capture_%<count>06d', prefix: prefix, count: @counts[prefix] += 1) }
        end

        def clear
          synchronize do
            records.each_value(&:clear)
            @counts.clear
          end
        end

        def snapshot
          synchronize { JSON.parse(JSON.generate(records), symbolize_names: true) }
        end
      end

      DEFAULT_LEDGER = Ledger.new
      attr_reader :ledger, :provider_name

      def initialize(ledger: DEFAULT_LEDGER, provider_name: 'stripe', now: -> { (Time.now.to_r * 1000).floor },
                     catalog: {}, **options)
        @ledger = ledger
        @records = ledger.records
        @provider_name = provider_name
        @clock = now
        @catalog = catalog.transform_keys(&:to_s)
        @options = options
      end

      def verify_flow = 'subscription'
      def notification_flow = 'webhook'
      def capture? = true
      def captured = ledger.snapshot
      def clear = ledger.clear

      private

      def now = @clock.call
      def seconds = now.div(1000)
      def copy(value) = JSON.parse(JSON.generate(value), symbolize_names: true)

      def log(method, args, result)
        outcome = { nil => 'null', false => 'error' }.fetch(result, 'ok')
        @records[:operations] << { method: method, args: copy(args), outcome: outcome, at: now }
        result
      end

      def find(key, id)
        @records.fetch(key).find { |record| record[:id] == id }
      end

      def fetch_record(key, id, label)
        find(key, id) || raise(Error.new(:notFound, %(No captured #{label} with id "#{id}".)))
      end

      def customer(user_id, create: false)
        record = @records[:customers].find { |item| item[:userId] == user_id }
        record ? record[:id] : (new_customer(user_id) if create)
      end

      def new_customer(user_id)
        id = ledger.next_id('cus')
        @records[:customers] << { id: id, userId: user_id, createdAt: now }.compact
        id
      end

      # Keep the entire check-and-mutate operation atomic, even for shared ledgers.
      module Synchronize
        [Subscriptions, Cards, Webhooks, Refusals].each do |feature|
          feature.public_instance_methods(false).each do |name|
            define_method(name) do |*args, **kwargs|
              ledger.synchronize { super(*args, **kwargs) }
            end
          end
        end
      end

      include Subscriptions
      include Cards
      include Refusals
      include Webhooks
      prepend Synchronize
    end
  end
end
