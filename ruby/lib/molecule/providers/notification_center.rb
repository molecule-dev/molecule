# frozen_string_literal: true

require 'json'
require 'time'
require 'securerandom'
require_relative '../database'

module Molecule
  module Providers
    # Preferences are patched per channel. A concurrent first write may win the unique user row.
    module NotificationPreferences
      def get_preferences(user_id)
        row = Database.store.find_one(@prefs, where(user_id:))
        return { email: true, push: true, sms: false, channels: {} } unless row

        { email: enabled?(row['email']), push: enabled?(row['push']), sms: enabled?(row['sms']),
          channels: object(row['channels']) || {} }
      end

      def set_preferences(user_id, preferences)
        fields = preferences.slice(:email, :push, :sms)
        fields[:channels] = JSON.generate(preferences[:channels]) if preferences.key?(:channels)
        owner = where(user_id:)
        if Database.store.find_one(@prefs, owner)
          patch(owner, fields)
        else
          create_preferences(user_id, owner, fields)
        end
        nil
      end

      private

      def create_preferences(user_id, owner, fields)
        defaults = { id: SecureRandom.uuid, user_id:, email: true, push: true, sms: false, channels: '{}' }
        Database.create(@prefs, defaults.merge(fields))
      rescue StandardError
        raise unless Database.store.find_one(@prefs, owner)

        patch(owner, fields)
      end

      def patch(owner, fields)
        Database.store.update_many(@prefs, owner, fields) unless fields.empty?
      end

      def enabled?(value) = ![nil, false, 0].include?(value)

      def object(value)
        parsed = value.is_a?(String) ? JSON.parse(value) : value
        parsed if parsed.is_a?(Hash)
      rescue JSON::ParserError
        nil
      end
    end

    # Notification IDs alone never authorize an update or deletion.
    class DatabaseNotificationCenter
      include NotificationPreferences

      ORDER = %w[created_at id].map { |field| { field:, direction: 'desc' } }.freeze

      def initialize(table_name: 'notifications', preferences_table_name: 'notification_preferences')
        @table = table_name
        @prefs = preferences_table_name
      end

      def send(user_id, notification)
        attrs = notification.slice(:type, :title, :body).merge(id: SecureRandom.uuid, user_id:, read: false,
                                                               created_at: Time.now.utc.iso8601(3))
        %i[data channels].each { |key| attrs[key] = JSON.generate(notification[key]) if notification[key] }
        result = Database.create(@table, attrs)
        render(result[:data] || attrs.transform_keys(&:to_s))
      end

      def send_bulk(entries)
        return [] if entries.empty?

        work = -> { entries.map { |entry| send(entry.fetch(:userId), entry.fetch(:notification)) } }
        return work.call unless Database.pool? && Database.pool.respond_to?(:transaction)

        Database.with_transaction { work.call }
      end

      def get_all(user_id, options = nil)
        options ||= {}
        conditions = where(user_id:, **options.slice(:read, :type))
        limit = options.fetch(:limit, 50)
        offset = options.fetch(:offset, 0)
        rows = Database.store.find_many(@table, where: conditions, orderBy: ORDER, limit:, offset:)
        { items: rows.map { |row| render(row) }, total: Database.store.count(@table, conditions), limit:, offset: }
      end

      def get_unread_count(user_id) = Database.store.count(@table, where(user_id:, read: false))

      def mark_read(user_id, id)
        mutation_applied?(id, user_id) { |scope| Database.store.update_many(@table, scope, { read: true }) }
      end

      def mark_all_read(user_id)
        Database.store.update_many(@table, where(user_id:, read: false), { read: true })
        nil
      end

      def delete(user_id, id)
        mutation_applied?(id, user_id) { |scope| Database.store.delete_many(@table, scope) }
      end

      private

      def mutation_applied?(id, user_id)
        result = yield where(id:, user_id:)
        result.fetch(:affected).positive?
      end

      def where(**fields)
        fields.map { |key, value| { field: key.to_s, operator: '=', value: } }
      end

      def render(row)
        { id: row['id'], userId: row['user_id'], type: row['type'], title: row['title'], body: row['body'],
          read: enabled?(row['read']), data: object(row['data']),
          createdAt: Time.parse(row['created_at'].to_s) }.compact
      end
    end
  end
end
