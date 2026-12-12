# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

class RailsTest
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/follows.mjs'))
  raise 'Published follow handlers unavailable' unless status.success?

  FOLLOWS = JSON.parse(output)
  FOLLOW = '/follow/user/one'
  CHECK = '/follow/check/user/one'
  LIST = '/user/one/followers'

  def test_follow
    @events = []
    follow_request('POST', FOLLOW)
    @viewer = signup
    follow_requests
    check_follow_service
    unfollow_requests
    compare_follows
  end

  private

  def follow_requests
    2.times { follow_request('POST', FOLLOW) }
    follow_request('GET', CHECK)
    follow_request('GET', "#{LIST}?limit=999", 'HTTP_COOKIE' => '')
    follow_request('GET', '/following?limit=0&offset=1')
    follow_request('GET', '/following?limit=-1')
  end

  def unfollow_requests
    follow_request('DELETE', FOLLOW)
    follow_request('GET', CHECK)
    follow_request('GET', LIST, 'HTTP_COOKIE' => '')
    follow_request('DELETE', FOLLOW)
  end

  def follow_request(method, path, headers = {})
    result = send_json(method, path, {}, headers)
    @events << [result.status, result.body.empty? ? nil : JSON.parse(result.body)]
  end

  def check_follow_service
    service = Molecule::Bond.require(:database).follows
    counts = [service.follower_count('user', 'one'), service.following_count(@viewer)]
    ids = service.followed_ids(@viewer, 'user', %w[one one two])
    assert_equal FOLLOWS.fetch('rows'), [*counts, ids.to_a, service.following?(nil, 'user', 'one')]
  end

  def compare_follows
    expected = FOLLOWS.fetch('events')
    id = @events[1][1].fetch('id')
    assert_match(/\A[0-9a-f-]{36}\z/, id)
    assert_equal normalize_follows(expected, 'viewer'), normalize_follows(@events, @viewer)
  end

  def normalize_follows(events, viewer)
    data = events.deep_dup
    initial = data[1][1].dup
    data.each do |event|
      body = event.last
      next unless body

      rows = body['data'] || [body]
      rows.each { |row| normalize_follow(row, initial, viewer) if row['id'] }
    end
    data
  end

  def normalize_follow(row, initial, viewer)
    assert_equal viewer, row['followerId']
    assert_equal initial['id'], row['id']
    %w[createdAt updatedAt].each { |key| assert Time.parse(row.delete(key)) }
    row.delete('id')
    row.delete('followerId')
  end
end
