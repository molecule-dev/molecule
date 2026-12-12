# frozen_string_literal: true

require 'English'
require_relative 'bond'
require_relative 'i18n'
require_relative 'database/guards'

module Molecule
  # The query pool, portable store and migration factory are independently replaceable.
  class Database
    Bond.expect_bond(:database)
    Bond.expect_bond(:datastore)
    TX = :molecule_database_transaction
    NO_TRANSACTION = 'withTransaction(): the bonded database has no interactive transactions (Cloudflare D1). ' \
                     'Group the writes into one batch instead.'

    # Preserve the original application error and a failed rollback for diagnostics.
    class RollbackError < StandardError
      attr_reader :errors

      def initialize(work, rollback)
        @errors = [work, rollback]
        super('withTransaction(): the work failed and so did the rollback')
      end
    end

    class << self
      def pool=(value)
        Bond.bond(:database, value)
      end

      def store=(value)
        Bond.bond(:datastore, value)
      end

      def migrator=(value)
        Bond.bond('database-migrator', value)
      end

      def pool? = Bond.bonded?(:database)
      def store? = Bond.bonded?(:datastore)
      def migrator? = Bond.bonded?('database-migrator')

      def pool
        Bond.require(:database)
      rescue Bond::ConfigurationError
        raise Bond::ConfigurationError,
              I18n.t('database.error.noProvider', default: 'Database pool not configured. Call setPool() first.')
      end

      def store
        Bond.require(:datastore)
      rescue Bond::ConfigurationError
        raise Bond::ConfigurationError,
              I18n.t('database.error.storeNotConfigured', default: 'DataStore not configured. Call setStore() first.')
      end

      def migrator
        Bond.require('database-migrator')
      rescue Bond::ConfigurationError
        raise Bond::ConfigurationError, 'Database migrator not configured. Call setMigrator() first.'
      end

      def run_migrations(path, options = nil)
        migrator.call(path, options).call
        nil
      end

      def query(text, values = nil) = pool.query(text, values)
      def connect = pool.connect
      def close = pool.close
      def active_transaction = Thread.current[TX]

      def with_transaction(&)
        return yield if active_transaction

        current = pool
        raise NO_TRANSACTION unless current.respond_to?(:transaction)

        transaction = current.transaction
        result = work(transaction, &)
        transaction.commit
        result
      end

      def find_by_id(table, id) = store.find_by_id(table, id)
      def create(table, data) = store.create(table, data)
      def update_by_id(table, id, data) = store.update_by_id(table, id, data)
      def delete_by_id(table, id) = store.delete_by_id(table, id)

      def find_one(table, where = Guards::UNSET)
        Guards.conditions(where, 'findOne(table, where)')
        store.find_one(table, where)
      end

      def count(table, where = Guards::UNSET)
        return store.count(table) if where.equal?(Guards::UNSET)

        Guards.conditions(where, 'count(table, where)')
        store.count(table, where)
      end

      def find_many(table, options = Guards::UNSET)
        return store.find_many(table) if options.equal?(Guards::UNSET)

        Guards.options(options)
        store.find_many(table, options)
      end

      def update_many(table, where, data)
        Guards.conditions(where, 'updateMany(table, where)')
        store.update_many(table, where, data)
      end

      def delete_many(table, where = Guards::UNSET)
        Guards.conditions(where, 'deleteMany(table, where)')
        store.delete_many(table, where)
      end

      private

      def work(transaction)
        Thread.current[TX] = transaction
        completed = false
        result = yield
        completed = true
        result
      ensure
        Thread.current[TX] = nil
        rollback(transaction, $ERROR_INFO) unless completed
      end

      def rollback(transaction, error)
        transaction.rollback
      rescue StandardError => e
        raise RollbackError.new(error, e), cause: e
      end
    end
  end
end
