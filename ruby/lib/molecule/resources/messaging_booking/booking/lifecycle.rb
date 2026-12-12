# frozen_string_literal: true

require_relative 'handlers'

module Molecule
  module Resources
    module MessagingBooking
      module Booking
        # Owner-checked booking state transitions and conflict-aware rescheduling.
        module Lifecycle
          TRANSITIONS = { cancel: 'cancelled', confirm: 'confirmed', complete: 'completed' }.freeze

          module_function

          def cancel(req, res) = transition(req, res, :cancel)
          def confirm(req, res) = transition(req, res, :confirm)
          def complete(req, res) = transition(req, res, :complete)

          def transition(req, res, action)
            target = TRANSITIONS.fetch(action)
            user = Support.session_user_id(res)
            return Access.unauth(res) unless user

            Support.with_row_write(TABLE, req.param) do
              Access.with_owned(req.param, user, res) { |row| apply_transition(res, row, target, req.body, action) }
            end
          rescue StandardError => e
            Access.failed(res, "#{action}Failed", "Failed to #{action} booking", e)
          end

          def apply_transition(res, row, target, body, action)
            status = row['status']
            unless STATUS_TRANSITIONS.fetch(status, []).include?(target)
              return Access.failure(res, 409, "cannot#{action.capitalize}",
                                    "Booking cannot be #{target} from '{{status}}' status", { status: })
            end

            attrs = { 'status' => target }
            attrs['metadata'] = cancellation_metadata(row, body) if action == :cancel
            res.json(save(row, attrs))
          end

          def cancellation_metadata(row, body)
            metadata = (Utilities.metadata(row['metadata']) || {}).dup
            reason = Support.normalize_hash(body)['reason']
            metadata['cancellationReason'] = reason if reason && reason != ''
            metadata unless metadata.empty?
          end

          def reschedule(req, res)
            user = Support.session_user_id(res)
            return Access.unauth(res) unless user

            data = Support.normalize_hash(req.body)
            return unless valid_reschedule?(res, data)

            Handlers.with_booking_write do
              Access.with_owned(req.param, user, res) { |row| apply_reschedule(res, row, data) }
            end
          rescue StandardError => e
            Access.failed(res, 'rescheduleFailed', 'Failed to reschedule booking', e)
          end

          def valid_reschedule?(res, data)
            unless DateSupport.valid_date_string?(data['startTime'])
              Access.failure(res, 400, 'startTimeRequired', 'startTime is required for rescheduling')
              return false
            end
            return true unless data.key?('duration') && !Utilities.valid_duration?(data['duration'])

            Access.invalid_duration(res)
            false
          end

          def apply_reschedule(res, row, data)
            return cannot_reschedule(res, row['status']) unless %w[pending confirmed].include?(row['status'])

            start = data.fetch('startTime')
            duration = data.fetch('duration', row['duration'])
            finish = Utilities.compute_end_time(start, duration)
            return Access.conflict(res) if Handlers.conflict?(row, start, finish, except: row['id'])

            res.json(save(row, { 'startTime' => start, 'endTime' => finish, 'duration' => duration }))
          end

          def cannot_reschedule(res, status)
            Access.failure(res, 409, 'cannotReschedule', "Booking cannot be rescheduled from '{{status}}' status",
                           { status: })
          end

          def save(row, attrs)
            updates = attrs.merge('updatedAt' => DateSupport.iso_now)
            Database.update_by_id(TABLE, row['id'], updates)
            Utilities.to_booking(row.merge(updates))
          end
        end
      end
    end
  end
end
