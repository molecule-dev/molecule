use std::{
    io,
    process::{Command, Output},
};

use molecule_api::database::{Cell, Database, Parameter, QueryResult};
use molecule_api_sqlx::{FailureReporter, Postgres};
use serde_json::{Map, Value, json};
use uuid::Uuid;

const ARRAYS: &str = r#"
    SELECT ARRAY[TRUE, NULL, FALSE] AS flags,
           ARRAY[8, NULL, -3]::smallint[] AS small_values,
           ARRAY[1, NULL, -2147483648]::integer[] AS values,
           ARRAY[9223372036854775807, NULL, -9007199254740993]::bigint[] AS big_values,
           ARRAY[0.1, NULL, 1.25]::real[] AS real_values,
           ARRAY[2.5, NULL, -0.125]::double precision[] AS double_values,
           ARRAY['rust-a,b', NULL, 'NULL', 'rust"quote']::text[] AS strings,
           ARRAY['rust-varchar', NULL]::varchar[] AS text_values,
           ARRAY['rust-char', NULL]::char(10)[] AS char_values,
           ARRAY['rust-name', NULL, 'rust,display', 'rust"quoted', 'NULL', '']::name[] AS names,
           ARRAY['10000000-0000-0000-0000-000000000001', NULL]::uuid[] AS ids,
           ARRAY['2026-07-07', NULL, '2023-01-01']::date[] AS dates,
           ARRAY['2026-07-07 02:03:04.5678', NULL]::timestamp[] AS local_times,
           ARRAY['2026-07-07 02:03:04.5678+02', NULL]::timestamptz[] AS time_zones,
           ARRAY[789.1200, NULL, -0.125]::numeric[] AS decimals,
           ARRAY['{"rust":true}', NULL, '[1,2]']::json[] AS documents,
           ARRAY['{"rust":false}', NULL, '[3,4]']::jsonb[] AS binary_documents,
           ARRAY[]::text[] AS empty_values,
           NULL::text[] AS missing_values
"#;

const NETWORK_TYPES: &str = r#"
    SELECT '192.0.2.13'::inet AS ipv4,
           '192.0.2.13/25'::inet AS ipv4_prefix,
           '2001:db8:abcd::1'::inet AS ipv6,
           '2001:db8:abcd::1/48'::inet AS ipv6_prefix,
           '::192.0.2.13'::inet AS compatible_ipv6,
           '::0.0.0.13'::inet AS short_ipv6,
           '::ffff:192.0.2.13'::inet AS mapped_ipv6,
           '192.0.2.0/24'::cidr AS ipv4_network,
           '2001:db8:abcd::/48'::cidr AS ipv6_network,
           '::192.0.2.0/120'::cidr AS compatible_network,
           '192.0.2.13/32'::cidr AS host_network,
           '02-00-00-00-00-01'::macaddr AS mac,
           '02-00-00-00-00-01'::macaddr8 AS extended_mac,
           NULL::inet AS missing,
           ARRAY['192.0.2.1'::inet,NULL,'2001:db8::1'::inet] AS ip_addresses,
           ARRAY['192.0.2.0/24'::cidr,NULL] AS networks,
           ARRAY['02:00:00:00:00:01'::macaddr,NULL] AS mac_list,
           ARRAY['02:00:00:00:00:01'::macaddr8,NULL] AS mac8_list,
           '[2:3]={192.0.2.1,NULL}'::inet[] AS bounded,
           '[2:3]={02:00:00:ff:fe:00:00:01,NULL}'::macaddr8[] AS bounded_mac8,
           ARRAY[['192.0.2.1'::inet,NULL], ['192.0.2.2'::inet,NULL]] AS matrix,
           ARRAY[]::inet[] AS empty_networks
"#;

