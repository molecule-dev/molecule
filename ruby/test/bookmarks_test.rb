# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

class RailsTest
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/bookmarks.mjs'))
  raise 'Published bookmark handlers unavailable' unless status.success?

  BOOKMARKS = JSON.parse(output)
  BOOKMARK_ROUTES = {
    'create' => %w[POST /bookmarks], 'list' => %w[GET /bookmarks], 'folders' => %w[GET /bookmarks/folders],
    'check' => %w[GET /bookmarks/check/post/one], 'del' => %w[DELETE /bookmarks/post/one]
  }.freeze

  def test_bookmarks
    @owner = signup
    @sessions = { 'owner' => @cookie, nil => '' }
    other = send_json('POST', '/users', email: 'second@example.test', password: 'passphrase')
    assert_equal 201, other.status
    capture_cookie(other)
    @sessions['other'] = @cookie
    @bookmark_ids = {}
    BOOKMARKS.each { |event| compare_bookmark(event) }
  end

  private

  def bookmark_route(event) = BOOKMARK_ROUTES.fetch(event.fetch('handler'))

  def compare_bookmark(event)
    @cookie = @sessions.fetch(event.fetch('actor'))
    method, path = bookmark_route(event)
    result = send_json(method, "#{path}?#{URI.encode_www_form(event['query'])}", event['body'])
    assert_equal event.fetch('status'), result.status, path
    return assert_empty(result.body) if result.status == 204

    bookmark_response(event, result)
  end

  def bookmark_response(event, result)
    compare_bookmark_data(event.fetch('data').deep_dup, JSON.parse(result.body))
  end

  def compare_bookmark_data(expected, actual)
    if expected['data']
      expected['data'].zip(actual.fetch('data')).each { |left, right| bookmark_fields(left, right) }
    elsif expected['id']
      bookmark_fields(expected, actual)
    end
    assert_equal expected, actual
  end

  def bookmark_fields(expected, actual)
    assert_equal @owner, actual.fetch('userId')
    actual['userId'] = 'owner'
    assert_match(/\A[0-9a-f-]{36}\z/, actual['id'])
    @bookmark_ids[expected['id']] ||= actual['id']
    expected['id'] = @bookmark_ids.fetch(expected['id'])
    [expected, actual].each { |row| bookmark_timestamps(row) }
  end

  def bookmark_timestamps(row)
    %w[createdAt updatedAt].each { |key| assert Time.parse(row.delete(key)) }
  end
end
