# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

module DeviceAssertions
  private

  def verify_subscriptions(user, other)
    body = { hasPushSubscription: true, pushPlatform: 'apn', pushSubscription: { registrationId: 'reg' } }
    assert_equal 200, send_json('PATCH', "/devices/#{other}", body).status
    assert_equal [other], service.get_with_push_subscription(user).pluck(:id)
  end

  def bulk_revocation(user, current, other)
    devices = service
    events = []
    devices.on_revoked { |id| events << id }
    devices.delete_others_by_user_id(user, current)
    refute devices.exists?(other)
    assert devices.exists?(current)
    devices.delete_by_user_id(user)
    refute devices.exists?(current)
    assert_equal [nil, nil], events
  end
end

class RailsTest
  include DeviceAssertions

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/devices.mjs'))
  raise 'Device package unavailable' unless status.success?

  DEVICES = JSON.parse(output)
  DeviceKey = Struct.new(:public_key, :fetch_public_key)

  def test_device_keys
    expected = DEVICES.fetch('keys')
    assert_equal expected[0], public_key
    Molecule::Bond.bond('push-notifications', DeviceKey.new)
    assert_equal expected[1], public_key
    Molecule::Bond.bond('push-notifications', DeviceKey.new('fallback', 'remote'))
    assert_equal expected[2], public_key
  end

  def test_device_updates
    signup
    path = "/devices/#{cookie_claims.fetch('deviceId')}"
    DEVICES.fetch('updates').each do |body, expected|
      result = send_json('PATCH', path, body)
      data = JSON.parse(result.body)
      assert Time.iso8601(data['props'].delete('updatedAt')) if data.key?('props')
      assert_equal expected, { 'body' => data, 'statusCode' => result.status }
    end
    check_device(path)
  end

  def test_device_isolation
    user = signup
    foreign = Molecule::Bond.require(:database).devices.create!(user_id: SecureRandom.uuid)
    %w[GET DELETE PATCH].each do |method|
      assert_equal 403, send_json(method, "/devices/#{foreign.id}").status
    end
    assert_equal([user], list_devices.map { |row| row.fetch('userId') })
    assert foreign.reload
  end

  def test_device_service
    user = signup
    current = cookie_claims.fetch('deviceId')
    assert_equal current, service.create_or_update(user, 'Unknown')
    other = service.create_or_update(user, 'Second')
    assert service.exists?(other)
    assert_nil service.update_last_seen(other)
    verify_subscriptions(user, other)
    bulk_revocation(user, current, other)
  end

  def test_device_query
    user = signup
    devices = Molecule::Bond.require(:database).devices
    devices.create!(id: 'first', user_id: user, created_at: 1.day.ago)
    current = cookie_claims.fetch('deviceId')
    compare_query(current)
    revoke_device(current)
  end

  private

  def compare_query(current)
    rows = list_devices('?orderBy=createdAt&orderDirection=asc')
    assert_equal(DEVICES.dig('query', 'body'), rows.map { |row| normalize_device(row, current) })
    assert_equal ['first'], list_devices('?orderBy=createdAt&orderDirection=asc&limit=1').pluck('id')
    assert_empty list_devices('?after[createdAt]=2099-01-01')
  end

  def service = Molecule::Bond.require(:database).device_service

  def normalize_device(row, current)
    data = row.slice('id', 'isCurrent', 'userId')
    data['userId'] = 'owner' if row['userId'] == cookie_claims['userId']
    data['id'] = 'second' if row['id'] == current
    data
  end

  def check_device(path)
    result = send_json('GET', path)
    assert_equal 200, result.status
    data = JSON.parse(result.body).fetch('props')
    assert_equal 'Laptop', data['name']
    assert_equal cookie_claims.fetch('userId'), data.fetch('userId')
    assert_equal false, data['hasPushSubscription']
  end

  def public_key
    result = send_json('GET', '/devices/push/public-key')
    { 'body' => JSON.parse(result.body), 'statusCode' => result.status }
  end

  def list_devices(query = '')
    result = send_json('GET', "/devices#{query}")
    assert_equal 200, result.status
    JSON.parse(result.body)
  end

  def revoke_device(current)
    events = []
    remove = service.on_revoked { |id| events << id }
    result = send_json('DELETE', '/devices/first')
    assert_equal DEVICES.fetch('deleted'), { 'body' => JSON.parse(result.body), 'statusCode' => result.status }
    remove.call
    revoke_current(current, events)
  end

  def revoke_current(current, events)
    assert_equal 200, send_json('DELETE', "/devices/#{current}").status
    assert_equal DEVICES.fetch('revoked'), events
    assert_equal 401, send_json('GET', '/users/me').status
  end
end
