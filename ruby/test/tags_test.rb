# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

# Match the published handlers on a dedicated PostgreSQL session with temporary tables.
module TagReplay
  ROUTES = {
    'create' => %w[POST /tags], 'list' => %w[GET /tags], 'popular' => %w[GET /tags/popular],
    'read' => %w[GET /tags/%<id>s], 'update' => %w[PATCH /tags/%<id>s], 'del' => %w[DELETE /tags/%<id>s],
    'getBySlug' => %w[GET /tags/%<slug>s/resources],
    'addTag' => %w[POST /%<resourceType>s/%<resourceId>s/tags],
    'removeTag' => %w[DELETE /%<resourceType>s/%<resourceId>s/tags/%<tagId>s]
  }.freeze

  private

  def tag_reference
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/tags.mjs'), err: File::NULL)
    raise 'Published tag handlers unavailable' unless status.success?

    JSON.parse(output.lines.last)
  end

  def tag_sessions
    @admin = signup
    @sessions = { nil => '', 'admin' => @cookie }
    result = send_json('POST', '/users', email: 'editor@example.test', password: 'passphrase')
    assert_equal 201, result.status
    capture_cookie(result)
    @sessions['editor'] = @cookie
    @editor = JSON.parse(result.body).dig('user', 'id')
    configure_tag_access
  end

  def configure_tag_access
    admin = @admin
    provider = Object.new
    provider.define_singleton_method(:can) do |subject, action, resource|
      [subject, action, resource] == ["user:#{admin}", 'manage', 'tag']
    end
    Molecule::Bond.bond(:permissions, provider)
    Molecule::TagAccess.register('post', ->(ctx) { ctx[:userId] == @editor && ctx[:resourceId] == 'own' })
    Molecule::TagAccess.register('broken', ->(_) { raise 'test resolver' })
  end

  def compare_tag(event)
    @cookie = @sessions.fetch(event.fetch('actor'))
    method, path = tag_route(event)
    result = send_json(method, path, replace_ids(event['body']))
    assert_equal event.fetch('status'), result.status, "#{method} #{path}"
    return assert_empty(result.body) if result.status == 204

    compare_tag_data(event['data'], JSON.parse(result.body))
  end

  def tag_route(event)
    method, path = ROUTES.fetch(event.fetch('handler'))
    path = format(path, replace_ids(event['params']).symbolize_keys) if path.include?('%')
    [method, "#{path}?#{URI.encode_www_form(event['query'])}"]
  end

  def replace_ids(data)
    data.transform_values { |value| @tag_ids.fetch(value, value) }
  end

  def compare_tag_data(expected, actual)
    if expected.is_a?(Array)
      assert_equal expected.size, actual.size
      expected.zip(actual).each { |left, right| compare_tag_data(left, right) }
      return
    end
    map_tag_fields(expected, actual)
    %w[tag resources].each do |key|
      compare_tag_data(expected.delete(key), actual.delete(key)) if expected.key?(key)
    end
    assert_equal replace_ids(expected), actual
  end

  def map_tag_fields(expected, actual)
    if expected.key?('id')
      assert_match(/\A[0-9a-f-]{36}\z/, actual.fetch('id'))
      @tag_ids[expected['id']] ||= actual['id']
    end
    %w[createdAt updatedAt taggedAt].each do |key|
      next unless expected.key?(key)

      assert Time.iso8601(expected.delete(key))
      assert Time.iso8601(actual.delete(key))
    end
  end
end

class RailsTest
  include TagReplay

  def test_tags
    tag_sessions
    @tag_ids = {}
    events = tag_reference
    assert_equal 39, events.size
    events.each { |event| compare_tag(event) }
  end

  def test_tag_claims
    policy = Molecule::TagAccess
    refute policy.admin?('role' => 'admin')
    refute policy.admin?('userId' => 'a', 'roles' => 'admin')
    %w[isAdmin role roles permissions permissions].zip([true, 'admin', ['admin'], ['admin'], ['tag:manage']]) do |k, v|
      assert policy.admin?('userId' => 'a', k => v)
    end
    policy.register('other', ->(_) { 'true' })
    refute policy.allowed?('other', 'id', 'a')
    assert policy.unregister('other')
    refute policy.unregister('other')
  end
end
