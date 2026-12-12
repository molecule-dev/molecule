# frozen_string_literal: true

require_relative 'authorizers'
require_relative 'scale'

module Molecule
  module Resources
    module Domain
      module Grade
        # Write serialization matching grade/src/write-lock.ts.
        module WriteLock
          @mutex = Mutex.new

          module_function

          def with_grade_write(enrollment_id: nil, grade_id: nil, &block)
            if Support.transactions_supported?
              pg = Support.postgres_pool?
              return Database.with_transaction { lock_grade(pg, enrollment_id, grade_id, &block) }
            end
            @mutex.synchronize(&block)
          end

          def lock_grade(postgres, enrollment_id, grade_id)
            if postgres && enrollment_id
              Database.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ["grades:#{enrollment_id}"])
            elsif postgres && grade_id
              Database.query('SELECT "id" FROM "grades" WHERE "id" = $1 FOR UPDATE', [grade_id])
            else
              Database.query('UPDATE "grades" SET "id" = "id" WHERE 1 = 0')
            end
            yield
          end
        end

        # HTTP handlers for grade CRUD endpoints.
        module Handlers
          module_function

          def create(req, res)
            return unless Authorizers.assert_admin?(res)

            GradeWrites.create(Support.normalize_hash(req.body), res)
          rescue StandardError
            Support.send_error(res, 500, 'grade.error.createFailed', 'Failed to post grade')
          end

          def list(req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless uid

            page, per_page = list_pagination(req.query)
            where = list_where(req.query, uid, Authorizers.grade_admin?(res))
            grades = Database.find_many(TABLE, where:, orderBy: [{ field: 'postedAt', direction: 'desc' }],
                                               limit: per_page, offset: (page - 1) * per_page)
            res.json({ 'data' => grades, 'page' => page, 'perPage' => per_page })
          rescue StandardError
            Support.send_error(res, 500, 'grade.error.listFailed', 'Failed to list grades')
          end

          def read(req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless uid

            grade = Database.find_by_id(TABLE, req.param('id'))
            return Support.send_error(res, 404, 'grade.error.notFound', 'Grade not found') unless grade
            return AggregateHandlers.forbidden(res) if grade['userId'] != uid && !Authorizers.grade_admin?(res)

            res.json(grade)
          rescue StandardError
            Support.send_error(res, 500, 'grade.error.readFailed', 'Failed to read grade')
          end

          def update(req, res)
            return unless Authorizers.assert_admin?(res)

            result = GradeWrites.perform_update(req.param('id'), Support.normalize_hash(req.body))
            respond_update(res, result)
          rescue StandardError
            Support.send_error(res, 500, 'grade.error.updateFailed', 'Failed to update grade')
          end

          def del(req, res)
            return unless Authorizers.assert_admin?(res)

            result = Database.delete_by_id(TABLE, req.param('id'))
            return Support.send_error(res, 404, 'grade.error.notFound', 'Grade not found') if result[:affected].zero?

            res.status(204).finish
          rescue StandardError
            Support.send_error(res, 500, 'grade.error.deleteFailed', 'Failed to delete grade')
          end

          def respond_update(res, result)
            return res.json(result[:data]) if result[:status] == 200

            Support.send_error(res, result[:status], result[:key], result[:message])
          end

          def list_pagination(query)
            page = [1, Support.js_parse_int(query['page'], 1)].max
            per_page = Support.js_parse_int(query['perPage'], 20).clamp(1, 100)
            [page, per_page]
          end

          def list_where(query, uid, admin)
            fields = query.slice('enrollmentId', 'courseId', 'assignmentId')
            fields['userId'] = admin ? query['userId'] : uid
            fields.filter_map do |field, value|
              { field:, operator: '=', value: } if non_empty?(value)
            end
          end

          def non_empty?(val) = val.is_a?(String) && !val.empty?
        end

        # Grade creation and updates under enrollment and row locks.
        module GradeWrites
          UUID_RE = /\A[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\z/i
          ID_FIELDS = { 'enrollmentId' => :enrollment_id, 'assignmentId' => :assignment_id,
                        'userId' => :student_id, 'courseId' => :course_id }.freeze

          module_function

          def create(input, res)
            ids = parse_ids(input)
            return missing_foreign_keys(res) if ids.values.any?(&:empty?)

            error = score_error(*input.values_at('scorePoints', 'maxPoints'))
            return respond_error(res, error) if error

            result = write_new_grade(ids, input)
            return res.status(201).json(result[:data]) if result[:status] == 201

            respond_error(res, result)
          end

          def respond_error(res, result)
            Support.send_error(res, result[:status], result[:key], result[:message])
          end

          def missing_foreign_keys(res)
            Support.send_error(res, 400, 'grade.error.foreignKeysRequired',
                               'enrollmentId, assignmentId, userId, and courseId are required')
          end

          def grade_identifier(value)
            return '' unless value.is_a?(String)

            id = value.strip
            UUID_RE.match?(id) ? id.downcase : id
          end

          def parse_ids(input)
            ID_FIELDS.to_h { |key, field| [field, grade_identifier(input[key])] }
          end

          def score_error(score, maximum)
            return invalid('scoreNumeric', 'scorePoints and maxPoints must be numbers') unless finite_scores?(score,
                                                                                                              maximum)
            return invalid('maxPointsPositive', 'maxPoints must be greater than zero') unless maximum.positive?
            if score.negative? || score > maximum
              return invalid('scoreOutOfRange',
                             'scorePoints must be between 0 and maxPoints')
            end

            nil
          end

          def finite_scores?(*values) = values.all? { |value| value.is_a?(Numeric) && value.finite? }
          def invalid(key, message, status = 400) = { status:, key: "grade.error.#{key}", message: }

          def write_new_grade(ids, input)
            WriteLock.with_grade_write(enrollment_id: ids[:enrollment_id]) do
              check_and_insert_grade(ids, input)
            end
          end

          def check_and_insert_grade(ids, input)
            enrollment = { field: 'enrollmentId', operator: '=', value: ids[:enrollment_id] }
            existing = Database.find_one(TABLE, [enrollment])
            return invalid_enrollment if enrollment_conflict?(existing, ids)
            return duplicate_grade if duplicate_assignment?(enrollment, ids[:assignment_id])

            { status: 201, data: Database.create(TABLE, new_grade_attrs(ids, input))[:data] }
          end

          def enrollment_conflict?(existing, ids)
            existing && (existing['userId'] != ids[:student_id] || existing['courseId'] != ids[:course_id])
          end

          def duplicate_assignment?(enrollment, assignment_id)
            Database.find_one(TABLE, [enrollment, { field: 'assignmentId', operator: '=', value: assignment_id }])
          end

          def invalid_enrollment
            invalid('invalidEnrollment', 'Enrollment is already associated with a different student or course')
          end

          def duplicate_grade = invalid('duplicate', 'This assignment already has a grade for the enrollment', 409)

          def new_grade_attrs(ids, input)
            score, max = input.values_at('scorePoints', 'maxPoints')
            fields = ID_FIELDS.transform_values { |key| ids[key] }
            letter = resolved_letter(score, max, input['scale'])
            details = { 'letter' => letter, 'comment' => input['comment'], 'postedAt' => Support.iso_now }
            fields.merge(input.slice('scorePoints', 'maxPoints'), details)
          end

          def resolved_letter(score, maximum, scale)
            percent = Scale.to_percent(score, maximum)
            Scale.resolve_letter(percent, scale) if percent && scale
          end

          def perform_update(id, input)
            WriteLock.with_grade_write(grade_id: id) do
              grade = Database.find_by_id(TABLE, id)
              next invalid('notFound', 'Grade not found', 404) unless grade

              apply_grade_patch(id, grade, input)
            end
          end

          def apply_grade_patch(id, grade, input)
            changes = input.slice('scorePoints', 'maxPoints').compact
            scores = grade.merge(changes)
            score, max = scores.values_at('scorePoints', 'maxPoints')
            error = score_error(score, max)
            return error if error

            data = changes.merge(input.slice('comment'), 'updatedAt' => Support.iso_now)
            data['letter'] = resolved_letter(score, max, input['scale']) if input['scale']
            { status: 200, data: Database.update_by_id(TABLE, id, data)[:data] }
          end
        end

        # HTTP handlers for grade aggregation endpoints (courseAverage, gpa, transcript).
        module AggregateHandlers
          module_function

          def course_average(req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless uid

            scale = req.query['scale'] == 'raw' ? nil : DEFAULT_GRADE_SCALE
            avg = Aggregate.get_course_average(req.param('enrollmentId'), scale)
            return Support.send_error(res, 404, 'grade.error.noGrades', 'No grades found') unless avg
            return forbidden(res) if avg['userId'] != uid && !Authorizers.grade_admin?(res)

            res.json(avg)
          rescue StandardError
            Support.send_error(res, 500, 'grade.error.courseAverageFailed', 'Failed to compute course average')
          end

          def gpa(req, res)
            target = authorize_student_aggregate(req, res)
            return unless target

            result = Aggregate.get_gpa(target, DEFAULT_GRADE_SCALE)
            return Support.send_error(res, 404, 'grade.error.noGrades', 'No grades found') unless result

            res.json(result)
          rescue StandardError
            Support.send_error(res, 500, 'grade.error.gpaFailed', 'Failed to compute GPA')
          end

          def transcript(req, res)
            target = authorize_student_aggregate(req, res)
            return unless target

            scale = req.query['scale'] == 'raw' ? nil : DEFAULT_GRADE_SCALE
            result = Aggregate.get_transcript(target, scale)
            return Support.send_error(res, 404, 'grade.error.noGrades', 'No grades found') unless result

            res.json(result)
          rescue StandardError
            Support.send_error(res, 500, 'grade.error.transcriptFailed', 'Failed to build transcript')
          end

          def authorize_student_aggregate(req, res)
            uid = Support.session_user_id(res)
            unless uid
              Support.send_unauthorized(res)
              return nil
            end
            target = req.param('userId')
            return target if target == uid || Authorizers.grade_admin?(res)

            forbidden(res)
            nil
          end

          def forbidden(res) = Support.send_error(res, 403, 'grade.error.forbidden', 'Access denied')
        end
      end
    end
  end
end
