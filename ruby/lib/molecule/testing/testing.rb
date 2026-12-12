# frozen_string_literal: true

require_relative 'mocks_db_cache'
require_relative 'mocks_logger_queue'
require_relative 'fixtures'
require_relative 'helpers'

module Molecule
  # In-memory test mocks, resource fixtures, and assertion/polling helpers.
  module Testing
    @mock_database = MockDatabase.new
    @mock_cache = MockCache.new
    @mock_email = MockEmail.new
    @mock_logger = MockLogger.new
    @mock_queue = MockQueue.new

    class << self
      attr_reader :mock_database, :mock_cache, :mock_email, :mock_logger, :mock_queue
    end

    module_function

    def create_mock_database = MockDatabase.new
    def create_mock_cache = MockCache.new
    def create_mock_email = MockEmail.new
    def create_mock_logger = MockLogger.new
    def create_mock_queue = MockQueue.new

    def create_user_fixture(overrides = nil) = Fixtures.create_user_fixture(overrides)
    def create_device_fixture(overrides = nil) = Fixtures.create_device_fixture(overrides)
    def create_session_fixture(overrides = nil) = Fixtures.create_session_fixture(overrides)
    def create_many(factory, count) = Fixtures.create_many(factory, count)

    def wait(millis) = Helpers.wait(millis)
    def wait_for(condition, options = nil) = Helpers.wait_for(condition, options)
    def create_deferred = Helpers.create_deferred

    def expect_throws(callable = nil, error_type = nil, &)
      Helpers.expect_throws(callable, error_type, &)
    end

    def create_spy(implementation = nil, &) = Helpers.create_spy(implementation, &)
    def random_string(length = 10) = Helpers.random_string(length)
    def random_email = Helpers.random_email
    def random_uuid = Helpers.random_uuid
  end
end
