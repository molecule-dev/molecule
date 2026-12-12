# frozen_string_literal: true

require_relative 'formula_engine/dependencies'
require_relative 'formula_engine/evaluator'
require_relative 'formula_engine/functions'
require_relative 'formula_engine/parser'
require_relative 'formula_engine/references'
require_relative 'formula_engine/sheet'
require_relative 'formula_engine/tokenizer'
require_relative 'formula_engine/values'

module Molecule
  module Utilities
    # Spreadsheet-style formula parser, evaluator, dependency graph, and Sheet container.
    module FormulaEngine
      BUILTIN_FUNCTIONS = Functions::BUILTIN_FUNCTIONS

      module_function

      def make_error(code, message = nil) = Values.make_error(code, message)
      def error?(value) = Values.error?(value)
      def first_error(values) = Values.first_error(values)
      def to_number(value) = Values.to_number(value)
      def to_string_value(value) = Values.to_string_value(value)
      def to_boolean(value) = Values.to_boolean(value)
      def date_to_serial(date) = Values.date_to_serial(date)
      def serial_to_date(serial) = Values.serial_to_date(serial)
      def compare_values(left, right) = Values.compare_values(left, right)
      def column_letters_to_index(letters) = References.column_letters_to_index(letters)
      def column_index_to_letters(index) = References.column_index_to_letters(index)
      def parse_cell_reference(ref) = References.parse_cell_reference(ref)
      def parse_cell_range(ref) = References.parse_cell_range(ref)
      def format_cell_reference(coord) = References.format_cell_reference(coord)
      def ref_of(coord) = References.format_cell_reference(coord)
      def iterate_range(range, &) = References.iterate_range(range, &)
      def coord_key(coord) = References.coord_key(coord)
      def tokenize(input) = Tokenizer.tokenize(input)
      def parse_formula(input) = Parser.parse_formula(input)
      def evaluate(node, resolve_cell, **) = Evaluator.evaluate(node, resolve_cell, **)
      def collect_references(node) = Dependencies.collect_references(node)
      def topological_sort(dependents, keys) = Dependencies.topological_sort(dependents, keys)
    end
  end
end