const NESTED_VALUE_ARRAYS: &str = r#"
    SELECT ARRAY[[TRUE, NULL], [FALSE, TRUE]] AS flags,
           ARRAY[[8, NULL], [-3, 9]]::smallint[][] AS small_values,
           '[2:3][-1:0]={{1,NULL},{-2147483648,3}}'::integer[] AS bounded_values,
           ARRAY[[9223372036854775807, NULL], [-9007199254740993, 0]]::bigint[][] AS big_values,
           ARRAY[[0.1, NULL], [1.25, 'NaN']]::real[][] AS real_values,
           ARRAY[[2.5, NULL], [-0.125, 'Infinity']]::double precision[][] AS double_values,
           ARRAY[['rust-a,b', NULL], ['NULL', 'rust"quote']]::text[][] AS strings,
           ARRAY[['rust-varchar', NULL], ['', 'rust-string']]::varchar[][] AS variable_strings,
           ARRAY[['rust-char', NULL], ['rust', 'rust-pad']]::char(10)[][] AS fixed_strings,
           ARRAY[['10000000-0000-0000-0000-000000000001', NULL], [NULL, NULL]]::uuid[][] AS ids,
           ARRAY[['{"rust":true}', NULL], ['[1,2]', 'null']]::json[][] AS documents,
           ARRAY[['{"rust":false}', NULL], ['[3,4]', 'null']]::jsonb[][] AS binary_documents
"#;

const NESTED_DATE_ARRAYS: &str = r#"
    SELECT ARRAY[['2024-02-29', NULL], ['0002-01-01 BC', 'infinity']]::date[][] AS days,
           ARRAY[['2026-07-07 02:03:04.5678', NULL], ['1999-12-31 23:59:59.9999', '-infinity']]::timestamp[][] AS clocks,
           ARRAY[['2026-07-07 02:03:04.5678+02', NULL], ['10000-01-01 00:00:00+00', 'infinity']]::timestamptz[][] AS instants
"#;

const NESTED_DECIMAL_ARRAYS: &str = r#"
    SELECT ARRAY[[789.1200, NULL, -0.125], [7.0000, 0, -9007199254740993]]::numeric[][] AS finite_values,
           ARRAY[['NaN'::numeric, 'Infinity'::numeric], ['-Infinity'::numeric, '1e1200'::numeric]] AS nonfinite_values,
           ARRAY[['0.000000000000013'::numeric, NULL], ['12345678901.23456'::numeric, '1e-500'::numeric]] AS scaled_values
"#;

const BYTE_AND_BIT_VALUES: &str = r#"
    SELECT ARRAY[[decode('00ff', 'hex'), NULL], [decode('', 'hex'), decode('deadbeef', 'hex')]] AS nested_bytes,
           B'101001011'::bit(9) AS fixed_bits,
           B'1010111'::varbit AS variable_bits,
           B''::varbit AS empty_bits,
           NULL::varbit AS missing_bits,
           ARRAY[B'0010', NULL, B'1111']::bit(4)[] AS bit_values,
           '[0:1][3:4]={{1,""},{NULL,001}}'::varbit[] AS bounded_bits,
           ARRAY[['rust,name',NULL], ['NULL','']]::name[][] AS names
