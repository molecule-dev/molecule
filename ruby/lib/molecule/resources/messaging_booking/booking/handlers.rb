# frozen_string_literal: true

require_relative 'schema'
require_relative 'utilities'

module Molecule
  module Resources
    module MessagingBooking
      module Booking
        TABLE = 'bookings'

        # Shared booking ownership and error responses.
        module Access
          module_function

          def failure(res, status, code, message, vars = nil)
            Support.send_error(res, status, "booking.error.#{code}", message, vars)
          end

          def failed(res, code, message, error) = Support.operation_failed(res, "booking.error.#{code}", message, error)
          def unauth(res) = failure(res, 401, 'unauthorized', 'Unauthorized')
          def authenticate(_req, res, next_fn) = Support.session_user_id(res) ? next_fn.call : unauth(res)
          def conflict(res) = failure(res, 409, 'conflict', 'The requested time slot is not available')
          def invalid_duration(res) = failure(res, 400, 'invalidDuration', 'Duration must be at least 1 minute')

          def with_owned(id, user, res)
            return unauth(res) unless user

            row = Database.find_by_id(TABLE, id)
            return failure(res, 404, 'notFound', 'Booking not found') unless row
            return failure(res, 403, 'forbidden', 'You do not have access to this booking') unless row['userId'] == user

            yield row
          end
        end

        # Requests to create, retrieve and list bookings or check times.
        module Handlers
          module_function

          def book(req, res)
            user = Support.session_user_id(res)
            return Access.unauth(res) unless user

            data = Support.normalize_hash(req.body)
            return fields_required(res) unless valid_fields?(data)
            return Access.invalid_duration(res) unless Utilities.valid_duration?(data['duration'])

            row = write_booking(user, data)
            row ? res.status(201).json(Utilities.to_booking(row)) : Access.conflict(res)
          rescue StandardError => e
            Access.failed(res, 'createFailed', 'Failed to create booking', e)
          end

          def valid_fields?(data)
            %w[resourceType resourceId].all? { |key| nonempty_string?(data[key]) } &&
              DateSupport.valid_date_string?(data['startTime']) && !data['duration'].nil?
          end

          def fields_required(res)
            Access.failure(res, 400, 'fieldsRequired', 'resourceType, resourceId, startTime, and duration are required')
          end

          def write_booking(user, data)
            start = data.fetch('startTime')
            finish = Utilities.compute_end_time(start, data.fetch('duration'))
            with_booking_write do
              next if conflict?(data, start, finish)

              attrs = data.slice('resourceType', 'resourceId', 'startTime', 'duration', 'notes', 'metadata')
              Database.create(TABLE, attrs.merge('userId' => user, 'status' => 'pending', 'endTime' => finish))[:data]
            end
          end

          def with_booking_write
            Support.with_row_write(TABLE, nil) do
              # Serialize the empty-slot check with inserts and reschedules on PostgreSQL.
              if Database.active_transaction && Database.pool.dialect == :postgresql
                Database.query('LOCK TABLE "bookings" IN SHARE ROW EXCLUSIVE MODE')
              end
              yield
            end
          end

          def conflict?(data, start, finish, except: nil)
            where = resource_conditions(data)
            where.push({ field: 'startTime', operator: '<', value: finish },
                       { field: 'endTime', operator: '>', value: start })
            Database.find_many(TABLE, where:).any? { |row| row['id'] != except && row['status'] != 'cancelled' }
          end

          def get_by_id(req, res)
            Access.with_owned(req.param, Support.session_user_id(res), res) do |row|
              res.json(Utilities.to_booking(row))
            end
          rescue StandardError => e
            Access.failed(res, 'getFailed', 'Failed to get booking', e)
          end

          def get_bookings(req, res)
            user = Support.session_user_id(res)
            return Access.unauth(res) unless user

            res.json(list_for_user(user, req.query))
          rescue StandardError => e
            Access.failed(res, 'listFailed', 'Failed to list bookings', e)
          end

          def list_for_user(user, query)
            page = [Support.js_parse_int(query['page'], 1), 1].max
            limit = Support.clamp_limit(query['limit'], max: 100)
            where = list_conditions(user, query)
            rows = Database.find_many(TABLE, where:, limit:, offset: (page - 1) * limit,
                                             orderBy: Support.order(startTime: :desc))
            { 'data' => rows.map { |row| Utilities.to_booking(row) }, 'page' => page, 'limit' => limit,
              'total' => Database.count(TABLE, where) }
          end

          def list_conditions(user, query)
            where = Support.where(userId: user)
            where.concat(Support.where(status: query['status'])) if BOOKING_STATUSES.include?(query['status'])
            { 'from' => '>=', 'to' => '<=' }.each do |key, operator|
              where << { field: 'startTime', operator:, value: query[key] } if nonempty_string?(query[key])
            end
            where
          end

          def check_availability(req, res)
            return Access.unauth(res) unless Support.session_user_id(res)

            date = req.query['date']
            day = DateSupport.parse_js_time(date)
            return Access.failure(res, 400, 'dateRequired', 'Query parameter "date" is required') unless day

            duration = Support.js_parse_int(req.query['duration'], 60)
            res.json(Utilities.generate_time_slots(date, duration, bookings_on_day(req.params, day)))
          rescue StandardError => e
            Access.failed(res, 'availabilityFailed', 'Failed to check availability', e)
          end

          def bookings_on_day(params, day)
            midnight = Time.utc(day.year, day.month, day.day)
            where = resource_conditions(params)
            where.push({ field: 'startTime', operator: '>=', value: DateSupport.iso_ms(midnight) },
                       { field: 'startTime', operator: '<', value: DateSupport.iso_ms(midnight + 86_400) })
            Database.find_many(TABLE, where:)
          end

          def resource_conditions(data)
            Support.where(resourceType: data['resourceType'], resourceId: data['resourceId'])
          end

          def nonempty_string?(value) = value.is_a?(String) && !value.empty?
        end
      end
    end
  end
end
