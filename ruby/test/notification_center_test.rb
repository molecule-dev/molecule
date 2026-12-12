# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'

class NotificationCenterTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/notification_center.mjs'))
  raise 'Published notification database unavailable' unless status.success?

  REF = JSON.parse(output, symbolize_names: true)

  def setup
    require_relative '../lib/molecule/providers/sql/store'
    require_relative '../lib/molecule/providers/notification_center'
    @pool = Molecule::Providers::Sql::Pool.new(:sqlite, ':memory:')
    Molecule::Database.pool = @pool
    Molecule::Database.store = Molecule::Providers::Sql::Store.new(@pool)
    REF[:ddl].each { |sql| @pool.query(sql) }
    @api = Molecule::Providers::DatabaseNotificationCenter.new
    @message = REF.fetch(:notification)
    @events = []
  end

  def teardown
    @pool.close
    %i[database datastore].each { |name| Molecule::Bond.unexpect_bond(name) }
    Molecule::Bond.reset
  end

  def test_operations
    first = @api.send('alice', @message)
    @events << summarize(first)
    bulk
    ownership(first[:id])
    preferences
    rollback
    assert_equal REF[:events], JSON.parse(JSON.generate(@events), symbolize_names: true)
  end

  private

  def entry(user, **attrs) = { userId: user, notification: @message.merge(attrs) }

  def summarize(item)
    item.except(:createdAt, :id).merge(validDate: item[:createdAt].is_a?(Time),
                                       uuid: /\A[a-f0-9-]{36}\z/.match?(item[:id]))
  end

  def bulk
    batch = [entry('alice', type: 'other'), entry('bob')]
    @events << @api.send_bulk(batch).map { |item| summarize(item) }
  end

  def ownership(id)
    @events.push(@api.get_unread_count('alice'), @api.mark_read('bob', id), @api.delete('bob', id))
    page = @api.get_all('alice', type: 'comment', read: false, limit: 10)
    @events << page.merge(items: page[:items].map { |item| summarize(item) })
    mark_read(id)
  end

  def mark_read(id)
    @events.push(@api.mark_read('alice', id), @api.get_unread_count('alice'))
    @api.mark_all_read('alice')
    @events.push(@api.get_unread_count('alice'), @api.get_unread_count('bob'), @api.delete('alice', id))
  end

  def preferences
    @events << @api.get_preferences('alice')
    @api.set_preferences('alice', email: false, channels: { comment: true })
    @api.set_preferences('alice', sms: true)
    @events.push(@api.get_preferences('alice'), @api.get_preferences('bob'))
  end

  def rollback
    assert_raises(SQLite3::ConstraintException) { @api.send_bulk([entry('bob'), entry('bob', title: nil)]) }
    @events.push('rollback', @api.get_unread_count('bob'))
  end
end
