use std::fmt::Write;
use std::{env, fs, path::PathBuf};

fn main() {
    let migrations =
        PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../../migrations");
    println!("cargo:rerun-if-changed={}", migrations.display());

    let mut names: Vec<_> = fs::read_dir(&migrations)
        .expect("read PostgreSQL migrations")
        .map(|entry| entry.expect("read migration file").file_name())
        .filter_map(|name| name.into_string().ok())
        .filter(|name| name.ends_with(".sql"))
        .collect();
    names.sort_unstable();
    assert!(!names.is_empty(), "no PostgreSQL migrations found");
    let mut source = String::from("const MIGRATIONS: &[(&str, &str)] = &[\n");
    for (index, name) in names.iter().enumerate() {
        let prefix = format!("{:04}_", index + 1);
        let slug = name
            .strip_prefix(&prefix)
            .and_then(|name| name.strip_suffix(".sql"));
        assert!(
            slug.is_some_and(|slug| {
                !slug.is_empty()
                    && slug.bytes().all(|byte| {
                        byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_'
                    })
            }),
            "bad migration filename or numbering: {name}"
        );
        println!("cargo:rerun-if-changed={}", migrations.join(name).display());
        writeln!(
            source,
            "  ({name:?}, include_str!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/../../migrations/{name}\"))),"
        )
        .unwrap();
    }
    source.push_str("];\n");
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("embedded_migrations.rs");
    fs::write(output, source).expect("write embedded PostgreSQL migration list");
}
