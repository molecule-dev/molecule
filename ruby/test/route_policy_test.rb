# frozen_string_literal: true

require_relative 'rails_test'

class RailsTest
  def test_injected_resources_only
    packages = %w[@molecule/api-resource-user @molecule/api-resource-article @molecule/api-cache-memory]
    policy = Molecule::RoutePolicy.new(packages)
    Molecule::Bond.bond('resource-routes', policy)
    check_user_routes(policy)
    assert_equal 401, send_json('GET', '/users/me').status
    assert_equal 200, send_json('GET', '/articles').status
    assert_hidden_resources
    signup
    assert_hidden_resources
    activate_devices(packages)
  end

  private

  def check_user_routes(policy)
    assert policy.allow?('factor')
    assert policy.allow?('recovery')
    refute policy.allow?('cache')
    refute policy.allow?('unregistered')
  end

  def assert_hidden_resources
    %w[/devices /devices/push/public-key /bookmarks /following /article/test/comments
       /article/test/reactions].each do |url|
      response = send_json('GET', url)
      assert_equal 404, response.status, url
      assert_empty response.body
    end
    assert_equal 404, send_json('POST', '/bookmarks').status
    assert_equal 404, send_json('DELETE', '/devices/other').status
  end

  def activate_devices(packages)
    packages << '@molecule/api-resource-device'
    assert_equal 404, send_json('GET', '/devices').status
    Molecule::Bond.bond('resource-routes', Molecule::RoutePolicy.new(packages))
    assert_equal 200, send_json('GET', '/devices').status
    assert_equal 404, send_json('GET', '/bookmarks').status
  end
end
