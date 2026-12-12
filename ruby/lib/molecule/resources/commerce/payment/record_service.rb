# frozen_string_literal: true

require 'date'
require 'json'
require_relative 'schema'
require_relative '../support'

module Molecule
  module Resources
    module Commerce
      module Payment
        # Raised on UNIQUE(platformKey, transactionId) violation to prevent receipt replay.
        class PaymentRecordConflictError < StandardError
          attr_reader :platform_key, :transaction_id

          def initialize(platform_key, transaction_id)
            @platform_key = platform_key
            @transaction_id = transaction_id
            super("Payment record already exists for #{platform_key} transaction #{transaction_id}")
          end
        end

        # Database-backed payment record service matching payment/src/recordService.ts.
        module RecordService
          TABLE = RESOURCE['tableName']

          module_function

          def store(raw_record)
            rec = Support.normalize_hash(raw_record)
            Database.create(TABLE, { userId: rec['userId'], platformKey: rec['platformKey'],
                                     transactionId: rec['transactionId'], productId: rec['productId'],
                                     data: JSON.generate(rec['data'] || {}), receipt: rec['receipt'] })
            track(rec, 'payment.record_stored')
            nil
          rescue StandardError => e
            handle_store_error(rec, e)
          end

          def handle_store_error(rec, error)
            if Support.unique_violation?(error)
              track(rec, 'payment.record_store_conflict')
              raise PaymentRecordConflictError.new(rec['platformKey'], rec['transactionId'])
            end
            track(rec, 'payment.record_store_failed')
            raise error
          end

          def track(rec, name)
            Support.track_analytics({ name:, userId: rec['userId'],
                                      properties: { platformKey: rec['platformKey'], productId: rec['productId'] } })
          end

          def find_by_transaction(platform_key, transaction_id)
            Database.find_one(TABLE, [{ field: 'transactionId', operator: '=', value: transaction_id },
                                      { field: 'platformKey', operator: '=', value: platform_key }])
          rescue StandardError
            nil
          end

          def find_by_customer_data(platform_key, key, value)
            sql = "SELECT \"userId\" FROM \"#{TABLE}\" WHERE \"platformKey\" = $1 " \
                  'AND "data"->>CAST($2 AS text) = $3 ORDER BY "updatedAt" DESC LIMIT 1'
            Database.query(sql, [platform_key, key, value])[:rows].first
          rescue StandardError
            nil
          end

          def find_by_user_id(user_id, platform_key)
            Database.find_many(TABLE, where: [{ field: 'userId', operator: '=', value: user_id },
                                              { field: 'platformKey', operator: '=', value: platform_key }],
                                      orderBy: [{ field: 'updatedAt', direction: 'desc' }], limit: 1).first
          rescue StandardError
            nil
          end

          def delete_by_user_id(user_id)
            Database.delete_many(TABLE, [{ field: 'userId', operator: '=', value: user_id }])
            nil
          rescue StandardError
            nil
          end
        end

        # Billing period duration helpers matching payment/src/utilities.ts.
        module Utilities
          module_function

          def get_period_time(period)
            case period.to_s
            when 'month' then (one_year_ms / 12.0).round
            when 'year' then one_year_ms
            else 0
            end
          end

          def one_year_ms
            now = Time.now.utc
            next_year = Time.utc(now.year + 1, now.month, now.day, now.hour, now.min, now.sec + now.subsec)
            ((next_year - now) * 1000).round
          end
        end
      end
    end
  end
end
