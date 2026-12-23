//! `rustel-ext` gives the text of its helpers only together with their Rust code, which would make
//! the module five times as large. This finds the file of that text.

use std::path::Path;
use std::process::Command;
use std::{env, fs};

fn main() {
    println!("cargo::rerun-if-changed=../../Cargo.lock");
    let metadata = Command::new(env::var_os("CARGO").expect("cargo runs this script"))
        .args(["metadata", "--format-version", "1", "--locked"])
        .output()
        .expect("cargo metadata starts");
    let metadata: serde_json::Value =
        serde_json::from_slice(&metadata.stdout).expect("cargo metadata prints JSON");
    let manifest = metadata["packages"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|package| package["name"] == "rustel-ext")
        .and_then(|package| package["manifest_path"].as_str())
        .expect("the workspace uses rustel-ext");
    let helpers = Path::new(manifest).with_file_name("assets/switch_angel.strudel");
    let out = env::var_os("OUT_DIR").expect("cargo sets OUT_DIR");
    fs::copy(helpers, Path::new(&out).join("helpers.strudel")).expect("rustel-ext has its helpers");
}
