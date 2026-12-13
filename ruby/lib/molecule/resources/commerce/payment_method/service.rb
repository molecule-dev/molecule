# frozen_string_literal: true

require 'digest'
require 'securerandom'
require_relative '../../../secrets'
require_relative '../../../logger'
require_relative '../support'
require_relative 'schema'

module Molecule
  module Resources
    module Commerce
      module PaymentMethod
        PROVIDER_NAME = 'stripe'
        TABLE_NAME = 'payment_methods'
        CUSTOMERS_TABLE = 'payment_method_customers'

        SECRET_DEFINITIONS = [
          {
            key: 'STRIPE_SECRET_KEY',
            description: 'Stripe secret key — Stripe Dashboard → Developers → API keys; ' \
                         'use the sk_test_ key in test mode, sk_live_ in production.',
            helpUrl: 'https://dashboard.stripe.com/apikeys',
            required: true,
            example: 'sk_test_...'
          }.freeze
        ].freeze

        # Tagged error raised by the saved payment-method service.
        class PaymentMethodError < CodedError
          def initialize(status_code, key, message)
            super("paymentMethod.error.#{key}", message, status_code:)
          end
        end

        # Owner-locked saved payment-method service matching payment-method/src/service.ts.
        module Service
          module_function

          def register_secrets
            Secrets.register_secrets(SECRET_DEFINITIONS)
          end

          def to_payment_method(row)
            fields = %w[id userId provider providerCustomerId providerPaymentMethodId last4 brand expMonth expYear
                        createdAt]
            row.slice(*fields).merge('isDefault' => !!row['isDefault'])
          end

          def with_owner(user_id, &block)
            return yield unless Support.transactions_supported?

            pg = Support.postgres_pool?
            Database.with_transaction do
              lock_owner(user_id, pg)
              block.call
            end
          end

          def lock_owner(user_id, postgres)
            if postgres
              Database.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ["payment-methods:#{user_id}"])
            else
              Database.query('UPDATE "payment_method_customers" SET "customerId" = "customerId" WHERE 1 = 0')
            end
          end

          def create_setup_intent(user_id)
            provider = Bond.get('payments', PROVIDER_NAME)
            unless provider.respond_to?(:create_setup_intent)
              raise PaymentMethodError.new(503, 'setupIntentFailed',
                                           'A payment method setup provider is not configured.')
            end
            with_owner(user_id) { Customers.perform_setup_intent(user_id, provider) }
          end

          def attach_payment_method(user_id, provider_pm_id)
            provider = Bond.get('payments', PROVIDER_NAME)
            unless provider.respond_to?(:get_payment_method)
              raise PaymentMethodError.new(503, 'attachFailed', 'A payment method provider is not configured.')
            end

            with_owner(user_id) { Attachment.perform_attach(user_id, provider_pm_id, provider) }
          end

          def list_payment_methods(user_id)
            rows = Database.find_many(TABLE_NAME, where: [{ field: 'userId', operator: '=', value: user_id }],
                                                  orderBy: [{ field: 'createdAt', direction: 'desc' },
                                                            { field: 'id', direction: 'desc' }])
            rows.map { |r| to_payment_method(r) }
          end

          def get_payment_method(id, user_id)
            norm_id = Database.pool? ? Support.normalize_uuid(id) : id
            return nil unless norm_id

            row = Database.find_one(TABLE_NAME, [{ field: 'id', operator: '=', value: norm_id },
                                                 { field: 'userId', operator: '=', value: user_id }])
            row && row['userId'] == user_id ? to_payment_method(row) : nil
          end

          def set_default_payment_method(user_id, id)
            with_owner(user_id) do
              target = get_payment_method(id, user_id)
              next target if target.nil? || target['isDefault']

              promote_default(user_id, target['id'])
            end
          end

          def delete_payment_method(id, user_id)
            with_owner(user_id) do
              row = get_payment_method(id, user_id)
              next false unless row

              detach_at_provider(row)
              Database.delete_by_id(TABLE_NAME, row['id'])
              true
            end
          end

          def promote_default(user_id, id)
            owner = { field: 'userId', operator: '=', value: user_id }
            Database.update_many(TABLE_NAME, [owner, { field: 'isDefault', operator: '=', value: true }],
                                 { isDefault: false })
            Database.update_many(TABLE_NAME, [owner, { field: 'id', operator: '=', value: id }], { isDefault: true })
            get_payment_method(id, user_id)
          end

          def detach_at_provider(row)
            provider = Bond.get('payments', row['provider'])
            if provider.respond_to?(:detach_payment_method)
              provider.detach_payment_method(row['providerPaymentMethodId'])
            end
          rescue StandardError => e
            Logger.warn('Failed to detach saved payment method at provider', { error: e })
            nil
          end
        end

        # Validate and persist a provider's saved payment method.
        module Attachment
          module_function

          def perform_attach(user_id, provider_pm_id, provider)
            customer_id = Customers.customer_id_for(user_id)
            method = Support.normalize_hash(provider.get_payment_method(provider_pm_id))
            unless customer_id && method['id'] == provider_pm_id && method['customerId'] == customer_id
              raise PaymentMethodError.new(404, 'notFound', 'Payment method not found.')
            end

            find_or_insert_pm(user_id, customer_id, method)
          end

          def find_or_insert_pm(user_id, customer_id, method)
            where = [{ field: 'providerPaymentMethodId', operator: '=', value: method['id'] }]
            existing = Database.find_one(TABLE_NAME, where)
            return insert_pm(user_id, customer_id, method) unless existing
            unless existing['userId'] == user_id
              raise PaymentMethodError.new(404, 'notFound',
                                           'Payment method not found.')
            end

            Service.to_payment_method(existing)
          end

          def insert_pm(user_id, customer_id, method)
            attrs = method.slice('last4', 'brand', 'expMonth', 'expYear')
            attrs.merge!('id' => SecureRandom.uuid, 'userId' => user_id, 'provider' => PROVIDER_NAME,
                         'providerCustomerId' => customer_id, 'providerPaymentMethodId' => method['id'],
                         'isDefault' => first_provider_method?(user_id))
            row = Database.create(TABLE_NAME, attrs)[:data]
            raise 'Failed to persist payment method' unless row

            Service.to_payment_method(row)
          end

          def first_provider_method?(user_id)
            where = [{ field: 'userId', operator: '=', value: user_id },
                     { field: 'provider', operator: '=', value: PROVIDER_NAME }]
            Database.find_one(TABLE_NAME, where).nil?
          end
        end

        # Payment-provider customer lookup and setup intent persistence.
        module Customers
          module_function

          def customer_id_for(user_id)
            find_stored_customer(user_id)&.[]('customerId') || find_existing_customer_id(user_id)
          end

          def find_stored_customer(user_id)
            Database.find_one(CUSTOMERS_TABLE, [{ field: 'userId', operator: '=', value: user_id },
                                                { field: 'provider', operator: '=', value: PROVIDER_NAME }])
          end

          def find_existing_customer_id(user_id)
            rows = Database.find_many(TABLE_NAME, where: [{ field: 'userId', operator: '=', value: user_id },
                                                          { field: 'provider', operator: '=', value: PROVIDER_NAME }],
                                                  limit: 1)
            return rows.first['providerCustomerId'] if rows.first&.[]('providerCustomerId')

            lookup_record_customer(user_id)
          end

          def lookup_record_customer(user_id)
            records = Bond.get('paymentRecords')
            payment = records.respond_to?(:find_by_user_id) ? records.find_by_user_id(user_id, PROVIDER_NAME) : nil
            data = payment.is_a?(Hash) ? payment['data'] : nil
            cid = data.is_a?(Hash) ? data['customerId'] : nil
            cid.is_a?(String) && !cid.empty? ? cid : nil
          end

          def perform_setup_intent(user_id, provider)
            stored = find_stored_customer(user_id)
            customer_id = stored&.[]('customerId') || find_existing_customer_id(user_id)
            intent = invoke_create_intent(provider, user_id, customer_id)
            validate_intent!(intent, customer_id)
            persist_customer(user_id, intent['customerId']) unless stored
            { 'id' => intent['id'], 'clientSecret' => intent['clientSecret'],
              'customerId' => intent['customerId'], 'provider' => PROVIDER_NAME }
          end

          def invoke_create_intent(provider, user_id, customer_id)
            bucket = ((Time.now.to_f * 1000) / 300_000).floor
            idem = Digest::SHA256.hexdigest("payment-method-intent:#{user_id}:#{bucket}")
            Support.normalize_hash(provider.create_setup_intent(
                                     { 'customerId' => customer_id, 'idempotencyKey' => idem,
                                       'metadata' => { 'userId' => user_id } }
                                   ))
          end

          def validate_intent!(intent, customer_id)
            bad = intent['customerId'].to_s.empty? || intent['clientSecret'].to_s.empty? ||
                  intent['id'].to_s.empty? || (customer_id && customer_id != intent['customerId'])
            return unless bad

            raise PaymentMethodError.new(502, 'setupIntentFailed',
                                         'The payment provider returned an invalid setup intent.')
          end

          def persist_customer(user_id, customer_id)
            res = Database.create(CUSTOMERS_TABLE,
                                  { userId: user_id, provider: PROVIDER_NAME, customerId: customer_id })
            return if res[:data]&.[]('customerId') == customer_id

            raise PaymentMethodError.new(409, 'setupIntentFailed', 'The payment provider customer has changed.')
          end
        end
      end
    end
  end
end
