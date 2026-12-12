# frozen_string_literal: true

require 'active_record'
require 'securerandom'
require_relative 'device_service'

module Molecule
  # The same schema and queries run on SQLite and PostgreSQL.
  class Database
    # Keep application connections separate from the API pool.
    class Record < ActiveRecord::Base
      self.abstract_class = true
      before_create { self.id ||= SecureRandom.uuid }
    end

    # Expose only public account fields.
    class User < Record
      self.table_name = 'molecule_users'

      def profile
        attributes.slice('id', 'username', 'email', 'name').merge(
          twoFactorEnabled: two_factor_enabled, createdAt: created_at.iso8601(3), updatedAt: updated_at.iso8601(3)
        )
      end
    end

    # One revocable session per sign-in.
    class Device < Record
      self.table_name = 'molecule_devices'

      def public_fields
        { id:, userId: user_id, name:, pushPlatform: push_platform, hasPushSubscription: has_push_subscription,
          pushSubscription: push_subscription, createdAt: created_at.iso8601(3), updatedAt: updated_at.iso8601(3) }
      end
    end

    # A comment belongs to a target and an author.
    class Comment < Record
      self.table_name = 'molecule_comments'

      def public_fields
        { id:, body:, userId: user_id, targetType: target_type, targetId: target_id,
          createdAt: created_at.iso8601(3), updatedAt: updated_at.iso8601(3) }
      end
    end

    def initialize(connection)
      @device_service = DeviceService.new
      Record.establish_connection(connection)
    end

    def prepare
      Record.connection_pool.with_connection do |db|
        create_users(db) unless db.table_exists?(User.table_name)
        prepare_recovery(db)
        prepare_factors(db)
        prepare_devices(db)
        resource_models.each { |model| model.prepare(db) }
        create_comments(db) unless db.table_exists?(Comment.table_name)
      end
    end

    attr_reader :device_service

    def users = User
    def devices = Device
    def comments = Comment

    private

    def resource_models
      [Follow, Bookmark, Reaction, Article, Tag, TagLink, Task, Address, WikiSpace, WikiPage, NotificationPreference,
       Reputation, ReputationEvent, Badge, Streak]
    end

    def prepare_factors(db)
      table = User.table_name
      { active_factor: :text, pending_factor: :text, factor_step: :bigint }.each do |column, type|
        db.add_column(table, column, type) unless db.column_exists?(table, column)
      end
      unless db.column_exists?(table, :two_factor_enabled)
        db.add_column(table, :two_factor_enabled, :boolean, null: false, default: false)
      end
      User.reset_column_information
    end

    def prepare_recovery(db)
      table = User.table_name
      db.add_column(table, :reset_digest, :string) unless db.column_exists?(table, :reset_digest)
      db.add_column(table, :reset_sent_at, :datetime) unless db.column_exists?(table, :reset_sent_at)
      db.add_index(table, :reset_digest, unique: true) unless db.index_exists?(table, :reset_digest)
      User.reset_column_information
    end

    def create_users(db)
      db.create_table(User.table_name, id: :string) do |table|
        table.string :email, index: { unique: true }
        table.string :username, index: { unique: true }
        table.string :name
        table.string :password_digest, null: false
        table.timestamps
      end
    end

    def prepare_devices(db)
      table = Device.table_name
      create_devices(db) unless db.table_exists?(table)
      { name: :string, push_platform: :string, has_push_subscription: :boolean,
        push_subscription: :json }.each do |field, type|
        db.add_column(table, field, type) unless db.column_exists?(table, field)
      end
      Device.reset_column_information
    end

    def create_devices(db)
      db.create_table(Device.table_name, id: :string) do |table|
        table.string :user_id, null: false, index: true
        table.timestamps
      end
    end

    def create_comments(db)
      db.create_table(Comment.table_name, id: :string) do |table|
        table.string :user_id, null: false, index: true
        table.string :target_type, null: false
        table.string :target_id, null: false
        table.text :body, null: false
        table.index %i[target_type target_id]
        table.timestamps
      end
    end
  end
end

require_relative 'follow'
require_relative 'reaction'
require_relative 'article'
require_relative 'bookmark'
require_relative 'tag'
require_relative 'task'
require_relative 'address'
require_relative 'wiki_page'
require_relative 'notification_preference'
require_relative 'reputation'
require_relative 'streak'
