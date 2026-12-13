# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

class RailsTest
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/tasks.mjs'))
  raise 'Published task routes unavailable' unless status.success?

  TASK_EVENTS = JSON.parse(output).fetch('events')

  def test_task_routes
    signup
    @task_sessions = { 'owner' => @cookie, 'anon' => '' }
    other = send_json('POST', '/users', email: 'other@example.test', password: 'passphrase')
    assert_equal 201, other.status
    capture_cookie(other)
    @task_sessions['other'] = @cookie
    @task_ids = {}
    TASK_EVENTS.each { |event| compare_task(event) }
  end

  private

  def task_path(event)
    "/tasks#{task_ids(event['path'])}".sub(%r{/\?}, '?').delete_suffix('/')
  end

  def task_payload(event) = JSON.parse(task_ids(JSON.generate(event['body'])))

  def compare_task(event)
    @cookie = @task_sessions.fetch(event['actor'])
    path = task_path(event)
    result = send_json(event['method'], path, task_payload(event))
    assert_equal event.fetch('status'), result.status, path
    return assert_empty(result.body) if result.status == 204

    compare_task_body(event, JSON.parse(result.body))
  end

  def task_ids(text)
    @task_ids.reduce(text) { |memo, (left, right)| memo.gsub(left, right) }
  end

  def compare_task_body(event, actual)
    expected = event.fetch('data').deep_dup
    register_task(expected, actual) if result_created?(event)
    [expected, actual].each do |body|
      rows = body.is_a?(Array) ? body : [body]
      rows.each { |row| task_times(row) if row.key?('id') }
    end
    assert_equal JSON.parse(task_ids(JSON.generate(expected))), actual, event['path']
  end

  def result_created?(event) = event['status'] == 201

  def register_task(expected, actual)
    assert_match(Molecule::Middleware::Validation::Schema::UUID, actual.fetch('id'))
    refute_includes @task_ids.values, actual['id']
    @task_ids[expected.fetch('id')] = actual['id']
  end

  def task_times(row)
    keys = %w[created_at updated_at]
    keys << 'completed_at' if row['completed']
    keys.each do |key|
      value = row.delete(key)
      assert_equal value, Time.iso8601(value).utc.iso8601(3)
    end
  end
end