"#;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published database driver"]
async fn postgres_nested_value_arrays_match_the_published_driver() {
    let url = test_url();
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let plain = database.query(NESTED_VALUE_ARRAYS, &[]).await;
    let bound = database
        .query(
            &format!("{NESTED_VALUE_ARRAYS} WHERE $1::text = 'rust-array'"),
            &[Parameter::Text("rust-array")],
        )
        .await;
    let expected = decode_reference(
        published_result(url, NESTED_VALUE_ARRAYS.to_owned())
            .await
            .unwrap(),
    );
    database.close().await;
    assert_eq!(wire_report(plain.unwrap()), expected);
    assert_eq!(wire_report(bound.unwrap()), expected);
    assert_eq!(
        expected["rows"][0]["bounded_values"],
        json!([[1, null], [-2147483648, 3]])
    );
    assert_eq!(expected["rows"][0]["big_values"][1][0], "-9007199254740993");
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published database driver"]
async fn postgres_nested_dates_match_published_driver_iso_output() {
    let url = test_url();
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let plain = database.query(NESTED_DATE_ARRAYS, &[]).await;
    let bound = database
        .query(
            &format!("{NESTED_DATE_ARRAYS} WHERE $1::text = 'rust-date-array'"),
            &[Parameter::Text("rust-date-array")],
        )
        .await;
    let expected = decode_reference(
        published_result(url, NESTED_DATE_ARRAYS.to_owned())
            .await
            .unwrap(),
    );
    database.close().await;
    assert_eq!(wire_report(plain.unwrap()), expected);
    assert_eq!(wire_report(bound.unwrap()), expected);
    let row = &expected["rows"][0];
    assert_eq!(row["days"][1][0], "-000001-01-01T00:00:00.000Z");
    assert_eq!(row["instants"][1][0], "+010000-01-01T00:00:00.000Z");
    assert!(row["clocks"][1][1].is_null());
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published database driver"]
async fn postgres_nested_decimal_arrays_use_published_number_semantics() {
    let url = test_url();
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let plain = database.query(NESTED_DECIMAL_ARRAYS, &[]).await;
    let bound = database
        .query(
            &format!("{NESTED_DECIMAL_ARRAYS} WHERE $1::text = 'rust-decimal-array'"),
            &[Parameter::Text("rust-decimal-array")],
        )
        .await;
    let expected = decode_reference(
        published_result(url, NESTED_DECIMAL_ARRAYS.to_owned())
            .await
            .unwrap(),
    );
    database.close().await;
    assert_eq!(wire_report(plain.unwrap()), expected);
    assert_eq!(wire_report(bound.unwrap()), expected);
    let row = &expected["rows"][0];
    assert_eq!(row["finite_values"][1][2], -9_007_199_254_740_992i64);
    assert_eq!(row["nonfinite_values"], json!([[null, null], [null, null]]));
    assert_eq!(row["scaled_values"][1][1], 0);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published database driver"]
async fn postgres_byte_and_bit_values_match_published_buffers_and_text() {
    let url = test_url();
    let database = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let plain = database.query(BYTE_AND_BIT_VALUES, &[]).await;
    let bound = database
        .query(
            &format!("{BYTE_AND_BIT_VALUES} WHERE $1::text = 'rust-bit-array'"),
            &[Parameter::Text("rust-bit-array")],
        )
        .await;
    let expected = decode_reference(
        published_result(url, BYTE_AND_BIT_VALUES.to_owned())
            .await
            .unwrap(),
    );
    database.close().await;
    assert_eq!(wire_report(plain.unwrap()), expected);
    assert_eq!(wire_report(bound.unwrap()), expected);
    let row = &expected["rows"][0];
    assert_eq!(
        row["nested_bytes"][0][0],
        json!({"type": "Buffer", "data": [0, 255]})
    );
    assert_eq!(row["fixed_bits"], "101001011");
    assert_eq!(row["bounded_bits"], r#"[0:1][3:4]={{1,""},{NULL,001}}"#);
    assert_eq!(row["names"], r#"{{"rust,name",NULL},{"NULL",""}}"#);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published database driver"]
async fn postgres_network_types_match_published_text_and_binary_queries() {
    let url = test_url();
    let db = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let text = db.query(NETWORK_TYPES, &[]).await;
    let binary = db
        .query(
            &format!("{NETWORK_TYPES} WHERE $1::text = 'rust-network'"),
            &[Parameter::Text("rust-network")],
        )
        .await;
    let reference = published_result(url, NETWORK_TYPES.to_owned()).await;
    db.close().await;
    let expected = decode_reference(reference.unwrap());
    assert_eq!(wire_report(text.unwrap()), expected);
    assert_eq!(wire_report(binary.unwrap()), expected);
    assert_eq!(
        expected["fields"]
            .as_array()
            .unwrap()
            .iter()
            .map(|field| field["dataTypeID"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [
            869, 869, 869, 869, 869, 869, 869, 650, 650, 650, 650, 829, 774, 869, 1041, 651, 1040,
            775, 1041, 775, 1041, 1041
        ]
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published database driver"]
async fn postgres_arrays_match_published_nullable_values_and_field_metadata() {
    let url = test_url();
    let db = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let native = db.query(ARRAYS, &[]).await;
    db.close().await;
    let native = wire_report(native.unwrap());
    let reference = decode_reference(published_result(url, ARRAYS.to_owned()).await.unwrap());
    assert_eq!(native, reference);
    assert_eq!(
        native["rows"][0]["big_values"],
        json!(["9223372036854775807", null, "-9007199254740993"])
    );
    assert_eq!(native["rows"][0]["empty_values"], json!([]));
    assert_eq!(native["rows"][0]["missing_values"], Value::Null);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published database driver"]
async fn postgres_enums_match_published_labels_nulls_and_field_metadata() {
    let url = test_url();
    let db = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let type_name = format!("rust-enum-{}", Uuid::new_v4().simple());
    db.query(
        &format!(r#"CREATE TYPE "{type_name}" AS ENUM ('rust-ready', 'rust-prêt,verified', 'NULL', 'rust"quoted')"#),
        &[],
    )
    .await
    .unwrap();

    let query = format!(
        r#"
        SELECT 'rust-prêt,verified'::"{type_name}" AS status,
               NULL::"{type_name}" AS missing,
               ARRAY['rust-prêt,verified', NULL, 'NULL', 'rust"quoted']::"{type_name}"[] AS statuses,
               ARRAY[]::"{type_name}"[] AS empty_statuses,
               NULL::"{type_name}"[] AS missing_statuses,
               '[2:3][0:1]={{{{"rust-prêt,verified",NULL}},{{"NULL","rust\"quoted"}}}}'::"{type_name}"[] AS nested_statuses
    "#
    );
    let native = db.query(&query, &[]).await;
    let bound = db
        .query(
            &format!("SELECT ($1::text)::\"{type_name}\" AS status"),
            &[Parameter::Text("rust-ready")],
        )
        .await;
    let reference = published_result(url, query).await;
    db.query(&format!("DROP TYPE \"{type_name}\""), &[])
        .await
        .unwrap();
    db.close().await;

    let native = wire_report(native.unwrap());
    assert_eq!(native, decode_reference(reference.unwrap()));
    assert_eq!(native["rows"][0]["status"], "rust-prêt,verified");
    assert_eq!(native["rows"][0]["missing"], Value::Null);
    assert_eq!(
        native["rows"][0]["statuses"],
        r#"{"rust-prêt,verified",NULL,"NULL","rust\"quoted"}"#
    );
    assert_eq!(native["rows"][0]["empty_statuses"], "{}");
    assert_eq!(native["rows"][0]["missing_statuses"], Value::Null);
    assert_eq!(
        native["rows"][0]["nested_statuses"],
        r#"[2:3][0:1]={{"rust-prêt,verified",NULL},{"NULL","rust\"quoted"}}"#
    );
    assert_eq!(
        native["fields"][0]["dataTypeID"],
        native["fields"][1]["dataTypeID"]
    );
    assert_eq!(
        bound.unwrap().rows[0]["status"],
        Cell::Text("rust-ready".into())
    );
}

fn test_url() -> String {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").unwrap();
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, name)| name.starts_with("rust-"))
    );
    url
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published database driver"]
async fn postgres_wall_clock_values_match_published_time_fields() {
    let url = test_url();
    let db = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let query = "SELECT TIME '00:00:00' AS midnight,
                        TIME '07:08:09.120000' AS fraction,
                        TIME '23:59:59.000001' AS microsecond,
                        TIME '24:00:00' AS day_boundary,
                        NULL::time AS missing,
                        TIMETZ '07:08:09.120000+05:30' AS offset_minutes,
                        TIMETZ '23:10:05-04' AS offset_hours,
                        TIMETZ '08:09:10.000001-03:02:01' AS offset_seconds,
                        TIMETZ '24:00:00+00' AS offset_day_boundary,
                        NULL::timetz AS missing_offset";
    let native = db.query(query, &[]).await;
    db.close().await;
    let native = wire_report(native.unwrap());
    assert_eq!(
        native,
        decode_reference(published_result(url, query.to_owned()).await.unwrap())
    );
    assert_eq!(
        native["rows"][0],
        json!({
            "midnight":"00:00:00", "fraction":"07:08:09.12", "microsecond":"23:59:59.000001",
            "day_boundary":"24:00:00", "missing":null,
            "offset_minutes":"07:08:09.12+05:30", "offset_hours":"23:10:05-04",
            "offset_seconds":"08:09:10.000001-03:02:01", "offset_day_boundary":"24:00:00+00",
            "missing_offset":null
        })
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and the published database driver"]
async fn postgres_intervals_match_the_published_driver_including_fractional_units() {
    let url = test_url();
    let db = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let query = "SELECT INTERVAL '14 months -2 days 27:04:05.006007' AS mixed,
                        INTERVAL '-13 months -1 day -00:00:00.000123' AS negative,
                        INTERVAL '0' AS empty,
                        INTERVAL '0.12 seconds' AS whole_milliseconds,
                        INTERVAL '-27:01:02.000999' AS negative_clock,
                        NULL::interval AS missing,
                        ARRAY[INTERVAL '1.234567 seconds', NULL, INTERVAL '1 year'] AS intervals,
                        ARRAY[[INTERVAL '1 day', NULL], [INTERVAL '-0.012 seconds', INTERVAL '1 month']] AS matrix,
                        '[3:4]={\"02:00:00\",NULL}'::interval[] AS bounded,
                        ARRAY[]::interval[] AS no_intervals,
                        NULL::interval[] AS missing_intervals";
    let native = db.query(query, &[]).await;
    let bound = db
        .query(
            &format!("{query} WHERE $1::text = 'rust-interval'"),
            &[Parameter::Text("rust-interval")],
        )
        .await;
    db.close().await;
    let native = wire_report(native.unwrap());
    assert_eq!(
        native,
        decode_reference(published_result(url, query.to_owned()).await.unwrap())
    );
    assert_eq!(wire_report(bound.unwrap()), native);
    assert_eq!(
        native["rows"][0],
        json!({
          "mixed":{"years":1,"months":2,"days":-2,"hours":27,"minutes":4,"seconds":5,"milliseconds":6.007},
          "negative":{"years":-1,"months":-1,"days":-1,"milliseconds":-0.123},
          "empty":{}, "whole_milliseconds":{"milliseconds":120},
          "negative_clock":{"hours":-27,"minutes":-1,"seconds":-2,"milliseconds":-0.999},
          "missing":null,"intervals":[{"seconds":1,"milliseconds":234.567},null,{"years":1}],
          "matrix":[[{"days":1},null],[{"milliseconds":-12},{"months":1}]],
          "bounded":[{"hours":2},null],
          "no_intervals":[],"missing_intervals":null
        })
    );
}

fn wire_report(native: QueryResult) -> Value {
    let mut rows = Vec::new();
    for row in native.rows {
        let row = row
            .into_iter()
            .map(|(key, value)| {
                let json = match value {
                    Cell::Json(array) => array,
                    Cell::Integer(value) => Value::from(value),
                    Cell::Null => Value::Null,
                    Cell::Text(text) => Value::String(text),
                    _ => panic!("unexpected PostgreSQL wire value on {key}"),
                };
                (key, json)
            })
            .collect::<Map<_, _>>();
        rows.push(row);
    }
    let fields = native
        .fields
        .into_iter()
        .map(|field| json!({"name": field.name, "dataTypeID": field.data_type_id}))
        .collect::<Vec<_>>();
    json!({"rows": rows, "rowCount": native.row_count, "fields": fields})
}

#[tokio::test]
#[ignore = "requires isolated live PostgreSQL and the pinned published database provider"]
async fn postgres_ranges_match_published_text_and_nested_bounds() {
    let url = std::env::var("MOLECULE_TEST_POSTGRESQL_URL").expect("configure live PostgreSQL");
    assert!(
        url.rsplit_once('/')
            .is_some_and(|(_, database)| database.starts_with("rust-"))
    );
    let postgres = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let query = r#"
        SELECT int4range(1, 5, '[)') AS integer_values,
               int8range(-9007199254740993, 9007199254740993, '(]') AS big_values,
               numrange('-0.00000000123456789000'::numeric, '100000.0023000'::numeric, '[]') AS precise_values,
               numrange('-Infinity'::numeric, 'NaN'::numeric, '[]') AS nonfinite_values,
               daterange('2024-02-29', '2024-03-01', '[)') AS leap_days,
               daterange('0002-01-01 BC', '400000-01-01', '[)') AS distant_days,
               daterange('2024-02-29', 'infinity', '[)') AS open_date_limit,
               tsrange('1999-12-31 23:59:59.123456', '2000-01-01 03:04:05.234500', '()') AS local_time_values,
               tstzrange('2024-02-29 03:04:05.123-02', '2024-02-29 04:05:06.234-02', '[)') AS timestamp_values,
               'empty'::int4range AS empty_values,
               int4range(NULL, 10, '()') AS unbounded,
               int4range(NULL, NULL, '()') AS every_integer,
               NULL::int4range AS missing,
               ARRAY[int4range(1, 4, '[)'), NULL] AS integer_array,
               array_fill(int4range(1, 4, '[)'), ARRAY[2], ARRAY[0]) AS custom_bounds,
               ARRAY[ARRAY[daterange('2024-01-01','2024-01-05','[)'), NULL],ARRAY[daterange(NULL,NULL,'()'), 'empty'::daterange]] AS nested_days,
               '{[1,3),[5,7)}'::int4multirange AS separated_integers,
               '{}'::int8multirange AS empty_multirange,
               ARRAY['{[1,3),[5,7)}'::int4multirange, NULL] AS multi_array
    "#;
    let native = wire_report(postgres.query(query, &[]).await.unwrap());
    let reference = decode_reference(published_result(url, query.to_owned()).await.unwrap());
    assert_eq!(native, reference);
    assert_eq!(native["rows"][0]["separated_integers"], "{[1,3),[5,7)}");
    assert_eq!(
        native["rows"][0]["precise_values"],
        "[-0.00000000123456789000,100000.0023000]"
    );
    assert_eq!(
        native["rows"][0]["custom_bounds"],
        r#"[0:1]={"[1,4)","[1,4)"}"#
    );
}

#[tokio::test]
#[ignore = "requires isolated live PostgreSQL and the pinned published database provider"]
async fn postgres_identifiers_match_published_scalar_and_array_values() {
    let url = test_url();
    let postgres = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let query = r#"
        SELECT '4294967295'::oid AS object_id,
               ARRAY[['4294967295'::oid, NULL], ['0'::oid, '22'::oid]] AS object_ids,
               '4294967295'::xid AS transaction_id,
               '2'::cid AS command_id,
               '(4294967295,65535)'::tid AS tuple_id,
               '18446744073709551615'::xid8 AS wide_transaction_id,
               'a/b1234567'::pg_lsn AS log_sequence,
               '20/1'::pg_lsn AS short_log_sequence,
               '1 2 4294967295'::oidvector AS oid_vector,
               '-32768 -2 32767'::int2vector AS short_vector,
               ''::int2vector AS empty_vector,
               ARRAY['123'::xid, NULL] AS transaction_ids,
               ARRAY['2'::cid, NULL] AS command_ids,
               ARRAY['(7,4)'::tid, NULL] AS tuple_ids,
               ARRAY['123'::xid8, NULL] AS wide_transaction_ids,
               ARRAY['A/B1234567'::pg_lsn, NULL] AS log_sequences,
               '[0:1]={"1 2",NULL}'::oidvector[] AS bounded_vectors,
               ARRAY['1 -2'::int2vector, ''::int2vector, NULL] AS short_vectors,
               ARRAY[]::pg_lsn[] AS empty_log_sequences,
               NULL::xid AS missing
    "#;
    let plain = postgres.query(query, &[]).await;
    let bound = postgres
        .query(
            &format!("{query} WHERE $1::text = 'rust-identifiers'"),
            &[Parameter::Text("rust-identifiers")],
        )
        .await;
    postgres.close().await;
    let reference = decode_reference(published_result(url, query.to_owned()).await.unwrap());
    assert_eq!(wire_report(plain.unwrap()), reference);
    assert_eq!(wire_report(bound.unwrap()), reference);
    let row = &reference["rows"][0];
    assert_eq!(row["object_ids"], json!([[4294967295u64, null], [0, 22]]));
    assert_eq!(row["wide_transaction_id"], "18446744073709551615");
    assert_eq!(row["short_log_sequence"], "20/1");
    assert_eq!(row["bounded_vectors"], r#"[0:1]={"1 2",NULL}"#);
    assert_eq!(row["short_vectors"], r#"{"1 -2","",NULL}"#);
}

#[tokio::test]
#[ignore = "requires isolated live PostgreSQL and the pinned published database provider"]
async fn postgres_geometry_matches_published_objects_and_opaque_text() {
    let url = test_url();
    let postgres = Postgres::open(&url, FailureReporter::default())
        .await
        .unwrap();
    let query = r#"
        SELECT '(-3.5,5)'::point AS location,
               point('-0'::float8,'Infinity'::float8) AS infinite_location,
               ARRAY[point('NaN'::float8,'-0'::float8),NULL] AS unusual_points,
               '[2:3][0:1]={{"(1,2)",NULL},{NULL,"(-2,3)"}}'::point[] AS points,
               '<(1,2),3.5>'::circle AS outline,
               circle(point(1,'NaN'::float8),'-0'::float8) AS unusual_circle,
               ARRAY['<(1,2),3.5>'::circle, NULL, '<(1e-5,-0),1e15>'::circle] AS outlines,
               '[(1,2),(3,4)]'::lseg AS segment,
               ARRAY['[(1,2),(3,4)]'::lseg, NULL] AS segments,
               '{1,2,3}'::line AS wire,
               ARRAY['{1,2,3}'::line, NULL] AS wires,
               '((0,1),(3,4))'::box AS bounds,
               ARRAY['((0,1),(3,4))'::box, NULL] AS boxes,
               array_fill('((0,1),(3,4))'::box, ARRAY[1,2], ARRAY[0,3]) AS bounded_boxes,
               '[(-1.1e-5,-0),(1.01e15,5e-324)]'::path AS open_path,
               '((1,2),(3,4))'::path AS closed_path,
               ARRAY['[(1,2),(3,4)]'::path, '((1,2),(3,4))'::path, NULL] AS paths,
               '((0,0),(2,0),(1,2))'::polygon AS region,
               ARRAY['((0,0),(2,0),(1,2))'::polygon, NULL] AS regions,
               ARRAY[]::point[] AS empty_points,
               NULL::box AS missing_bounds
    "#;
    let plain = postgres.query(query, &[]).await;
    let bound = postgres
        .query(
            &format!("{query} WHERE $1::text = 'rust-geometry'"),
            &[Parameter::Text("rust-geometry")],
        )
        .await;
    postgres.close().await;
    let reference = decode_reference(published_result(url, query.to_owned()).await.unwrap());
    assert_eq!(wire_report(plain.unwrap()), reference);
    assert_eq!(wire_report(bound.unwrap()), reference);
    let row = &reference["rows"][0];
    assert_eq!(row["infinite_location"], json!({"x": 0,"y": null}));
    assert_eq!(row["unusual_circle"], json!({"x": 1,"y": null,"radius": 0}));
    assert_eq!(row["open_path"], "[(-1.1e-05,-0),(1.01e+15,5e-324)]");
    assert_eq!(
        row["bounded_boxes"],
        "[0:0][3:4]={{(3,4),(0,1);(3,4),(0,1)}}"
    );
}

async fn published_result(url: String, query: String) -> io::Result<Output> {
    let module = std::env::var_os("MOLECULE_TEST_POSTGRES_ARRAY_JS_MODULE").unwrap();
    tokio::task::spawn_blocking(move || {
        Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .env("DATABASE_URL", url)
            .env("TZ", "Etc/UTC")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/postgres-array-reference.mjs"
            ))
            .arg(module)
            .arg(query)
            .output()
    })
    .await
    .unwrap()
}

fn decode_reference(reference: Output) -> Value {
    assert!(
        reference.status.success(),
        "published PostgreSQL reference failed"
    );
    serde_json::from_slice(&reference.stdout).unwrap()
}
