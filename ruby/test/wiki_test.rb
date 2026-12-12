# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

class RailsTest
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/wiki.mjs'))
  raise 'Published wiki routes unavailable' unless status.success?

  WIKI = JSON.parse(output)

  def test_wiki
    search = WikiSearch.new([])
    Molecule::Bond.bond(:search, search)
    wiki_sessions
    WIKI.fetch('events').each { |event| replay_wiki(event) }
    assert_equal(2, search.events.count { |entry| entry.first == 'delete' })
    assert_equal translate_wiki(WIKI.fetch('extra')), JSON.parse(JSON.generate(search.events))
  end

  WikiSearch = Data.define(:events) do
    def create_index(*args) = events.push(['create_index', *args])
    def index(*args) = events.push(['index', *args])
    def delete(*args) = events.push(['delete', *args])
  end

  private

  def wiki_sessions
    owner = signup
    @wiki_cookies = { 'owner' => @cookie, 'anon' => '' }
    other = send_json('POST', '/users', email: 'reader@example.test', password: 'passphrase')
    assert_equal 201, other.status
    capture_cookie(other)
    @wiki_cookies['other'] = @cookie
    @wiki_ids = {}
    seed_spaces(owner)
  end

  def seed_spaces(owner)
    spaces = WIKI.fetch('events').select { |event| event['status'] == 201 }.map { |event| event['data']['space_id'] }
    spaces.uniq.each_with_index do |id, index|
      Molecule::Bond.require(:database).wiki_spaces.create!(id:, owner_id: owner, is_public: index == 1,
                                                            name: "Wiki #{index}", slug: "wiki-#{index}")
    end
  end

  def replay_wiki(event)
    @cookie = @wiki_cookies.fetch(event['actor'])
    result = wiki_request(event)
    assert_equal event.fetch('status'), result.status
    return assert_empty(result.body) if event['data'].nil?

    compare_wiki(event, JSON.parse(result.body))
  end

  def wiki_request(event)
    send_json(event['method'], translate_wiki(event['path']), translate_wiki(event['body']))
  end

  def translate_wiki(value)
    JSON.parse(@wiki_ids.reduce(JSON.generate(value)) { |memo, (left, right)| memo.gsub(left, right) })
  end

  def compare_wiki(event, actual)
    expected = event.fetch('data').deep_dup
    if event['status'] == 201
      assert_match(Molecule::Middleware::Validation::Schema::UUID, actual.fetch('id'))
      refute_includes @wiki_ids.values, actual['id']
      @wiki_ids[expected.fetch('id')] = actual['id']
    end
    [expected, actual].each { |value| wiki_times(value) }
    assert_equal translate_wiki(expected), actual, event['path']
  end

  def wiki_times(value)
    Array.wrap(value).each do |row|
      next unless row.key?('space_id')

      %w[created_at updated_at].each do |key|
        stamp = row.delete(key)
        assert_equal stamp, Time.iso8601(stamp).utc.iso8601(3)
      end
    end
  end
end
