# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

class RailsTest
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/preferences.mjs'))
  raise 'Published notification preferences unavailable' unless status.success?

  PREFERENCES = JSON.parse(output)

  def test_preferences
    owner = signup
    sessions = preference_sessions
    flags = []
    PREFERENCES.fetch('events').each do |event|
      @cookie = sessions.fetch(event['actor'])
      check_preferences(event)
      flags.concat(preference_flags(owner)) if event['method'] == 'PUT' && event['actor'] == 'owner'
    end
    assert_equal PREFERENCES.fetch('extra'), flags
  end

  private

  def preference_sessions
    owner = @cookie
    other = send_json('POST', '/users', email: 'subscriber@example.test', password: 'passphrase')
    assert_equal 201, other.status
    capture_cookie(other)
    { 'owner' => owner, 'other' => @cookie, 'anon' => '' }
  end

  def preference_flags(owner)
    preferences = Molecule::Bond.require(:database).notification_preferences
    [%w[news email], %w[news push], %w[alerts sms], %w[alerts inApp], %w[absent sms]].map do |type, channel|
      preferences.enabled?(owner, type, channel)
    end
  end

  def check_preferences(event)
    result = send_json(event['method'], event['path'], event['body'])
    assert_equal event.fetch('status'), result.status, event['body'].inspect
    assert_equal event.fetch('data'), JSON.parse(result.body)
  end
end
