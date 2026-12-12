# frozen_string_literal: true

module Molecule
  module Resources
    module Domain
      module Course
        COURSES_TABLE = 'courses'
        COURSE_MODULES_TABLE = 'course_modules'
        COURSE_MODULE_ITEMS_TABLE = 'course_module_items'
        COURSE_ENROLLMENTS_TABLE = 'course_enrollments'

        SCHEMA_SQL = <<~SQL
          CREATE TABLE IF NOT EXISTS "courses" (
            "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            "org_id" UUID NOT NULL,
            "title" TEXT NOT NULL,
            "description" TEXT,
            "slug" TEXT,
            "status" TEXT NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'published', 'archived')),
            "created_by" UUID NOT NULL,
            "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS "courses_org_slug_idx"
            ON "courses" ("org_id", "slug")
            WHERE "slug" IS NOT NULL;
          CREATE INDEX IF NOT EXISTS "courses_org_status_idx"
            ON "courses" ("org_id", "status");

          CREATE TABLE IF NOT EXISTS "course_modules" (
            "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            "course_id" UUID NOT NULL REFERENCES "courses"("id") ON DELETE CASCADE,
            "title" TEXT NOT NULL,
            "sort_order" INTEGER NOT NULL DEFAULT 0,
            "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS "course_modules_course_idx"
            ON "course_modules" ("course_id", "sort_order");

          CREATE TABLE IF NOT EXISTS "course_module_items" (
            "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            "module_id" UUID NOT NULL REFERENCES "course_modules"("id") ON DELETE CASCADE,
            "kind" TEXT NOT NULL CHECK ("kind" IN ('video', 'reading', 'quiz', 'assignment')),
            "payload" JSONB NOT NULL DEFAULT '{}',
            "sort_order" INTEGER NOT NULL DEFAULT 0,
            "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
          CREATE INDEX IF NOT EXISTS "course_module_items_module_idx"
            ON "course_module_items" ("module_id", "sort_order");

          CREATE TABLE IF NOT EXISTS "course_enrollments" (
            "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
            "user_id" UUID NOT NULL,
            "course_id" UUID NOT NULL REFERENCES "courses"("id") ON DELETE CASCADE,
            "role" TEXT NOT NULL DEFAULT 'student' CHECK ("role" IN ('student', 'instructor', 'ta', 'observer')),
            "status" TEXT NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'invited', 'completed', 'dropped')),
            "enrolled_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
          );
          CREATE UNIQUE INDEX IF NOT EXISTS "course_enrollments_user_course_idx"
            ON "course_enrollments" ("user_id", "course_id");
          CREATE INDEX IF NOT EXISTS "course_enrollments_course_role_idx"
            ON "course_enrollments" ("course_id", "role", "status");
        SQL

        # Raised when a referenced course does not exist.
        class CourseNotFoundError < CodedError
          attr_reader :course_id

          def initialize(course_id)
            @course_id = course_id
            super('resourceCourse.error.courseNotFound', "Course not found: #{course_id}", status_code: 404)
          end
        end

        # Raised when a user lacks staff privileges for a course.
        class NotCourseStaffError < CodedError
          attr_reader :user_id, :course_id

          def initialize(user_id, course_id)
            @user_id = user_id
            @course_id = course_id
            super('resourceCourse.error.notCourseStaff', "User #{user_id} is not staff for course #{course_id}",
                  status_code: 403)
          end
        end

        # Raised when a user has no active enrollment in a course.
        class NotEnrolledError < CodedError
          attr_reader :user_id, :course_id

          def initialize(user_id, course_id)
            @user_id = user_id
            @course_id = course_id
            super('resourceCourse.error.notEnrolled', "User #{user_id} is not enrolled in course #{course_id}",
                  status_code: 403)
          end
        end
      end
    end
  end
end
