# frozen_string_literal: true

require_relative 'resource_controller'

module Molecule
  # Ignore client-supplied policy, identity and timestamps.
  class StreaksController < ResourceController
    ERRORS = { 'record' => %w[recordFailed record], 'show' => %w[readFailed read],
               'consume' => %w[freezeFailed consume] }.freeze
    rescue_from ActiveRecord::ActiveRecordError, with: :streak_error

    def show
      render json: database.streaks.get_streak(@user.id, params[:activity_kind])
    end

    def record
      render json: database.streaks.record_activity(@user, policy)
    end

    def consume
      render json: database.streaks.consume_freeze(@user, policy)
    end

    private

    def policy = StreakPolicy.resolve(@user.id, params[:activity_kind])

    def streak_error
      key, verb = ERRORS.fetch(action_name)
      suffix = { 'record' => ' activity', 'consume' => ' freeze' }[action_name]
      resource_error("streak.error.#{key}", "Failed to #{verb} streak#{suffix}", 500)
    end
  end
end
