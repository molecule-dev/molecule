# frozen_string_literal: true

module Molecule
  # The caller supplies an activity, while the application's resolver sets the policy.
  module StreakPolicy
    module_function

    def resolve(user_id, kind)
      defaults = { activity_kind: kind }
      resolver = Bond.get('streak-config')
      return defaults unless resolver

      options = resolver.call(activityKind: kind, userId: user_id)
      defaults.merge(options.slice(:reset_after_hours, :freezes_per_period))
    rescue StandardError
      defaults
    end

    def initial_state(user_id, kind, time)
      count = time ? 1 : 0
      { user_id:, activity_kind: kind, current_streak: count, longest_streak: count,
        last_activity_date: time, freezes_used: 0 }
    end

    def result(state, consumed: false, reset: false)
      { state:, freezeConsumed: consumed, reset: }
    end

    def window(config) = (config[:reset_after_hours] || 24) * 3600

    def stale?(state, config, now = Time.now.utc)
      last = state[:last_activity_date]
      !last.nil? && now - last >= window(config) * 2
    end

    def consume(state, config)
      return result(state) if state[:freezes_used] >= (config[:freezes_per_period] || 0)

      result(state.merge(freezes_used: state[:freezes_used] + 1), consumed: true)
    end

    def update(state, config, time)
      last = state[:last_activity_date]
      return result(initial_state(state[:user_id], config[:activity_kind], time)) unless last
      return result(state) if time < last

      updated = state.merge(last_activity_date: time)
      return result(updated) if time - last < window(config)
      return advance(updated) unless stale?(state, config, time)

      bridge_gap(updated, config)
    end

    def bridge_gap(state, config)
      attempt = consume(state, config)
      return advance(attempt[:state], consumed: true) if attempt[:freezeConsumed]

      result(state.merge(current_streak: 1, freezes_used: 0), reset: true)
    end

    def advance(state, consumed: false)
      current = state[:current_streak] + 1
      result(state.merge(current_streak: current, longest_streak: [current, state[:longest_streak]].max), consumed:)
    end
  end

  # User row locks serialize initial creation, updates and expiry checks.
  class Database
    # Activity-specific counter and freeze budget.
    class Streak < Record
      self.table_name = 'molecule_streaks'

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |t|
          t.string :user_id, :activity_kind, null: false
          t.integer :current_streak, :longest_streak, :freezes_used, null: false, default: 0
          t.datetime :last_activity_date
          t.index %i[user_id activity_kind], unique: true
          t.timestamps
        end
      end

      def self.get_streak(user_id, kind)
        find_by(user_id:, activity_kind: kind)&.state || StreakPolicy.initial_state(user_id, kind, nil)
      end

      def self.mutate(user, config)
        user.with_lock do
          row = find_or_initialize_by(user_id: user.id, activity_kind: config.fetch(:activity_kind))
          yield row
        end
      end

      def self.record_activity(user, config, time = Time.now.utc)
        mutate(user, config) do |row|
          result = StreakPolicy.update(row.state, config, time)
          row.update!(result.fetch(:state))
          result
        end
      end

      def self.consume_freeze(user, config)
        mutate(user, config) do |row|
          next StreakPolicy.result(row.state) if row.new_record?

          result = StreakPolicy.consume(row.state, config)
          row.update!(result.fetch(:state)) if result[:freezeConsumed]
          result
        end
      end

      def self.audit_streak(user, config, now = Time.now.utc)
        mutate(user, config) do |row|
          next false unless StreakPolicy.stale?(row.state, config, now)

          row.update!(current_streak: 0, freezes_used: 0)
          true
        end
      end

      def state
        { user_id:, activity_kind:, current_streak:, longest_streak:, last_activity_date: last_activity_date&.utc,
          freezes_used: }
      end
    end

    def streaks = Streak
  end
end
