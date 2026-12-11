use std::{
    collections::{BTreeMap, BTreeSet},
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

use chrono::{TimeZone, Utc};
use molecule_api_formula_engine::{
    Cell, Config, Error, EvaluateOptions, GraphOrder, Range, Sheet, Value, collect_references,
    date_to_serial, evaluate, parse_formula, precedents, serial_to_date, topological_sort,
};
use serde_json::json;

#[test]
#[ignore = "requires the pinned published formula engine"]
fn formula_criteria_matches_the_published_sheet_and_utf16_wildcards() {
    let cells = json!({
        "A1":16, "A2":8, "A3":16, "A4":0, "A5":false,
        "B1":"éclair", "B2":"ÉCLAIR", "B3":"😀", "B4":"x", "B5":"x\nz",
        "B6":"ſample", "B7":"Sample", "B8":"x\u{2028}z",
        "C1":"word\n*", "C2":"FALſE", "D1":10, "D2":20, "D3":30
    });
    let formulas = [
        r#"=COUNTIF(A1:A3,"0x10")"#,
        r#"=SUMIF(A1:A3,">=0b10000",D1:D3)"#,
        "=COUNTIF(A1:A3,\"\u{feff}0o20\")",
        r#"=COUNTIF(B1:B2,"é*")"#,
        r#"=COUNTIF(B3:B4,"?")"#,
        r#"=COUNTIF(B3:B4,"??")"#,
        r#"=COUNTIF(B4:B8,"x*")"#,
        r#"=COUNTIF(B6:B7,"s*")"#,
        "=COUNTIF(A4:A5,C2)",
        "=COUNTIF(B1:B8,C1)",
    ];
    let expected = published_formulas(&cells, &formulas);

    let mut sheet = Sheet::new(Config::default());
    let options = EvaluateOptions::default();
    for (cell, value) in cells.as_object().unwrap() {
        let literal = match value {
            serde_json::Value::Number(value) => Value::Number(value.as_f64().unwrap()),
            serde_json::Value::String(value) => Value::Text(value.clone()),
            serde_json::Value::Bool(value) => Value::Boolean(*value),
            _ => unreachable!("fixture cells are numbers, text, or booleans"),
        };
        sheet.set_value(cell, literal, options).unwrap();
    }
    assert_eq!(expected.len(), formulas.len());
    for (formula, expected) in formulas.iter().zip(expected) {
        assert_eq!(
            sheet.evaluate_formula(formula, options),
            Value::Number(expected.as_f64().unwrap()),
            "{formula}"
        );
    }
}

#[test]
fn formula_unknown_functions_never_resolve_arguments() {
    let options = EvaluateOptions::default();
    for formula in [
        "=UNRECOGNIZED(A1,B2:C3)",
        "=UNRECOGNIZED(A1:XFD1048576)",
        "=UNRECOGNIZED(SUM(A1:A10),1/0)",
    ] {
        assert_eq!(
            evaluate(
                &parse_formula(formula).unwrap(),
                |_| panic!("unknown function must skip cell resolution"),
                options,
            ),
            Value::Error(Error::Name),
            "{formula}",
        );
    }
}

#[test]
#[ignore = "requires the pinned published formula engine"]
fn formula_unknown_function_errors_match_the_published_sheet() {
    let options = EvaluateOptions::default();
    let sheet = Sheet::default();
    let formulas = [
        "=UNRECOGNIZED(A1,B2:C3)",
        "=SUM(UNRECOGNIZED(A1:XFD1048576))",
        "=IFERROR(UNRECOGNIZED(A1:XFD1048576),42)",
        "=IF(TRUE,7,UNRECOGNIZED(A1:XFD1048576))",
    ];
    let expected = published_formulas(&json!({}), &formulas);
    assert_eq!(expected.len(), formulas.len());
    for (formula, expected) in formulas.into_iter().zip(expected) {
        let actual = match sheet.evaluate_formula(formula, options) {
            Value::Error(error) => {
                assert_eq!(expected["type"], "error");
                json!(error.code())
            }
            Value::Number(number) => json!(number),
            other => panic!("unexpected fixture result {other:?}"),
        };
        let expected = match expected.get("code") {
            Some(code) => code.clone(),
            None => json!(expected.as_f64().unwrap()),
        };
        assert_eq!(actual, expected, "{formula}");
    }
}

fn published_formulas(cells: &serde_json::Value, formulas: &[&str]) -> Vec<serde_json::Value> {
    let fixture = std::env::var_os("MOLECULE_TEST_FORMULA_JS_DIR").unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/criteria-reference.mjs");
    let mut process = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(script)
        .arg(fixture)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let payload = json!({"cells":cells,"formulas":formulas});
    process
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(&payload).unwrap())
        .unwrap();
    let output = process.wait_with_output().unwrap();
    assert!(output.status.success());
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn formula_parses_a1_arithmetic_precedence_coercion_and_excel_errors() {
    let calculate = |formula: &str| {
        evaluate(
            &parse_formula(formula).unwrap(),
            |_| Value::Empty,
            EvaluateOptions::default(),
        )
    };
    assert_eq!(calculate("=2^3^2"), Value::Number(512.0));
    assert_eq!(calculate("=-2^2"), Value::Number(4.0));
    assert_eq!(calculate("=50% * 20 + 1e1"), Value::Number(20.0));
    assert_eq!(
        calculate(r#"="Rust " & """quote""""#),
        Value::Text("Rust \"quote\"".into())
    );
    assert_eq!(calculate("=1/0"), Value::Error(Error::DivisionByZero));
    assert_eq!(
        calculate(r#"=IFERROR(1/0, "recovered")"#),
        Value::Text("recovered".into())
    );
    assert_eq!(calculate("=UNKNOWN(1)"), Value::Error(Error::Name));
    assert_eq!(calculate("=ISERROR(1/0)"), Value::Boolean(true));
    assert_eq!(calculate(r#"="rust"="RUST""#), Value::Boolean(true));
    assert_eq!(calculate("=SQRT(-1)"), Value::Error(Error::Number));
    assert_eq!(calculate("=MOD(-3,2)"), Value::Number(1.0));
    assert!(parse_formula("=SUM(A1:").is_err());
    assert!(parse_formula(&format!("={}1{}", "(".repeat(150), ")".repeat(150))).is_err());
    let cell = Cell::parse("$XFD$1048576").unwrap();
    assert_eq!(
        cell,
        Cell {
            col: 16_383,
            row: 1_048_575
        }
    );
    assert_eq!(cell.to_string(), "XFD1048576");
    let parsed = parse_formula("=SUM(B2:A1) + C3").unwrap();
    assert_eq!(precedents(&parsed).unwrap().len(), 5);
}

#[test]
fn formula_scalar_coercion_uses_published_number_and_text_rules() {
    for (text, number) in [
        ("0x16", 22.0),
        ("0B101", 5.0),
        ("0o17", 15.0),
        ("\u{feff} -1.5e2 \u{00a0}", -150.0),
        ("\u{feff}\u{2028}", 0.0),
    ] {
        assert_eq!(Value::Text(text.into()).number(), Ok(number), "{text:?}");
    }
    for text in ["-0x3", "0b2", "0x", "1_000", "Infinity", "\u{0085}12"] {
        assert_eq!(
            Value::Text(text.into()).number(),
            Err(Error::Value),
            "{text:?}"
        );
    }
    for (number, text) in [
        (-0.0, "0"),
        (1e-7, "1e-7"),
        (1e-6, "0.000001"),
        (1e20, "100000000000000000000"),
        (1e21, "1e+21"),
    ] {
        assert_eq!(Value::Number(number).text().as_deref(), Ok(text));
    }
    assert_eq!(Value::Number(f64::INFINITY).text(), Err(Error::Number));
    for (text, expected) in [
        ("\u{feff}TrUe", Ok(true)),
        ("falſe\u{3000}", Ok(false)),
        ("false\u{0085}", Err(Error::Value)),
        ("0", Err(Error::Value)),
    ] {
        assert_eq!(Value::Text(text.into()).boolean(), expected, "{text:?}");
    }
}

#[test]
fn formula_serial_dates_match_the_published_epoch_and_millisecond_clipping() {
    for (millis, serial) in [
        (-2_209_161_600_001, -1.157_407_407_407_407_4e-8),
        (-2_209_161_599_999, 1.157_407_407_407_407_4e-8),
        (-1, 25_568.999_999_988_428),
        (0, 25_569.0),
        (4_107_456_000_000, 73_109.0),
    ] {
        assert_eq!(
            date_to_serial(Utc.timestamp_millis_opt(millis).unwrap()),
            serial
        );
    }
    for (serial, millis) in [
        (0.0, -2_209_161_600_000),
        (-1.0, -2_209_248_000_000),
        (0.1, -2_209_152_960_000),
        (-1.0 / 86_400_000.0, -2_209_161_600_001),
        (1.0 / 86_400_000.0, -2_209_161_599_999),
        (25_569.123_456_789, 10_666_666),
        (25_569.0 - 0.6 / 86_400_000.0, 0),
        (25_569.0 + 0.6 / 86_400_000.0, 0),
    ] {
        assert_eq!(serial_to_date(serial).unwrap().timestamp_millis(), millis);
    }
    assert_eq!(serial_to_date(f64::NAN), Err(Error::Number));
    assert_eq!(serial_to_date(1e20), Err(Error::Number));
}

#[test]
fn formula_sheet_recomputes_transitive_values_and_clears_cyclic_dependencies() {
    let options = EvaluateOptions::default();
    let mut sheet = Sheet::new(Config {
        columns: 4,
        rows: 4,
    });
    sheet.set_value("A1", Value::Number(10.0), options).unwrap();
    sheet.set_value("A2", Value::Number(20.0), options).unwrap();
    sheet.set_formula("B1", "SUM(A1:A2)", options).unwrap();
    assert_eq!(sheet.get_formula("B1").unwrap(), Some("SUM(A1:A2)"));
    sheet.set_formula("B2", "=B1*2", options).unwrap();
    assert_eq!(sheet.get_value("B2").unwrap(), Value::Number(60.0));
    sheet.set_value("A1", Value::Number(50.0), options).unwrap();
    assert_eq!(sheet.get_value("B2").unwrap(), Value::Number(140.0));
    sheet.set_formula("A1", "=B2", options).unwrap();
    for address in ["A1", "B1", "B2"] {
        assert_eq!(
            sheet.get_value(address).unwrap(),
            Value::Error(Error::Circular)
        );
    }
    sheet.clear("A1", options).unwrap();
    assert_eq!(sheet.get_value("B2").unwrap(), Value::Number(40.0));
    assert_eq!(sheet.evaluate_formula("=A9+1", options), Value::Number(1.0));
    assert_eq!(sheet.get_value("A9"), Err(Error::Reference));
    assert_eq!(
        sheet.set_value("A9", Value::Empty, options),
        Err(Error::Reference)
    );
    assert_eq!(
        sheet.evaluate_formula("=SUM(A1:XFD1048576)", options),
        Value::Error(Error::Reference)
    );
}

#[test]
fn formula_reference_helpers_preserve_range_order_duplicates_and_dependency_cycles() {
    let cell = |reference| Cell::parse(reference).unwrap();
    assert_eq!(Cell::column_index("xfd"), Some(16_383));
    assert_eq!(Cell::column_index("1"), None);
    assert_eq!(Cell::column_letters(26), "AA");
    assert_eq!(cell("$a$001").key(), "0,0");
    let maximum = Cell {
        col: u32::MAX,
        row: u32::MAX,
    };
    assert_eq!(Cell::parse(&maximum.to_string()), Some(maximum));
    assert!(Range::parse("A1:B2:C3").is_none());
    let range = Range::parse("$B$2:$A$1").unwrap();
    let expected = ["A1", "B1", "A2", "B2"].map(cell);
    assert_eq!(range.cells().unwrap().collect::<Vec<_>>(), expected);

    let ast = parse_formula("=SUM(B2:A1,A1)+C3+B1").unwrap();
    assert_eq!(
        collect_references(&ast).unwrap(),
        ["A1", "B1", "A2", "B2", "A1", "C3", "B1"].map(cell)
    );
    assert_eq!(
        precedents(&ast).unwrap(),
        BTreeSet::from([cell("A1"), cell("B1"), cell("A2"), cell("B2"), cell("C3")])
    );

    let [a, b, c, d, e, outside] = ["A1", "B1", "C1", "D1", "E1", "F1"].map(cell);
    let dependents = BTreeMap::from([
        (a, BTreeSet::from([b, outside])),
        (c, BTreeSet::from([d])),
        (d, BTreeSet::from([c, e])),
    ]);
    assert_eq!(
        topological_sort(&dependents, [b, d, e, c, a, a]),
        GraphOrder {
            order: vec![a, b],
            cycle: BTreeSet::from([c, d, e]),
        }
    );
}

#[test]
fn formula_evaluates_ranges_wildcards_text_and_deterministic_dates() {
    let mut sheet = Sheet::default();
    let first = Utc
        .with_ymd_and_hms(2026, 5, 18, 15, 1, 5)
        .single()
        .unwrap();
    let later = Utc
        .with_ymd_and_hms(2026, 5, 19, 16, 2, 6)
        .single()
        .unwrap();
    let options = EvaluateOptions { now: Some(first) };
    for (i, (label, number)) in [("Rust paid", 2.0), ("Else", 3.0), ("Rust open", 5.0)]
        .into_iter()
        .enumerate()
    {
        sheet
            .set_value(&format!("A{}", i + 1), Value::Text(label.into()), options)
            .unwrap();
        sheet
            .set_value(&format!("B{}", i + 1), Value::Number(number), options)
            .unwrap();
    }
    assert_eq!(
        sheet.evaluate_formula(r#"=COUNTIF(A1:A3,"Rust*")"#, options),
        Value::Number(2.0)
    );
    assert_eq!(
        sheet.evaluate_formula(r#"=SUMIF(A1:A3,"Rust*",B1:B3)"#, options),
        Value::Number(7.0)
    );
    assert_eq!(
        sheet.evaluate_formula(r#"=SUBSTITUTE("rust-rust","rust","molecule",2)"#, options),
        Value::Text("rust-molecule".into())
    );
    assert_eq!(
        sheet.evaluate_formula(r#"=DATEDIF(DATE(2026,5,1),TODAY(),"D")"#, options),
        Value::Number(17.0)
    );
    sheet.set_formula("C1", "=NOW()", options).unwrap();
    sheet
        .set_value("A1", Value::Empty, EvaluateOptions { now: Some(later) })
        .unwrap();
    assert_eq!(sheet.get_value("C1").unwrap(), Value::Date(first));
    sheet.recompute_all(EvaluateOptions { now: Some(later) });
    assert_eq!(sheet.get_value("C1").unwrap(), Value::Date(later));
}

#[test]
fn formula_matches_rounding_and_calendar_boundaries() {
    let sheet = Sheet::default();
    let calculate = |formula| sheet.evaluate_formula(formula, EvaluateOptions::default());
    for (formula, expected) in [
        ("=ROUND(0.49999999999999994)", 0.0),
        ("=ROUND(4503599627370497)", 4503599627370497.0),
        ("=ROUND(-0.5)", -0.0),
        ("=ROUND(-1.5)", -1.0),
        ("=YEAR(DATE(-1900.5,1,1))", 1900.0),
        ("=MONTH(DATE(2026,0,0))", 11.0),
        (r#"=DATEDIFF(2,1.9,"D")"#, -0.0),
        (r#"=DATEDIFF(2,1.9,"H")"#, -2.0),
        (r#"=DATEDIFF(DATE(2024,2,29),DATE(2025,2,28),"M")"#, 11.0),
        (r#"=DATEDIFF(DATE(2024,2,29),DATE(2025,2,28),"Y")"#, 0.0),
        (r#"=DATEDIFF(DATE(2025,4,30),DATE(2024,5,1),"Y")"#, -1.0),
    ] {
        let Value::Number(actual) = calculate(formula) else {
            panic!("{formula} did not return a number")
        };
        assert_eq!(actual.to_bits(), f64::to_bits(expected), "{formula}");
    }
    for formula in ["=POWER(1/0)", "=MOD(1/0,2,3)"] {
        assert_eq!(calculate(formula), Value::Error(Error::Value), "{formula}");
    }
    assert_eq!(
        calculate(r#"=DATEDIFF(1,2,"W")"#),
        Value::Error(Error::Number)
    );
    assert_eq!(
        calculate(r#"=DATEDIFF("rust",1,1/0)"#),
        Value::Error(Error::DivisionByZero)
    );
}

#[test]
fn formula_text_slices_and_ordering_count_utf16_units() {
    let calculate = |formula: &str| {
        evaluate(
            &parse_formula(formula).unwrap(),
            |_| Value::Empty,
            EvaluateOptions::default(),
        )
    };
    for formula in [
        r#"=LEFT("🧪A",2)"#,
        r#"=RIGHT("A🧪",2)"#,
        r#"=MID("A🧪B",2,2)"#,
    ] {
        assert_eq!(calculate(formula), Value::Text("🧪".into()));
    }
    assert_eq!(calculate(r#"=LEN("🧪")"#), Value::Number(2.0));
    assert_eq!(calculate(r#"=RIGHT("abc",0.5)"#), Value::Text("abc".into()));
    assert_eq!(calculate(r#"=RIGHT("abc",0)"#), Value::Text(String::new()));
    assert_eq!(calculate("=\"🧪\"<\"\u{E000}\""), Value::Boolean(true));
}

#[test]
fn formula_logical_functions_preserve_defaults_arity_and_error_order() {
    for (formula, expected) in [
        ("=IF(FALSE,1)", Value::Boolean(false)),
        ("=IF(FALSE,1,A1)", Value::Empty),
        ("=AND()", Value::Error(Error::Value)),
        ("=OR()", Value::Error(Error::Value)),
        ("=NOT()", Value::Error(Error::Value)),
        ("=NOT(FALSE,TRUE)", Value::Error(Error::Value)),
        ("=NOT(FALSE)", Value::Boolean(true)),
        ("=AND(FALSE,1/0)", Value::Boolean(false)),
        ("=OR(TRUE,1/0)", Value::Boolean(true)),
        ("=AND(1/0,FALSE)", Value::Error(Error::DivisionByZero)),
        ("=OR(1/0,TRUE)", Value::Error(Error::DivisionByZero)),
    ] {
        let value = evaluate(
            &parse_formula(formula).unwrap(),
            |_| Value::Empty,
            EvaluateOptions::default(),
        );
        assert_eq!(value, expected, "{formula}");
    }
}

#[test]
fn formula_parity_fixes_error_order_identifiers_trim_switch_and_all_builtins() {
    use molecule_api_formula_engine::{
        BUILTIN_FUNCTION_NAMES, TokenKind, first_error, is_error, tokenize,
    };

    assert_eq!(BUILTIN_FUNCTION_NAMES.len(), 45);
    assert!(is_error(&Value::Error(Error::Value)));
    assert!(!is_error(&Value::Number(1.0)));
    assert_eq!(
        first_error(&[
            Value::Number(1.0),
            Value::Error(Error::DivisionByZero),
            Value::Error(Error::Value)
        ]),
        Some(Error::DivisionByZero)
    );

    let toks = tokenize("=SUM(A1:B2, TRUE, \"hi\")").unwrap();
    assert_eq!(toks[0].kind, TokenKind::Identifier);
    assert_eq!(toks[2].kind, TokenKind::Range);
    assert_eq!(toks[4].kind, TokenKind::Boolean);
    assert_eq!(toks[6].kind, TokenKind::String);

    let sheet = Sheet::default();
    let eval = |formula| sheet.evaluate_formula(formula, EvaluateOptions::default());

    // Left-to-right error precedence when RHS is a failing unary op.
    assert_eq!(
        eval(r#"=(1/0)+(-"abc")"#),
        Value::Error(Error::DivisionByZero)
    );
    assert_eq!(eval(r#"=(#REF!)&(-"x")"#), Value::Error(Error::Reference));

    // Bare identifiers evaluate to #NAME? (not parse error #VALUE!), while TRUE()/A1(1) are syntax errors.
    assert_eq!(eval("=FOO"), Value::Error(Error::Name));
    assert_eq!(eval("=IFERROR(FOO, 42)"), Value::Number(42.0));
    assert!(parse_formula("=TRUE()").is_err());
    assert!(parse_formula("=A1(1)").is_err());
    assert!(parse_formula("=#div/0!").is_err());
    assert_eq!(eval("=#DIV/0!"), Value::Error(Error::DivisionByZero));

    // MID and SUBSTITUTE check arity before evaluating arg 0.
    assert_eq!(eval("=MID(1/0, 1)"), Value::Error(Error::Value));
    assert_eq!(eval(r#"=SUBSTITUTE(1/0, "a")"#), Value::Error(Error::Value));

    // Large counts in LEFT/RIGHT/SUBSTITUTE do not fail with artificial 1M cap.
    assert_eq!(eval(r#"=LEFT("abc", 2000000)"#), Value::Text("abc".into()));
    assert_eq!(eval(r#"=RIGHT("abc", 2000000)"#), Value::Text("abc".into()));
    assert_eq!(
        eval(r#"=SUBSTITUTE("a-b", "-", "_", 2000000)"#),
        Value::Text("a-b".into())
    );

    // SWITCH ignores comparison errors (Date vs non-numeric Text) and falls through to default.
    assert_eq!(
        eval(r#"=SWITCH(DATE(2026,1,1), "not-a-date", 1, "default")"#),
        Value::Text("default".into())
    );
    assert_eq!(
        eval(r#"=SWITCH(1/0, 1, "a", "default")"#),
        Value::Error(Error::DivisionByZero)
    );
    assert_eq!(
        eval(r#"=SWITCH(1, 1/0, "a", "default")"#),
        Value::Error(Error::DivisionByZero)
    );
    assert_eq!(eval(r#"=SWITCH(2, 1, "a")"#), Value::Error(Error::Missing));

    // TRIM uses JavaScript whitespace (\u{feff} stripped, \u{0085} preserved).
    assert_eq!(
        eval("=TRIM(\"\u{feff}  hello\u{00a0}\tworld \")"),
        Value::Text("hello world".into())
    );
    assert_eq!(
        eval("=TRIM(\"a\u{0085}b\")"),
        Value::Text("a\u{0085}b".into())
    );

    // Full built-in function coverage: aggregates, conditionals, text, math, dates.
    assert_eq!(eval("=AVERAGE(10, 20, 30)"), Value::Number(20.0));
    assert_eq!(eval("=AVG(2, 4)"), Value::Number(3.0));
    assert_eq!(eval("=AVERAGE()"), Value::Error(Error::DivisionByZero));
    assert_eq!(eval("=MIN(5, 2, 9)"), Value::Number(2.0));
    assert_eq!(eval("=MAX(5, 2, 9)"), Value::Number(9.0));
    assert_eq!(eval("=MIN()"), Value::Number(0.0));
    assert_eq!(eval("=MAX()"), Value::Number(0.0));
    assert_eq!(
        eval(r#"=COUNT(1, "x", TRUE, DATE(2026,1,1))"#),
        Value::Number(2.0)
    );
    assert_eq!(eval(r#"=COUNTA(1, "", "x", A1)"#), Value::Number(2.0));
    assert_eq!(eval(r#"=IFS(FALSE, 1, TRUE, 2)"#), Value::Number(2.0));
    assert_eq!(eval(r#"=IFS(FALSE, 1)"#), Value::Error(Error::Missing));
    assert_eq!(eval(r#"=IFS(TRUE)"#), Value::Error(Error::Value));
    assert_eq!(eval("=ISNUMBER(42)"), Value::Boolean(true));
    assert_eq!(eval(r#"=ISNUMBER("42")"#), Value::Boolean(false));
    assert_eq!(eval("=ISBLANK(A1)"), Value::Boolean(true));
    assert_eq!(
        eval(r#"=CONCAT("a", 1, TRUE)"#),
        Value::Text("a1TRUE".into())
    );
    assert_eq!(eval(r#"=CONCATENATE("x", "y")"#), Value::Text("xy".into()));
    assert_eq!(eval(r#"=UPPER("abc")"#), Value::Text("ABC".into()));
    assert_eq!(eval(r#"=LOWER("ABC")"#), Value::Text("abc".into()));
    assert_eq!(eval("=ABS(-7.5)"), Value::Number(7.5));
    assert_eq!(eval("=INT(-3.1)"), Value::Number(-4.0));
    assert_eq!(eval("=CEILING(2.1, 0)"), Value::Number(0.0));
    assert_eq!(eval("=FLOOR(2.1, 0)"), Value::Error(Error::DivisionByZero));
    assert_eq!(eval("=POWER(2, 8)"), Value::Number(256.0));
    assert_eq!(eval("=MOD(5, 0)"), Value::Error(Error::DivisionByZero));
    assert_eq!(
        eval(r#"=DATEDIFF(DATE(2026,1,1), DATE(2026,1,2), "MIN")"#),
        Value::Number(1440.0)
    );
    assert_eq!(
        eval(r#"=DATEDIFF(DATE(2026,1,1), DATE(2026,1,2), "S")"#),
        Value::Number(86400.0)
    );

    // Direct self-cycle and stored parse error preserve get_formula.
    let mut s = Sheet::default();
    let opts = EvaluateOptions::default();
    s.set_formula("A1", "=A1+1", opts).unwrap();
    assert_eq!(s.get_value("A1").unwrap(), Value::Error(Error::Circular));
    s.set_formula("B1", "=1+(", opts).unwrap();
    assert_eq!(s.get_value("B1").unwrap(), Value::Error(Error::Value));
    assert_eq!(s.get_formula("B1").unwrap(), Some("=1+("));
}
