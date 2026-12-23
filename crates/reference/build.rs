//! No library of rustel exports the painters of native Studio, and the page does not build Studio.
//! Their file needs only `rustel-core`, so this finds it for the program to compile.

use std::path::{Path, PathBuf};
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
    let core = metadata["packages"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|package| package["name"] == "rustel-core")
        .and_then(|package| package["manifest_path"].as_str())
        .expect("the workspace uses rustel-core");
    let crates = Path::new(core).ancestors().nth(2).expect("crates/core");
    let painter = crates.join("studio/src/visuals/painter.rs");
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("cargo sets OUT_DIR"));
    fs::write(
        out.join("studio.rs"),
        format!("#[path = {painter:?}]\npub mod painter;\n"),
    )
    .expect("OUT_DIR takes a file");
}
