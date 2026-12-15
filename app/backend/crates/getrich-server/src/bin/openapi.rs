use getrich_server::openapi::build_openapi;

fn main() {
    let doc = build_openapi();
    let json = doc.to_pretty_json().expect("serialize OpenAPI spec");
    println!("{json}");
}
