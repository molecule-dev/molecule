# frozen_string_literal: true

require_relative 'resource_controller'

module Molecule
  # All preference operations are scoped to the current session.
  class NotificationPreferencesController < ResourceController
    rescue_from ActiveRecord::ActiveRecordError, with: :storage_error

    def show
      render json: { preferences: database.notification_preferences.for_user(@user.id) }
    end

    def update
      patch = JSON.parse(request.raw_post)
      return invalid unless database.notification_preferences.valid_patch?(patch)

      render json: { preferences: database.notification_preferences.apply(@user, patch) }
    rescue JSON::ParserError
      invalid
    end

    private

    def invalid
      resource_error('notificationsPreferences.error.validationFailed', 'Invalid notification preferences payload', 400)
    end

    def storage_error
      verb = action_name == 'show' ? 'load' : 'update'
      resource_error("notificationsPreferences.error.#{verb}Failed", "Failed to #{verb} notification preferences", 500)
    end
  end
end
