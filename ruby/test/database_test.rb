# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'

DatabaseTrace = Struct.new(:log, :mode) do
  def commit
    log << 'commit'
    raise 'commit failed' if mode == 'commit'
  end

  def rollback
    log << 'rollback'
    raise 'rollback failed' if mode == 'rollback'
  end
end

class DatabaseTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/database.mjs'))
  raise 'Published database contracts failed' unless status.success?

  REF = JSON.parse(output)
  def setup
    require_relative '../lib/molecule/database'
    @db = Molecule::Database
    @calls = []
  end

  def teardown
    %i[database datastore].each { |name| Molecule::Bond.unexpect_bond(name) }
    Molecule::Bond.reset
  end

  def test_missing
    %i[pool store migrator].each_with_index do |method, index|
      refute @db.public_send("#{method}?")
      error = assert_raises(Molecule::Bond::ConfigurationError) { @db.public_send(method) }
      assert_equal REF['missing'][index], error.message
    end
  end

  def test_forwarding
    @db.pool = @db.store = recorder
    results = REF.fetch('ops').map { |method, *args| @db.public_send(convert(method), *args) }
    migrate
    assert_equal REF['calls'], @calls
    assert_equal REF['results'], results
  end

  def migrate
    @db.migrator = ->(path, opts) { -> { @calls << ['migrate', path, opts] } }
    @db.run_migrations('migrations', { 'namespace' => 'demo' })
  end

  def test_guards
    @db.store = recorder
    REF.fetch('malformed').each_with_index do |(method, *args), index|
      error = assert_raises(TypeError) { @db.public_send(convert(method), 't', *args) }
      assert_equal REF['errors'][index], error.message
    end
    assert_empty @calls
  end

  def test_transactions
    %w[ok work rollback commit unsupported].each_with_index do |mode, index|
      assert_equal REF['tx'][index], trace(mode)
    end
  end

  def test_isolation
    @db.pool = pool(DatabaseTrace.new([], 'ok'))
    @db.with_transaction do
      refute_nil @db.active_transaction
      assert_nil Fiber.new { @db.active_transaction }.resume
      assert_nil Thread.new { @db.active_transaction }.value
    end
    assert_nil @db.active_transaction
  end

  private

  def convert(method)
    method == 'end' ? 'close' : method.gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
  end

  def recorder
    instance = Object.new
    calls = @calls
    REF.fetch('ops').map(&:first).each do |method|
      instance.define_singleton_method(convert(method)) do |*args|
        calls << [method, *args]
        method
      end
    end
    instance
  end

  def pool(transaction)
    instance = Object.new
    instance.define_singleton_method(:transaction) do
      transaction.log << 'start'
      transaction
    end
    instance
  end

  def trace(mode)
    transaction = DatabaseTrace.new([], mode)
    @db.pool = mode == 'unsupported' ? Object.new : pool(transaction)
    run_work(transaction)
    transaction.log << !@db.active_transaction.nil?
  end

  def run_work(transaction)
    transaction.log << @db.with_transaction do
      @db.with_transaction do
        transaction.log << @db.active_transaction.equal?(transaction)
        raise 'failed' if %w[work rollback].include?(transaction.mode)

        42
      end
    end
  rescue StandardError => e
    record_error(transaction, e)
  end

  def record_error(transaction, error)
    transaction.log.push(error.message, error.respond_to?(:errors) ? error.errors.map(&:message) : nil)
  end
end
