fn main() {
  println!("cargo:rerun-if-changed=icons/icon.ico");
  tauri_build::build();
  if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
    println!("cargo:rustc-link-search=native={}", std::env::var("OUT_DIR").unwrap());
  }
}
