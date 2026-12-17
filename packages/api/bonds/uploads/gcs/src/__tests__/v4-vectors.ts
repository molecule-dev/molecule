/**
 * Google's V4 signing conformance vectors (googleapis/conformance-tests, storage/v1/v4_signatures.json),
 * the cases a GET signed URL with only the host header covers. The canonical request and string to
 * sign depend on the credential email, never on the key, so any key reproduces them.
 *
 * @module
 */

/** One conformance case. */
export interface V4Vector {
  /** The case name upstream. */
  description: string
  /** The bucket. */
  bucket: string
  /** The object name; absent for a bucket listing. */
  object?: string
  /** Seconds the URL is valid. */
  expiration: number
  /** The signing time. */
  timestamp: string
  /** The endpoint origin. */
  origin: string
  /** Extra signed query parameters. */
  queryParameters?: Record<string, string>
  /** The canonical request upstream expects. */
  expectedCanonicalRequest: string
  /** The string to sign upstream expects. */
  expectedStringToSign: string
  /** The expected URL, its signature removed (the signature depends on the key). */
  expectedUrlWithoutSignature: string
}

/** The credential email every vector signs with. */
export const V4_CLIENT_EMAIL = 'test-iam-credentials@dummy-project-id.iam.gserviceaccount.com'

