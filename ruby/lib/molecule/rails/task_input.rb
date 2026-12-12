# frozen_string_literal: true

require_relative 'resource_input'

module Molecule
  # Body and query validation for task CRUD and ordered moves.
  class TaskInput < ResourceInput
    def write(create:)
      field('title', :string, required: create, min: 1, max: 1000)
      field('description', :string, max: 10_000)
      field('parent_id', :uuid, nullable: true)
      field('priority', :integer, min: 1, max: 4)
      field('due_date', :date, nullable: true)
      field('due_time', :string, nullable: true)
      field('recurrence_rule', :string, nullable: true)
      field('position', :number)
      field('is_completed', :boolean) unless create
    end

    def query
      field('parent_id', :uuid, nullable: true)
      field('completed', :string_boolean)
      field('due_date', :date)
      field('filter', :choice, choices: %w[today upcoming])
      field('limit', :integer, min: 1, max: 500, coerce: true)
      field('offset', :integer, min: 0, coerce: true)
    end

    def reorder
      tasks = @input['tasks']
      return invalid('tasks', 'array', tasks) unless tasks.is_a?(Array)
      return issue('tasks', 'too_small', 'Too small: expected array to have >=1 items') if tasks.empty?

      @data['tasks'] = tasks.each_with_index.map { |task, index| move(task, index) }
    end

    private

    def move(task, index)
      unless task.is_a?(Hash)
        return issue("tasks.#{index}", 'invalid_type', "Invalid input: expected object, received #{type_of(task)}")
      end

      row = ResourceInput.new(task, errors, "tasks.#{index}.")
      row.field('id', :uuid, required: true)
      row.field('position', :number, required: true)
      row.data
    end
  end
end
