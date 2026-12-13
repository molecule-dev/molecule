# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

class RailsTest
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/articles.mjs'))
  raise 'Published article handlers unavailable' unless status.success?

  ARTICLES = JSON.parse(output)

  def test_articles
    author = signup
    @cookies = { 'author' => @cookie, nil => '' }
    reader = reader_signup
    @cookies['reader'] = @cookie
    Molecule::Bond.require(:database).follows.follow(reader, 'user', author)
    @authors = { author => 'author', reader => 'reader' }
    @ids = {}
    ARTICLES.each { |event| compare_article(event) }
  end

  private

  def reader_signup
    result = send_json('POST', '/users', email: 'reader@example.test', password: 'passphrase')
    assert_equal 201, result.status
    capture_cookie(result)
    cookie_claims.fetch('userId')
  end

  def article_path(event)
    query = event.fetch('query').dup
    %w[authorId favoritedBy].each do |key|
      query[key] = @authors.invert.fetch(query[key]) if query.key?(key)
    end
    "#{event.fetch('path')}?#{URI.encode_www_form(query)}"
  end

  def compare_article(event)
    @cookie = @cookies.fetch(event['actor'])
    path = article_path(event)
    result = send_json(event.fetch('method'), path, event.fetch('body'))
    assert_equal event.fetch('status'), result.status, path
    return assert_empty(result.body) if result.status == 204

    compare_data(event.fetch('data'), JSON.parse(result.body), path)
  end

  def compare_data(expected, actual, path)
    expected = expected.deep_dup
    if expected.is_a?(Hash) && expected.key?('data')
      compare_list(expected['data'], actual.fetch('data'), path)
    elsif expected.is_a?(Hash) && expected.key?('slug')
      article_fields(expected, actual)
    end
    assert_equal expected, actual, path
  end

  def compare_list(expected, actual, path)
    assert_equal expected.size, actual.size, path
    expected.zip(actual).each { |left, right| article_fields(left, right) }
  end

  def article_fields(expected, actual)
    id = actual.fetch('id')
    assert_match(/\A[0-9a-f-]{36}\z/, id)
    @ids[id] ||= expected.fetch('id')
    actual['id'] = @ids.fetch(id)
    actual['authorId'] = @authors.fetch(actual.fetch('authorId'))
    [expected, actual].each { |row| normalize_times(row) }
  end

  def normalize_times(row)
    %w[createdAt updatedAt publishedAt].each do |key|
      time = row.fetch(key)
      row[key] = Time.iso8601(time).utc? if time
    end
  end
end
