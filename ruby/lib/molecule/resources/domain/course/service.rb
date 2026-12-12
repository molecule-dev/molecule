# frozen_string_literal: true

require 'json'
require_relative '../support'
require_relative 'schema'

module Molecule
  module Resources
    module Domain
      module Course
        # Course, module, and module-item CRUD operations matching course/src/service.ts.
        module Service
          module_function

          def create_course(raw)
            input = Support.normalize_hash(raw)
            Database.create(COURSES_TABLE, {
                              org_id: input['org_id'], title: input['title'], description: input['description'],
                              slug: input['slug'], status: input['status'] || 'draft', created_by: input['created_by']
                            })[:data]
          end

          def get_course(course_id) = Database.find_by_id(COURSES_TABLE, course_id)

          def require_course(course_id)
            get_course(course_id) || raise(CourseNotFoundError, course_id)
          end

          def update_course(course_id, patch)
            Database.update_by_id(COURSES_TABLE, course_id, Support.normalize_hash(patch))[:data]
          end

          def delete_course?(course_id)
            Database.delete_by_id(COURSES_TABLE, course_id)[:affected].to_i.positive?
          end

          def list_courses(org_id, options = {})
            opts = Support.normalize_hash(options)
            limit = opts['limit'] || 20
            offset = opts['offset'] || 0
            where = [{ field: 'org_id', operator: '=', value: org_id }]
            where << { field: 'status', operator: '=', value: opts['status'] } if opts['status']
            data = Database.find_many(COURSES_TABLE, where:, orderBy: [{ field: 'created_at', direction: 'desc' }],
                                                     limit:, offset:)
            { 'data' => data, 'total' => Database.count(COURSES_TABLE, where), 'limit' => limit, 'offset' => offset }
          end

          def create_module(raw)
            input = Support.normalize_hash(raw)
            Database.create(COURSE_MODULES_TABLE, { course_id: input['course_id'], title: input['title'],
                                                    sort_order: input['sort_order'] })[:data]
          end

          def get_module(module_id) = Database.find_by_id(COURSE_MODULES_TABLE, module_id)

          def update_module(module_id, patch)
            Database.update_by_id(COURSE_MODULES_TABLE, module_id, Support.normalize_hash(patch))[:data]
          end

          def delete_module?(module_id)
            Database.delete_by_id(COURSE_MODULES_TABLE, module_id)[:affected].to_i.positive?
          end

          def list_modules(course_id)
            Database.find_many(COURSE_MODULES_TABLE, where: [{ field: 'course_id', operator: '=', value: course_id }],
                                                     orderBy: [{ field: 'sort_order', direction: 'asc' }])
          end

          def serialize_module_payload(payload)
            payload.is_a?(Hash) || payload.is_a?(Array) ? payload : JSON.generate(payload)
          end

          def create_module_item(raw)
            input = Support.normalize_hash(raw)
            Database.create(COURSE_MODULE_ITEMS_TABLE, {
                              module_id: input['module_id'], kind: input['kind'],
                              payload: serialize_module_payload(input['payload']), sort_order: input['sort_order']
                            })[:data]
          end

          def get_module_item(item_id) = Database.find_by_id(COURSE_MODULE_ITEMS_TABLE, item_id)

          def update_module_item(item_id, raw_patch)
            patch = Support.normalize_hash(raw_patch)
            patch['payload'] = serialize_module_payload(patch['payload']) if patch.key?('payload')
            Database.update_by_id(COURSE_MODULE_ITEMS_TABLE, item_id, patch)[:data]
          end

          def delete_module_item?(item_id)
            Database.delete_by_id(COURSE_MODULE_ITEMS_TABLE, item_id)[:affected].to_i.positive?
          end

          def list_module_items(module_id)
            Database.find_many(COURSE_MODULE_ITEMS_TABLE,
                               where: [{ field: 'module_id', operator: '=', value: module_id }],
                               orderBy: [{ field: 'sort_order', direction: 'asc' }])
          end

          class << self
            alias delete_course delete_course?
            alias delete_module delete_module?
            alias delete_module_item delete_module_item?
          end
        end

        # Enrollment CRUD and course ACL helpers matching course/src/service.ts.
        module EnrollmentService
          module_function

          def create_enrollment(raw)
            input = Support.normalize_hash(raw)
            existing = get_enrollment(input['user_id'], input['course_id'])
            return existing if existing

            insert_enrollment(input)
          end

          def insert_enrollment(input)
            Database.create(COURSE_ENROLLMENTS_TABLE, {
                              user_id: input['user_id'], course_id: input['course_id'],
                              role: input['role'], status: input['status'] || 'active'
                            })[:data]
          rescue StandardError => e
            raise unless Support.unique_violation?(e)

            get_enrollment(input['user_id'], input['course_id']) || raise(e)
          end

          def update_enrollment(enrollment_id, patch)
            Database.update_by_id(COURSE_ENROLLMENTS_TABLE, enrollment_id, Support.normalize_hash(patch))[:data]
          end

          def delete_enrollment?(enrollment_id)
            Database.delete_by_id(COURSE_ENROLLMENTS_TABLE, enrollment_id)[:affected].to_i.positive?
          end

          class << self
            alias delete_enrollment delete_enrollment?
          end

          def get_enrollment(user_id, course_id)
            Database.find_one(COURSE_ENROLLMENTS_TABLE, [{ field: 'user_id', operator: '=', value: user_id },
                                                         { field: 'course_id', operator: '=', value: course_id }])
          end

          def list_enrollments(course_id, options = {})
            opts = Support.normalize_hash(options)
            where = [{ field: 'course_id', operator: '=', value: course_id }]
            where << { field: 'role', operator: '=', value: opts['role'] } if opts['role']
            where << { field: 'status', operator: '=', value: opts['status'] } if opts['status']
            Database.find_many(COURSE_ENROLLMENTS_TABLE, where:, orderBy: [{ field: 'enrolled_at', direction: 'asc' }])
          end

          def course_staff?(user_id, course_id)
            course = Service.get_course(course_id)
            return false unless course
            return true if course['created_by'] == user_id

            staff = active_enrollment(user_id, course_id)
            staff ? %w[instructor ta].include?(staff['role']) : false
          end

          alias is_course_staff course_staff?

          def enrolled?(user_id, course_id)
            !active_enrollment(user_id, course_id).nil?
          end

          alias is_enrolled enrolled?

          def assert_course_staff(user_id, course_id)
            raise CourseNotFoundError, course_id unless Service.get_course(course_id)
            raise NotCourseStaffError.new(user_id, course_id) unless course_staff?(user_id, course_id)

            nil
          end

          def assert_enrolled(user_id, course_id)
            raise CourseNotFoundError, course_id unless Service.get_course(course_id)
            raise NotEnrolledError.new(user_id, course_id) unless enrolled?(user_id, course_id)

            nil
          end

          def active_enrollment(user_id, course_id)
            Database.find_one(COURSE_ENROLLMENTS_TABLE, [{ field: 'course_id', operator: '=', value: course_id },
                                                         { field: 'user_id', operator: '=', value: user_id },
                                                         { field: 'status', operator: '=', value: 'active' }])
          end
        end
      end
    end
  end
end
