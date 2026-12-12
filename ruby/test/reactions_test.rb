# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

class RailsTest
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/reactions.mjs'))
  raise 'Published reaction handlers unavailable' unless status.success?

  REACTIONS = JSON.parse(output)

  def test_reactions
    @viewer = signup
    @reaction_ids = {}
    Molecule::Bond.bond('resource-access', 'post', ->(_, id, *, **) { id == 'allowed' })
    events = REACTIONS.fetch('events')
    events.take(13).each { |event| compare_reaction(event) }
    reaction_counts
    events.drop(13).each { |event| compare_reaction(event) }
  end

  def test_article_access
    signup
    body = { title: 'Post', body: 'content', status: 'draft' }
    response = send_json('POST', '/articles', body)
    path = "/article/#{JSON.parse(response.body).fetch('id')}"
    check_draft(path)
    assert_equal 200, send_json('PUT', '/articles/post', status: 'published').status
    check_cascade(path)
  end

  private

  def check_draft(path)
    assert_equal 404, send_json('POST', "#{path}/comments", body: 'Hi').status
    assert_equal 404, send_json('POST', "#{path}/reactions", type: 'like').status
    assert_equal 404, send_json('GET', "#{path}/reactions", {}, 'HTTP_COOKIE' => '').status
    assert_equal 200, send_json('GET', "#{path}/comments").status
  end

  def check_cascade(path)
    assert_equal 201, send_json('POST', "#{path}/comments", body: 'Hi').status
    assert_equal 201, send_json('POST', "#{path}/reactions", type: 'like').status
    assert_equal 204, send_json('DELETE', '/articles/post').status
    assert_equal 404, send_json('GET', "#{path}/comments").status
    assert_equal 0, Molecule::Database::Comment.count
    assert_equal 0, Molecule::Database::Reaction.count
  end

  def reaction_counts
    table = Molecule::Bond.require(:database).reactions
    assert_equal REACTIONS.fetch('counts'), table.counts('post', 'allowed')
    expected = REACTIONS.fetch('mine').pluck('type').sort
    assert_equal expected, table.user_reactions('post', 'allowed', @viewer).pluck(:kind).sort
  end

  def reaction_path(event)
    "/post/#{event['resourceId']}/reactions?#{URI.encode_www_form(event['query'])}"
  end

  def compare_reaction(event)
    path = reaction_path(event)
    headers = event['userId'] ? {} : { 'HTTP_COOKIE' => '' }
    response = send_json(event['method'], path, event['body'], headers)
    assert_equal event.fetch('status'), response.status, path
    return assert_empty(response.body) if response.status == 204

    compare_reaction_body(event.fetch('data').dup, JSON.parse(response.body))
  end

  def compare_reaction_body(expected, actual)
    if actual['id']
      assert_equal @viewer, actual['userId']
      actual['userId'] = 'viewer'
      actual['id'] = @reaction_ids[actual['id']] ||= expected.fetch('id')
      [expected, actual].each { |row| check_reaction_time(row) }
    end
    assert_equal expected, actual
  end

  def check_reaction_time(row)
    %w[createdAt updatedAt].each { |key| assert Time.parse(row.delete(key)) }
  end
end
