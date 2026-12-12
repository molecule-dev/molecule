# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule'

class BondTest < Minitest::Test
  B = Molecule::Bond
  OPERATIONS = { 'isBonded' => :bonded?, 'unbondAll' => :unbond_all, 'getAll' => :get_all,
                 'validateBonds' => :validate_bonds, 'expectBond' => :expect_bond,
                 'unexpectBond' => :unexpect_bond }.freeze

  def teardown
    B.configure(strict: false)
    B.reset
    %i[db cache].each { |type| B.unexpect_bond(type) }
  end

  CALLS = [
    %w[expectBond db], %w[expectBond cache], ['bond', 'db', 'pg', 1], ['validateBonds'],
    %w[require db], %w[require db sqlite], ['bond', 'db', 2], %w[get db],
    %w[getAll db], %w[require db pg], %w[isBonded db pg], ['configure', { strict: true }],
    ['bond', 'db', 3], ['bond', 'db', 'pg', 4], %w[get db pg], ['bond', 'db', nil],
    %w[isBonded db], %w[unbond db pg], %w[unbond db pg], ['bond', 'db', 4],
    %w[unexpectBond cache], ['validateBonds'], ['reset'], ['validateBonds'],
    ['bond', 'db', 'pg', 5], %w[unbondAll db], %w[getAll db]
  ].freeze

  def test_registry
    calls = CALLS
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/bond.mjs'), JSON.generate(calls))
    assert_predicate status, :success?
    assert_equal(JSON.parse(output), calls.map { |operation, *args| execute(operation, args) })
  end

  def test_concurrent_registration
    B.configure(strict: true)
    winners = 12.times.map do |id|
      Thread.new do
        B.bond(:db, id)
        id
      rescue B::ConfigurationError
        nil
      end
    end.map(&:value).compact
    assert_equal [B.require('db')], winners
  end

  private

  def execute(operation, args)
    return B.configure(**args.first) && nil if operation == 'configure'

    result = B.public_send(OPERATIONS.fetch(operation, operation), *args)
    result if %w[get getAll require isBonded unbond].include?(operation)
  rescue B::ConfigurationError => e
    { 'error' => e.message }
  end
end
