# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Scope all reads and mutations to the authenticated user supplied by the caller.
  module NotificationCenter
    extend Core

    bond_type 'notification-center',
              error: 'Notification center provider not configured. Bond one first using ' \
                     "bond('notification-center', provider)."

    def self.send(user_id, notification) = provider.send(user_id, notification)
    def self.send_bulk(notifications) = provider.send_bulk(notifications)
    def self.get_all(user_id, options = nil) = provider.get_all(user_id, options)
    def self.get_unread_count(user_id) = provider.get_unread_count(user_id)
    def self.mark_read(user_id, id) = provider.mark_read(user_id, id)
    def self.mark_all_read(user_id) = provider.mark_all_read(user_id)
    def self.delete_notification(user_id, id) = provider.delete(user_id, id)
    def self.get_preferences(user_id) = provider.get_preferences(user_id)
    def self.set_preferences(user_id, preferences) = provider.set_preferences(user_id, preferences)
  end
end
