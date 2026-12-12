# frozen_string_literal: true

module Molecule
  # Persist delivery choices independently of individual notification records.
  class Database
    # Merge a channel patch under the user's row lock, including the first write.
    class NotificationPreference < Record
      self.table_name = 'molecule_notifications_preferences'
      DEFAULTS = %w[email push sms inApp].to_h { |key| [key, true] }.freeze

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |table|
          table.json :preferences, null: false, default: {}
          table.timestamps
        end
      end

      def self.for_user(user_id) = find_by(id: user_id)&.preferences || {}

      def self.enabled?(user_id, type, channel)
        for_user(user_id).fetch(type.to_s, {}).fetch(channel.to_s, true)
      end

      def self.valid_patch?(patch)
        patch.is_a?(Hash) && patch.all? do |type, changes|
          !type.empty? && changes.is_a?(Hash) && changes.all? do |channel, value|
            DEFAULTS.key?(channel) && [true, false].include?(value)
          end
        end
      end

      def self.apply(user, patch)
        raise ArgumentError unless valid_patch?(patch)

        user.with_lock do
          row = find_or_initialize_by(id: user.id)
          patch.each do |type, changes|
            row.preferences[type] = row.preferences.fetch(type, DEFAULTS).merge(changes)
          end
          row.save!
          row.preferences
        end
      end
    end

    def notification_preferences = NotificationPreference
  end
end
