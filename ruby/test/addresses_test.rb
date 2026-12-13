# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

class RailsTest
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/addresses.mjs'))
  raise 'Published address routes unavailable' unless status.success?

  ADDRESSES = JSON.parse(output)

  def test_addresses
    address_sessions(ADDRESSES.fetch('users'))
    ADDRESSES.fetch('events').each { |event| compare_address(event) }
  end

  private

  def address_sessions(users)
    @address_ids = { users.fetch('owner') => signup }
    @address_sessions = { 'owner' => @cookie, 'anon' => '' }
    other = send_json('POST', '/users', email: 'second@example.test', password: 'passphrase')
    assert_equal 201, other.status
    @address_ids[users.fetch('other')] = JSON.parse(other.body).fetch('user').fetch('id')
    capture_cookie(other)
    @address_sessions['other'] = @cookie
  end

  def compare_address(event)
    @cookie = @address_sessions.fetch(event['actor'])
    path = address_ids(event['path'])
    result = send_json(event['method'], path, event['body'])
    assert_equal event.fetch('status'), result.status, path
    return assert_empty(result.body) if result.status == 204

    compare_address_body(event, JSON.parse(result.body))
  end

  def address_ids(text)
    @address_ids.reduce(text) { |memo, (left, right)| memo.gsub(left, right) }
  end

  def compare_address_body(event, actual)
    expected = event.fetch('data').deep_dup
    register_address(expected, actual) if event['status'] == 201
    [expected, actual].each { |body| address_times(body) }
    assert_equal JSON.parse(address_ids(JSON.generate(expected))), actual, event['path']
  end

  def register_address(expected, actual)
    assert_match(Molecule::Middleware::Validation::Schema::UUID, actual.fetch('id'))
    refute_includes @address_ids.values, actual['id']
    @address_ids[expected.fetch('id')] = actual['id']
  end

  def address_times(body)
    body.fetch('data', [body]).each do |row|
      next unless row.key?('id')

      %w[createdAt updatedAt].each do |key|
        value = row.delete(key)
        assert_equal value, Time.iso8601(value).utc.iso8601(3)
      end
    end
  end
end
