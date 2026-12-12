# frozen_string_literal: true

require_relative '../support'
require_relative 'schema'

module Molecule
  module Resources
    module Domain
      module Grade
        DEFAULT_GRADE_SCALE = {
          'name' => 'US 4.0 plus/minus',
          'rungs' => [
            { 'letter' => 'A', 'minPercent' => 93, 'gpaPoints' => 4.0 },
            { 'letter' => 'A-', 'minPercent' => 90, 'gpaPoints' => 3.7 },
            { 'letter' => 'B+', 'minPercent' => 87, 'gpaPoints' => 3.3 },
            { 'letter' => 'B', 'minPercent' => 83, 'gpaPoints' => 3.0 },
            { 'letter' => 'B-', 'minPercent' => 80, 'gpaPoints' => 2.7 },
            { 'letter' => 'C+', 'minPercent' => 77, 'gpaPoints' => 2.3 },
            { 'letter' => 'C', 'minPercent' => 73, 'gpaPoints' => 2.0 },
            { 'letter' => 'C-', 'minPercent' => 70, 'gpaPoints' => 1.7 },
            { 'letter' => 'D+', 'minPercent' => 67, 'gpaPoints' => 1.3 },
            { 'letter' => 'D', 'minPercent' => 60, 'gpaPoints' => 1.0 },
            { 'letter' => 'F', 'minPercent' => 0, 'gpaPoints' => 0.0 }
          ].freeze
        }.freeze

        # Pure letter-grade scale resolution matching grade/src/scale.ts.
        module Scale
          module_function

          def resolve_rung(percent, scale)
            rungs = Support.normalize_hash(scale)['rungs'] || []
            sorted = rungs.map { |r| Support.normalize_hash(r) }.sort_by { |r| -r['minPercent'].to_f }
            sorted.find { |rung| percent >= rung['minPercent'] }
          end

          def resolve_letter(percent, scale) = resolve_rung(percent, scale)&.[]('letter')

          def to_percent(score_points, max_points)
            return nil if max_points <= 0

            Support.js_num((score_points.to_f / max_points) * 100.0)
          end
        end

        # Course-average, GPA, and transcript aggregators matching grade/src/aggregate.ts.
        module Aggregate
          module_function

          def bucket_by_key(grades, &key_of)
            buckets = {}
            grades.each do |grade|
              key = key_of.call(grade)
              b = buckets[key] ||= { 'earnedPoints' => 0, 'possiblePoints' => 0, 'gradeCount' => 0 }
              b['earnedPoints'] = Support.js_num(b['earnedPoints'] + grade['scorePoints'])
              b['possiblePoints'] = Support.js_num(b['possiblePoints'] + grade['maxPoints'])
              b['gradeCount'] += 1
            end
            buckets
          end

          def get_course_average(enrollment_id, scale = nil)
            grades = Database.find_many(TABLE, where: [{ field: 'enrollmentId', operator: '=', value: enrollment_id }])
            return nil if grades.empty?

            course_average(grades, enrollment_id, scale)
          end

          def course_average(grades, enrollment_id, scale)
            earned, possible = %w[scorePoints maxPoints].map do |field|
              Support.js_num(grades.sum { |grade| grade[field] })
            end
            avg = Scale.to_percent(earned, possible)
            letter = avg && scale ? Scale.resolve_letter(avg, scale) : nil
            grades.first.slice('userId', 'courseId').merge('enrollmentId' => enrollment_id, 'earnedPoints' => earned,
                                                           'possiblePoints' => possible, 'averagePercent' => avg,
                                                           'letter' => letter, 'gradeCount' => grades.length)
          end

          def get_gpa(user_id, scale)
            grades = Database.find_many(TABLE, where: [{ field: 'userId', operator: '=', value: user_id }])
            return nil if grades.empty?

            total_pts, count = accumulate_gpa(bucket_by_key(grades) { |g| g['courseId'] }, scale)
            return nil if count.zero?

            { 'userId' => user_id, 'gpa' => Support.js_num(total_pts.to_f / count), 'courseCount' => count }
          end

          def accumulate_gpa(buckets, scale)
            total_pts = 0.0
            count = 0
            buckets.each_value do |b|
              next unless b['possiblePoints'].positive?

              rung = Scale.resolve_rung((b['earnedPoints'].to_f / b['possiblePoints']) * 100.0, scale)
              next unless rung

              total_pts += rung['gpaPoints']
              count += 1
            end
            [total_pts, count]
          end

          def get_transcript(user_id, scale = nil)
            grades = Database.find_many(TABLE, where: [{ field: 'userId', operator: '=', value: user_id }],
                                               orderBy: [{ field: 'postedAt', direction: 'asc' }])
            return nil if grades.empty?

            by_course = group_transcript_courses(grades)
            lines, total_pts, count = build_transcript_lines(by_course, scale)
            { 'userId' => user_id, 'lines' => lines,
              'gpa' => count.positive? ? Support.js_num(total_pts.to_f / count) : nil }
          end

          def group_transcript_courses(grades)
            grades.each_with_object({}) do |g, map|
              entry = map[g['courseId']] ||= { 'earned' => 0, 'possible' => 0, 'count' => 0,
                                               'enrollmentId' => g['enrollmentId'] }
              entry['earned'] += g['scorePoints']
              entry['possible'] += g['maxPoints']
              entry['count'] += 1
            end
          end

          def build_transcript_lines(by_course, scale)
            points = []
            lines = by_course.map do |course_id, bucket|
              line, rung = transcript_line(course_id, bucket, scale)
              points << rung['gpaPoints'] if rung
              line
            end
            [lines, points.sum(0.0), points.size]
          end

          def transcript_line(course_id, bucket, scale)
            average = Scale.to_percent(*bucket.values_at('earned', 'possible'))
            rung = Scale.resolve_rung(average, scale) if average && scale
            line = { 'courseId' => course_id, 'enrollmentId' => bucket['enrollmentId'], 'averagePercent' => average,
                     'letter' => rung&.[]('letter'), 'gradeCount' => bucket['count'] }
            [line, rung]
          end
        end
      end
    end
  end
end
