# frozen_string_literal: true

module Molecule
  # The application database owns task storage and its owner indexes.
  class Database
    # Owner constraints are applied before reading or mutating a task.
    class Task < Record
      self.table_name = 'molecule_tasks'
      RULES = { 'day' => 'daily', 'week' => 'weekly', 'month' => 'monthly', 'year' => 'yearly' }.freeze

      def self.prepare(db)
        return if db.table_exists?(table_name)

        db.create_table(table_name, id: :string) do |t|
          t.string :owner_id, null: false
          t.string :parent_id
          t.text :title, null: false
          t.text :description, :recurrence_rule, :due_time
          t.date :due_date
          completion_fields(t)
        end
      end

      def self.completion_fields(table)
        table.integer :priority, default: 4, null: false
        table.float :position, default: 0, null: false
        table.boolean :is_completed, default: false, null: false
        table.datetime :completed_at
        table.timestamps
        table.index %i[owner_id is_completed position]
        table.index %i[owner_id parent_id]
        table.index %i[owner_id due_date]
      end

      def self.list(owner_id, query)
        rows = where(owner_id:).where(query.slice('parent_id', 'due_date'))
        rows = rows.where(is_completed: query['completed']) if query.key?('completed')
        rows = filter_dates(rows, query['filter'])
        rows.order(priority: :desc, position: :asc).limit(query['limit']).offset(query['offset']).map(&:public_fields)
      end

      def self.filter_dates(rows, filter)
        case filter
        when 'today' then rows.where(due_date: Time.now.utc.to_date, is_completed: false)
        when 'upcoming' then rows.where(is_completed: false).where.not(due_date: nil)
        else rows
        end
      end

      def self.reposition(owner_id, items)
        items.sum do |item|
          where(owner_id:, id: item.fetch('id')).update_all(position: item.fetch('position'))
        end
      end

      def apply(patch)
        with_lock do
          self.completed_at = Time.now.utc if patch['is_completed'] && !is_completed
          self.completed_at = nil if patch['is_completed'] == false
          update!(patch)
        end
        public_fields
      end

      def public_fields
        { id:, title:, description:, priority:, due_date: due_date&.iso8601, due_time:, parent_id:,
          recurrence_rule:, recurring:, completed: is_completed, position:, **dates }
      end

      def dates
        { completed_at: completed_at&.utc&.iso8601(3), created_at: created_at.utc.iso8601(3),
          updated_at: updated_at.utc.iso8601(3) }
      end

      def recurring
        unit = recurrence_rule.to_s[/\Aevery\s+\d+\s+(day|week|month|year)s?\z/i, 1]
        RULES[unit&.downcase]
      end
    end

    def tasks = Task
  end
end
