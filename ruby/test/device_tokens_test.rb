# frozen_string_literal: true

require 'minitest/autorun'
require 'tmpdir'
require 'open3'
require 'json'

class DeviceTokensTest < Minitest::Test
  def setup
    require_relative '../lib/molecule/resources/device_auth_token'
    require_relative '../lib/molecule/providers/sql/store'
    @api = Molecule::DeviceAuthToken
  end

  def teardown
    %i[database datastore].each { |name| Molecule::Bond.unexpect_bond(name) }
    Molecule::Bond.reset
  end

  def test_interoperability
    Dir.mktmpdir do |dir|
      @path = File.join(dir, 'tokens.sqlite')
      fixture = npm('issue')
      utilities(fixture)
      exercise(fixture)
    end
  end

  private

  def npm(action, input = {})
    args = ['node', File.join(__dir__, 'reference/device-tokens.mjs'), @path, action]
    raw, status = Open3.capture2(*args, stdin_data: JSON.generate(input))
    assert status.success?
    JSON.parse(raw, symbolize_names: true)
  end

  def utilities(data)
    data[:masks].each do |value, masked, digest|
      assert_equal masked, @api.mask_plaintext_token(value)
      assert_equal digest, @api.hash_plaintext_token(value)
    end
    data[:comparisons].each { |left, right, expected| assert_equal expected, @api.constant_time_equal(left, right) }
  end

  def exercise(fixture)
    pool = Molecule::Providers::Sql::Pool.new(:sqlite, @path)
    Molecule::Database.pool = pool
    Molecule::Database.store = Molecule::Providers::Sql::Store.new(pool)
    assert_nil @api.verify_token(fixture[:expired][:plaintext])
    assert_nil @api.verify_token('missing')
    assert_raises(RuntimeError) { @api.rotate_token('missing') }
    rotate(fixture[:issued])
  ensure
    pool&.close
  end

  def serialize(row)
    row.transform_values { |v| v.is_a?(Time) ? v.utc.iso8601(3) : v }
  end

  def rotate(original)
    previous = original[:plaintext]
    assert_equal original[:token], serialize(@api.verify_token(previous))
    rotated = @api.rotate_token(original[:token][:id])
    assert_nil @api.verify_token(previous)
    assert_match(/\Advt_[\w-]{43}\z/, rotated[:plaintext])
    exchange(previous, rotated)
  end

  def exchange(previous, rotated)
    @api.record_token_use(rotated[:token][:id], '192.0.2.1')
    @api.record_token_use(rotated[:token][:id], '')
    fresh = @api.issue_token(device_id: 'beta', prefix: 'iot_test_')
    results = npm('verify', previous:, rotated: rotated[:plaintext], fresh: fresh[:plaintext])
    compare(results, fresh, rotated)
  end

  def compare(results, fresh, rotated)
    assert_nil results[:previous]
    assert_nil results[:revoked]
    assert_nil @api.verify_token(fresh[:plaintext])
    assert_equal serialize(fresh[:token]), results[:other]
    refute_includes File.binread(@path), fresh[:plaintext]
    compare_used(results, rotated)
  end

  def compare_used(results, rotated)
    assert_equal '192.0.2.1', results[:used][:last_used_ip]
    assert_equal %w[read write], results[:used][:scopes]
    assert_equal serialize(@api.verify_token(rotated[:plaintext])), results[:used]
    assert_equal(results[:list], @api.list_tokens('alpha').map { |token| serialize(token) })
  end
end