/** The vectors. */
export const V4_VECTORS: V4Vector[] = [
  {
    description: 'Simple GET',
    bucket: 'test-bucket',
    object: 'test-object',
    expiration: 10,
    timestamp: '2019-02-01T09:00:00Z',
    origin: 'https://storage.googleapis.com',
    expectedCanonicalRequest:
      'GET\n/test-bucket/test-object\nX-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-SignedHeaders=host\nhost:storage.googleapis.com\n\nhost\nUNSIGNED-PAYLOAD',
    expectedStringToSign:
      'GOOG4-RSA-SHA256\n20190201T090000Z\n20190201/auto/storage/goog4_request\n00e2fb794ea93d7adb703edaebdd509821fcc7d4f1a79ac5c8d2b394df109320',
    expectedUrlWithoutSignature:
      'https://storage.googleapis.com/test-bucket/test-object?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-SignedHeaders=host',
  },
  {
    description: 'Vary expiration and timestamp',
    bucket: 'test-bucket',
    object: 'test-object',
    expiration: 20,
    timestamp: '2019-03-01T09:00:00Z',
    origin: 'https://storage.googleapis.com',
    expectedCanonicalRequest:
      'GET\n/test-bucket/test-object\nX-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190301%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190301T090000Z&X-Goog-Expires=20&X-Goog-SignedHeaders=host\nhost:storage.googleapis.com\n\nhost\nUNSIGNED-PAYLOAD',
    expectedStringToSign:
      'GOOG4-RSA-SHA256\n20190301T090000Z\n20190301/auto/storage/goog4_request\n779f19fdb6fd381390e2d5af04947cf21750277ee3c20e0c97b7e46a1dff8907',
    expectedUrlWithoutSignature:
      'https://storage.googleapis.com/test-bucket/test-object?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190301%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190301T090000Z&X-Goog-Expires=20&X-Goog-SignedHeaders=host',
  },
  {
    description: 'Vary bucket and object',
    bucket: 'test-bucket2',
    object: 'test-object2',
    expiration: 10,
    timestamp: '2019-02-01T09:00:00Z',
    origin: 'https://storage.googleapis.com',
    expectedCanonicalRequest:
      'GET\n/test-bucket2/test-object2\nX-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-SignedHeaders=host\nhost:storage.googleapis.com\n\nhost\nUNSIGNED-PAYLOAD',
    expectedStringToSign:
      'GOOG4-RSA-SHA256\n20190201T090000Z\n20190201/auto/storage/goog4_request\na139afbf35ac30e9864f63197f79609731ab1b0ca166e2a456dba156fcd3f9ce',
    expectedUrlWithoutSignature:
      'https://storage.googleapis.com/test-bucket2/test-object2?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-SignedHeaders=host',
  },
  {
    description: 'Forward Slashes should not be stripped',
    bucket: 'test-bucket',
    object: '/path/with/slashes/under_score/amper&sand/file.ext',
    expiration: 10,
    timestamp: '2019-02-01T09:00:00Z',
    origin: 'https://storage.googleapis.com',
    expectedCanonicalRequest:
      'GET\n/test-bucket//path/with/slashes/under_score/amper%26sand/file.ext\nX-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-SignedHeaders=host\nhost:storage.googleapis.com\n\nhost\nUNSIGNED-PAYLOAD',
    expectedStringToSign:
      'GOOG4-RSA-SHA256\n20190201T090000Z\n20190201/auto/storage/goog4_request\n63c601ecd6ccfec84f1113fc906609cbdf7651395f4300cecd96ddd2c35164f8',
    expectedUrlWithoutSignature:
      'https://storage.googleapis.com/test-bucket//path/with/slashes/under_score/amper%26sand/file.ext?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-SignedHeaders=host',
  },
  {
    description: 'List Objects',
    bucket: 'test-bucket',
    expiration: 10,
    timestamp: '2019-02-01T09:00:00Z',
    origin: 'https://storage.googleapis.com',
    expectedCanonicalRequest:
      'GET\n/test-bucket\nX-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-SignedHeaders=host\nhost:storage.googleapis.com\n\nhost\nUNSIGNED-PAYLOAD',
    expectedStringToSign:
      'GOOG4-RSA-SHA256\n20190201T090000Z\n20190201/auto/storage/goog4_request\n51a7426c2a6c6ab80f336855fc629461ff182fb1d2cb552ac68e5ce8e25db487',
    expectedUrlWithoutSignature:
      'https://storage.googleapis.com/test-bucket?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-SignedHeaders=host',
  },
  {
    description: 'Query Parameter Encoding',
    bucket: 'test-bucket',
    object: 'test-object',
    expiration: 10,
    timestamp: '2019-02-01T09:00:00Z',
    origin: 'https://storage.googleapis.com',
    queryParameters: {
      'aA0\u00e9/=%-_.~': '~ ._-%=/\u00e90Aa',
    },
    expectedCanonicalRequest:
      'GET\n/test-bucket/test-object\nX-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-SignedHeaders=host&aA0%C3%A9%2F%3D%25-_.~=~%20._-%25%3D%2F%C3%A90Aa\nhost:storage.googleapis.com\n\nhost\nUNSIGNED-PAYLOAD',
    expectedStringToSign:
      'GOOG4-RSA-SHA256\n20190201T090000Z\n20190201/auto/storage/goog4_request\n448f96c23dafa8210900554e138b2b5fd55bc53ef53b8637cecc3edec45a8fcf',
    expectedUrlWithoutSignature:
      'https://storage.googleapis.com/test-bucket/test-object?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-SignedHeaders=host&aA0%C3%A9%2F%3D%25-_.~=~%20._-%25%3D%2F%C3%A90Aa',
  },
  {
    description: 'Query Parameter Ordering',
    bucket: 'test-bucket',
    object: 'test-object',
    expiration: 10,
    timestamp: '2019-02-01T09:00:00Z',
    origin: 'https://storage.googleapis.com',
    queryParameters: {
      prefix: '/foo',
      'X-Goog-Meta-Foo': 'bar',
    },
    expectedCanonicalRequest:
      'GET\n/test-bucket/test-object\nX-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-Meta-Foo=bar&X-Goog-SignedHeaders=host&prefix=%2Ffoo\nhost:storage.googleapis.com\n\nhost\nUNSIGNED-PAYLOAD',
    expectedStringToSign:
      'GOOG4-RSA-SHA256\n20190201T090000Z\n20190201/auto/storage/goog4_request\n4dafe74ad142f32b7c25fc4e6b38fd3b8a6339d7f112247573fb0066f637db6c',
    expectedUrlWithoutSignature:
      'https://storage.googleapis.com/test-bucket/test-object?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-Meta-Foo=bar&X-Goog-SignedHeaders=host&prefix=%2Ffoo',
  },
  {
    description: 'Simple GET with non-default hostname',
    bucket: 'test-bucket',
    object: 'test-object',
    expiration: 10,
    timestamp: '2019-02-01T09:00:00Z',
    origin: 'http://localhost:8080',
    expectedCanonicalRequest:
      'GET\n/test-bucket/test-object\nX-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-SignedHeaders=host\nhost:localhost\n\nhost\nUNSIGNED-PAYLOAD',
    expectedStringToSign:
      'GOOG4-RSA-SHA256\n20190201T090000Z\n20190201/auto/storage/goog4_request\ne47446edb8eed4c1797dfd31ce30272be89659a6ef38e91b549740c8f875d27b',
    expectedUrlWithoutSignature:
      'http://localhost:8080/test-bucket/test-object?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=test-iam-credentials%40dummy-project-id.iam.gserviceaccount.com%2F20190201%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20190201T090000Z&X-Goog-Expires=10&X-Goog-SignedHeaders=host',
  },
]
