/**
 * Run with MOLECULE_TEST_MYSQL_URL pointing to a MySQL 8.4 test server.
 * The test account must be able to create and drop an isolated database.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

import mysql from 'mysql2/promise'
import { expect, it } from 'vitest'

import { translateDdlToMysql } from '../utilities.js'

const server = process.env.MOLECULE_TEST_MYSQL_URL
const resources = new URL('../../../../../resources/', import.meta.url)
const read = (file: string): string => readFileSync(new URL(file, resources), 'utf8')

it.runIf(server).each([
  { cascadeArticles: false, cascadeAuthoredComments: false },
  { cascadeArticles: true, cascadeAuthoredComments: false },
  { cascadeArticles: true, cascadeAuthoredComments: true },
])(
  'cleans up polymorphic comments (cascade articles=$cascadeArticles, authored comments=$cascadeAuthoredComments)',
  async ({ cascadeArticles, cascadeAuthoredComments }) => {
    const db = await mysql.createConnection({ uri: server, multipleStatements: true })
    const database = `comment_cleanup_${randomUUID().replaceAll('-', '')}`
    let created = false
    try {
      await db.query('CREATE DATABASE ??', [database])
      created = true
      await db.query('USE ??', [database])
      await db.query("SET SESSION sql_mode=CONCAT(@@sql_mode, ',ANSI_QUOTES')")
      for (const file of [
        'user/src/__setup__/users.sql',
        'article/src/__setup__/articles.sql',
        'comment/src/__setup__/comments.sql',
        'comment/src/__setup__/comment_numbers.sql',
      ]) {
        await db.query(translateDdlToMysql(read(file)))
      }

      const hooks = ['user.sql', 'article.sql']
      if (cascadeAuthoredComments) {
        await db.query(
          'ALTER TABLE comments ADD FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE',
        )
      }
      if (cascadeArticles) {
        await db.query(
          'ALTER TABLE articles ADD FOREIGN KEY (authorId) REFERENCES users(id) ON DELETE CASCADE',
        )
        hooks.push('user-article-cascade.sql')
      }
      for (const hook of hooks) {
        const sql = read(`comment/sql/mysql/${hook}`)
        await db.query(sql)
        await db.query(sql)
      }
      await db.query("INSERT INTO users (id) VALUES ('alice'), ('bob')")
      await db.query(`INSERT INTO articles (id, authorId, slug, title, body) VALUES
        ('alice-post', 'alice', 'one', 'One', 'One'),
        ('alice',      'bob',   'two', 'Two', 'Two'),
        ('to-delete',  'bob',   'three', 'Three', 'Three')`)
      await db.query(`INSERT INTO comments (id, resourceType, resourceId, userId, body) VALUES
        ('profile',       'user',     'alice',      'bob',   'Profile'),
        ('profile-alias', 'users',    'alice',      'bob',   'Profile'),
        ('post',          'article',  'alice-post', 'bob',   'Post'),
        ('post-alias',    'articles', 'alice-post', 'bob',   'Post'),
        ('direct',        'articles', 'to-delete',  'bob',   'Deleted post'),
        ('custom-post',   'Article',  'alice-post', 'bob',   'Survives'),
        ('custom-direct', 'Article',  'to-delete',  'bob',   'Survives'),
        ('custom-user',   'User',     'alice',      'bob',   'Survives'),
        ('same-id',       'article',  'alice',      'alice', 'Survives'),
        ('other-type',    'book',     'alice-post', 'bob',   'Survives')`)
      await db.query(
        "INSERT INTO comment_numbers (number, commentId) VALUES (1, 'profile'), (2, 'direct'), (3, 'same-id')",
      )
      await db.query("DELETE FROM articles WHERE id = 'to-delete'")
      await db.query("DELETE FROM users WHERE id = 'alice'")

      const [comments] = await db.query('SELECT id, userId FROM comments ORDER BY id')
      expect(comments).toEqual([
        { id: 'custom-direct', userId: 'bob' },
        { id: 'custom-post', userId: 'bob' },
        { id: 'custom-user', userId: 'bob' },
        { id: 'other-type', userId: 'bob' },
        ...(cascadeArticles
          ? []
          : [
              { id: 'post', userId: 'bob' },
              { id: 'post-alias', userId: 'bob' },
            ]),
        ...(cascadeAuthoredComments ? [] : [{ id: 'same-id', userId: null }]),
      ])
      const [numbers] = await db.query('SELECT commentId FROM comment_numbers')
      expect(numbers).toEqual(cascadeAuthoredComments ? [] : [{ commentId: 'same-id' }])
    } finally {
      try {
        if (created) await db.query('DROP DATABASE ??', [database])
      } finally {
        await db.end()
      }
    }
  },
)
