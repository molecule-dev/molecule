# frozen_string_literal: true

require_relative 'support'
require_relative 'ai_models'
require_relative 'ai_conversation'
require_relative 'api_key'
require_relative 'notification'
require_relative 'activity_feed'
require_relative 'trash'
require_relative 'trash_handlers'
require_relative 'version_history'
require_relative 'version_history_handlers'
require_relative 'share'
require_relative 'share_handlers'
require_relative 'controllers'
require_relative 'routes'

module Molecule
  module Resources
    # Loader, schema preparer, and Molecule::Engine registrar for all 8 Cluster O1b resources.
    module Platform
      RESOURCES = {
        ai_models: AiModels,
        ai_conversation: AiConversation,
        api_key: ApiKey,
        notification: Notification,
        activity_feed: ActivityFeed,
        trash: Trash,
        version_history: VersionHistory,
        share: Share
      }.freeze

      SCHEMAS = [
        AiConversation::SCHEMA_SQL,
        ApiKey::SCHEMA_SQL,
        Notification::SCHEMA_SQL,
        ActivityFeed::SCHEMA_SQL,
        Trash::SCHEMA_SQL,
        VersionHistory::SCHEMA_SQL,
        Share::SCHEMA_SQL
      ].freeze

      class << self
        def prepare_sql(pool)
          SCHEMAS.each { |sql| execute_ddl(pool, sql) }
        end

        def prepare(connection)
          SCHEMAS.each { |sql| execute_ar_ddl(connection, sql) }
        end

        private

        def execute_ddl(pool, sql)
          ddl = pool.respond_to?(:dialect) && pool.dialect == :sqlite ? translate_sqlite(sql) : sql
          ddl.split(';').map(&:strip).reject(&:empty?).each { |stmt| pool.query(stmt) }
        end

        def execute_ar_ddl(connection, sql)
          ddl = connection.adapter_name.downcase.include?('sqlite') ? translate_sqlite(sql) : sql
          ddl.split(';').map(&:strip).reject(&:empty?).each { |stmt| connection.execute(stmt) }
        end

        def translate_sqlite(sql)
          require_relative '../../providers/sql/dialect'
          Molecule::Providers::Sql::Dialect.sqlite_ddl(sql)
        end
      end
    end
  end
end

Molecule::Resources::Platform::Routes.mount!(Molecule::Engine) if defined?(Molecule::Engine)
