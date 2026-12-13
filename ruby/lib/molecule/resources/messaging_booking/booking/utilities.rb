# frozen_string_literal: true

require_relative '../support'

module Molecule
  module Resources
    module MessagingBooking
      module Booking
        MAX_BOOKING_DURATION_MINUTES = 525_600
        BOOKING_STATUSES = %w[pending confirmed cancelled completed no-show].freeze
        STATUS_TRANSITIONS = { 'pending' => %w[confirmed cancelled].freeze,
                               'confirmed' => %w[cancelled completed no-show].freeze,
                               'cancelled' => [].freeze, 'completed' => [].freeze, 'no-show' => [].freeze }.freeze

        # Booking row projection, date arithmetic and availability slots.
        module Utilities
          FIELDS = %w[id userId resourceType resourceId status startTime endTime duration createdAt updatedAt].freeze

          module_function

          def to_booking(row)
            result = row.slice(*FIELDS)
            result['notes'] = row['notes'] unless row['notes'].to_s.empty?
            details = metadata(row['metadata'])
            result['metadata'] = details if details
            result
          end

          def metadata(value)
            result = value.is_a?(String) ? JSON.parse(value) : value
            result if result.is_a?(Hash)
          rescue JSON::ParserError => _e
            # Invalid legacy metadata is optional and is omitted from the booking.
            nil
          end

          def compute_end_time(start_time, duration)
            start = DateSupport.parse_js_time(start_time)
            raise RangeError, 'Invalid booking startTime or duration' unless start && finite_number?(duration)

            finish = start + (duration * 60)
            raise RangeError, 'Invalid booking startTime or duration' unless DateSupport.within_js_range?(finish)

            DateSupport.iso_ms(finish)
          end

          def valid_duration?(value)
            finite_number?(value) && value == value.to_i && value.between?(1, MAX_BOOKING_DURATION_MINUTES)
          end

          def finite_number?(value) = value.is_a?(Numeric) && value.finite?

          def generate_time_slots(date, duration, existing)
            day = DateSupport.parse_js_time(date)
            return [] unless day

            minutes = slot_duration(duration)
            8.upto(19).map { |hour| time_slot(Time.utc(day.year, day.month, day.day, hour), minutes, existing) }
          end

          def slot_duration(duration)
            return 60 unless finite_number?(duration) && duration.positive?

            [duration.floor, MAX_BOOKING_DURATION_MINUTES].min
          end

          def time_slot(start, duration, existing)
            finish = start + (duration * 60)
            { 'startTime' => DateSupport.iso_ms(start), 'endTime' => DateSupport.iso_ms(finish),
              'available' => existing.none? { |row| overlaps?(row, start, finish) } }
          end

          def overlaps?(row, start, finish)
            return false if row['status'] == 'cancelled'

            booked_start = DateSupport.parse_js_time(row['startTime'].to_s)
            booked_end = DateSupport.parse_js_time(row['endTime'].to_s)
            booked_start && booked_end && start < booked_end && finish > booked_start
          end
        end
      end
    end
  end
end
