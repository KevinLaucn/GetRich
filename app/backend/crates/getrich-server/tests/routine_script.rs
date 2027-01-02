use getrich_server::routine_script::run;
use serde_json::{Value, json};
#[path = "support/routine_host.rs"]
mod routine_host;

#[tokio::test]
async fn synchronous_transform_uses_json_and_a_fresh_vm() {
    routine_host::start();
    let input = json!({"name":" 林女士 ", "items":[{"qty":3},{"qty":4}]});
    let result = run(
        r#"
        globalThis.marker = 1;
        return {
            name: input.name.trim(),
            total: input.items.reduce((sum, item) => sum + item.qty, 0),
            tags: [null, true, "报价"]
        };
        "#,
        &input,
        false,
    )
    .await
    .unwrap();
    assert_eq!(
        result,
        json!({"name":"林女士","total":7,"tags":[null,true,"报价"]})
    );
    let available = run(
        r#"return ["marker","process","require","fetch","XMLHttpRequest","Deno","Bun","std","os","setTimeout"]
             .filter(name => name in globalThis);"#,
        &input,
        false,
    )
    .await
    .unwrap();
    assert_eq!(available, json!([]));
    let literal = json!({"value":"引号 \"、换行\n和 {{template}}"});
    assert_eq!(
        run("return input.value;", &literal, false).await.unwrap(),
        literal["value"]
    );
}

#[tokio::test]
async fn publishing_compiles_only_and_errors_never_echo_input() {
    routine_host::start();
    let input = json!({"sensitive": "private input sentinel"});
    let throwing = "throw Error(input.sensitive + ' private code sentinel');";
    assert_eq!(run(throwing, &input, true).await.unwrap(), Value::Null);
    assert!(run("return (", &input, true).await.is_err());
    let error = run(throwing, &input, false).await.unwrap_err();
    assert!(!error.contains("sentinel"));
    assert!(run(&"x".repeat(8193), &input, false).await.is_err());
    assert!(
        run("return 1;", &json!("x".repeat(256 * 1024)), false)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn invalid_outputs_and_timeouts_do_not_affect_future_scripts() {
    routine_host::start();
    for code in [
        "return undefined;",
        "return {a: Infinity};",
        "return [NaN];",
        "return {a: undefined};",
        "return Promise.resolve(2);",
        "void (async () => 1)(); return 2;",
        "let obj = {}; obj.loop = obj; return obj;",
        "return 'a'.repeat(32768);",
        "return 'a'.repeat(32 * 1024 * 1024);",
        "while (true) {}",
    ] {
        assert!(run(code, &json!({}), false).await.is_err());
    }
    assert_eq!(
        run("return 42;", &json!({}), false).await.unwrap(),
        json!(42)
    );
}
