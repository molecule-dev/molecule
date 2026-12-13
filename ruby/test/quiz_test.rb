# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/utilities/quiz_grading'

class QuizTest < Minitest::Test
  API = Molecule::QuizGrading
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/quiz.mjs'))
  raise 'Published graders unavailable' unless status.success?

  REF = JSON.parse(output, symbolize_names: true)

  def test_grading
    REF[:cases].each do |row|
      question = row[:question]
      method = API.grader(question.fetch(:kind))
      assert_equal row[:graded], API.public_send(method, question[:payload], row[:answer])
      assert_equal row[:result], API.grade_answer(question, row[:answer], row[:opts])
    end
  end

  def test_speed_and_numeric_bounds
    REF[:speed].each { |args, expected| assert_equal expected, API.compute_speed_factor(*args) }
    assert_equal 'numeric.invalid', API.grade_numeric({ correct: 0 }, Float::NAN)[:explanation]
  end

  def test_text
    REF[:normalized].each { |value, options, expected| assert_equal expected, API.normalize_text(value, options) }
    REF[:distances].each { |left, right, expected| assert_equal expected, API.edit_distance(left, right) }
  end

  def test_schemas
    REF[:questions].each { |item, expected| assert_equal expected, API::Schemas.question?(item) }
    REF[:options].each { |item, expected| assert_equal expected, API::Schemas.options?(item) }
    REF[:results].each { |item, expected| assert_equal expected, API::Schemas.result?(item) }
  end
end
