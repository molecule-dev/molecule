# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

# Helper methods for comment parity comparison.
module CommentParityHelpers
  COMMENT_METHODS = {
    'create' => 'POST', 'list' => 'GET', 'commentCount' => 'GET',
    'read' => 'GET', 'replies' => 'GET', 'update' => 'PUT', 'del' => 'DELETE'
  }.freeze

  private

  def register_comment_users
    %w[other moderator].each do |role|
      res = send_json('POST', '/users', email: "#{role}@example.test", password: 'passphrase')
      assert_equal 201, res.status
      capture_cookie(res)
      uid = cookie_claims.fetch('userId')
      @comment_cookies[role] = @cookie
      @comment_actors[uid] = role
    end
  end

  def post_access_allowed?(_type, id, action, viewer)
    return false if id == 'denied'
    return @comment_actors[viewer] == 'moderator' if action == :moderate

    true
  end

  def compare_comment_event(event)
    res = dispatch_comment_event(event)
    assert_equal event.fetch('status'), res.status
    return assert_empty(res.body) if res.status == 204

    compare_comment_payload(event.fetch('data'), JSON.parse(res.body), event)
  end

  def dispatch_comment_event(event)
    @cookie = @comment_cookies.fetch(event['actor'])
    method, path = comment_route(event)
    headers = event['actor'] ? {} : { 'HTTP_COOKIE' => '' }
    send_json(method, path, rewrite_parent_id(event['body']), headers)
  end

  def comment_route(event)
    handler = event.fetch('handler')
    [COMMENT_METHODS.fetch(handler), comment_path(handler, event.fetch('params'), event.fetch('query'))]
  end

  def comment_path(handler, params, query)
    qs = query.empty? ? '' : "?#{URI.encode_www_form(query)}"
    if %w[create list commentCount].include?(handler)
      base = "/#{params['resourceType']}/#{params['resourceId']}/comments"
      return handler == 'commentCount' ? "#{base}/count" : "#{base}#{qs}"
    end
    cid = @comment_id_map[params['commentId']] || params['commentId']
    handler == 'replies' ? "/comments/#{cid}/replies#{qs}" : "/comments/#{cid}"
  end

  def rewrite_parent_id(body)
    return body unless body.is_a?(Hash) && body['parentId']

    body.merge('parentId' => @comment_id_map.fetch(body['parentId']))
  end

  def compare_comment_payload(expected, actual, event)
    return assert_equal expected, actual if event.fetch('status') >= 400 || expected.key?('count')

    if expected.key?('data')
      assert_equal expected.slice('total', 'limit', 'offset'), actual.slice('total', 'limit', 'offset')
      expected['data'].zip(actual.fetch('data')).each { |left, right| compare_comment_row(left, right) }
    else
      compare_comment_row(expected, actual)
    end
  end

  def compare_comment_row(expected, actual)
    ref_id = expected.fetch('id')
    actual_id = actual.fetch('id')
    @comment_id_map[ref_id] ||= actual_id
    @comment_ids[actual_id] ||= ref_id
    actual = actual.dup
    actual.delete('author') unless expected.key?('author')
    remap_comment_ids(actual)
    strip_comment_times(expected.dup, actual)
  end

  def remap_comment_ids(actual)
    actual['id'] = @comment_ids.fetch(actual.fetch('id'))
    actual['userId'] = @comment_actors.fetch(actual['userId']) if actual['userId']
    actual['parentId'] = @comment_ids.fetch(actual['parentId']) if actual['parentId']
  end

  def strip_comment_times(expected, actual)
    %w[createdAt updatedAt editedAt].each do |key|
      next if expected[key].nil? && actual[key].nil?

      assert Time.iso8601(actual.delete(key))
      expected.delete(key)
    end
    assert_equal expected, actual
  end
end

class RailsTest
  include CommentParityHelpers

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/comments.mjs'))
  raise 'Published comment handlers unavailable' unless status.success?

  COMMENTS = JSON.parse(output)

  def test_comments_parity
    owner = signup
    @comment_cookies = { 'owner' => @cookie, nil => '' }
    @comment_actors = { owner => 'owner' }
    register_comment_users
    @comment_ids = {}
    @comment_id_map = {}
    Molecule::Bond.bond('resource-access', 'post', method(:post_access_allowed?))
    COMMENTS.fetch('events').each { |event| compare_comment_event(event) }
    verify_comment_numbers
  end

  private

  def verify_comment_numbers
    comments = Molecule::Bond.require(:database).comments
    by_num = comments.get_comment_by_number(1)
    assert_equal 1, by_num[:number]
    assert_equal 'Edited by owner', by_num[:body]
    assert_equal({ by_num[:id] => 1 }, comments.comment_numbers([by_num[:id]]))
  end
end
