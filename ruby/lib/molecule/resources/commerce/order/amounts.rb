# frozen_string_literal: true

require 'bigdecimal'

module Molecule
  module Resources
    module Commerce
      module Order
        MAX_ORDER_CENTS = 999_999_999_999
        MAX_INT32 = (2**31) - 1

        ORDER_STATUSES = %w[pending confirmed processing shipped delivered cancelled refunded].freeze
        MERCHANT_STATES = %w[confirmed processing shipped delivered refunded].freeze

        STATUS_TRANSITIONS = {
          'pending' => %w[confirmed cancelled].freeze,
          'confirmed' => %w[processing cancelled].freeze,
          'processing' => %w[shipped cancelled].freeze,
          'shipped' => %w[delivered].freeze,
          'delivered' => %w[refunded].freeze,
          'cancelled' => [].freeze,
          'refunded' => [].freeze
        }.freeze

        BUYER_ALLOWED_TRANSITIONS = {
          'pending' => %w[cancelled].freeze,
          'confirmed' => [].freeze,
          'processing' => [].freeze,
          'shipped' => [].freeze,
          'delivered' => [].freeze,
          'cancelled' => [].freeze,
          'refunded' => [].freeze
        }.freeze

        # Major-unit money rounding matching order/src/amounts.ts.
        module Amounts
          module_function

          def order_cents(value)
            return nil unless value.is_a?(Numeric) && value.finite? && value >= 0 && value <= MAX_ORDER_CENTS / 100.0

            (BigDecimal(value.to_s) * 100).round(0, BigDecimal::ROUND_HALF_UP).to_i
          end
        end

        # Default-deny merchant lifecycle authorizer registry matching order/src/authorizers/index.ts.
        module Authorizers
          @merchant_authorizer = nil

          class << self
            attr_accessor :merchant_authorizer

            def can_drive_order_lifecycle?(order_row, user_id, req = nil)
              return false unless @merchant_authorizer

              @merchant_authorizer.call(order_row, user_id, req) ? true : false
            end

            alias can_drive_order_lifecycle can_drive_order_lifecycle?
          end
        end
      end
    end
  end
end
