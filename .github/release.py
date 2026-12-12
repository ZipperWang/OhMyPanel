import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
from datetime import datetime, timezone
from pathlib import Path


config = json.loads(Path("src-tauri/tauri.conf.json").read_text(encoding="utf-8"))
version = config["version"]
tag = f"v{version}"
if not re.fullmatch(r"\d+\.\d+\.\d+", version):
    raise SystemExit(f"Unsupported release version {version}")
if os.getenv("GITHUB_REF_TYPE") == "tag" and os.environ["GITHUB_REF_NAME"] != tag:
    raise SystemExit(f"Tag does not match {tag}")

cargo = tomllib.loads(Path("src-tauri/Cargo.toml").read_text(encoding="utf-8"))["package"]
cargo_lock = tomllib.loads(Path("src-tauri/Cargo.lock").read_text(encoding="utf-8"))
package = json.loads(Path("package.json").read_text(encoding="utf-8"))
lock = json.loads(Path("package-lock.json").read_text(encoding="utf-8"))
versions = {
    version, package["version"], lock["version"], lock["packages"][""]["version"],
    cargo["version"], next(p["version"] for p in cargo_lock["package"] if p["name"] == cargo["name"]),
}
if len(versions) != 1:
    raise SystemExit(f"Inconsistent versions: {versions}")
if os.getenv("GITHUB_REF_TYPE") == "tag" and f"## {tag}\n" not in Path("CHANGELOG.md").read_text(encoding="utf-8"):
    raise SystemExit(f"Missing release notes for {tag}")
print(f"Validated version {version}")
if sys.argv[1:] == ["--check"]:
    sys.exit(0)

assets = Path("release")
if sys.argv[1:] == ["--verify-upload"]:
    details = json.loads(Path("release-assets.json").read_text(encoding="utf-8"))
    if details["tag_name"] != tag:
        raise SystemExit("Unexpected release tag")
    uploaded = {a["name"]: a["digest"] for a in details["assets"] if a["state"] == "uploaded" and a["size"] > 0}
    expected = {p.name: "sha256:" + hashlib.sha256(p.read_bytes()).hexdigest() for p in assets.iterdir()}
    if uploaded != expected:
        raise SystemExit(f"Missing or mismatched files: {sorted(set(uploaded.items()) ^ set(expected.items()))}")
    print(f"Verified {len(uploaded)} GitHub release assets")
    sys.exit(0)

changes = Path("CHANGELOG.md").read_text(encoding="utf-8")
notes = changes.partition(f"## {tag}\n")[2].split("\n## v", 1)[0].strip()
if not notes:
    raise SystemExit(f"Missing release notes for {tag}")
Path("release-notes.md").write_text(notes + "\n", encoding="utf-8")
assets.mkdir()
packages = {
    "windows-x86_64-msi": ("windows", f"OhMyPanel_{version}_x64_en-US.msi"),
    "windows-x86_64-nsis": ("windows", f"OhMyPanel_{version}_x64-setup.exe"),
    "linux-x86_64-appimage": ("linux", f"OhMyPanel_{version}_amd64.AppImage"),
    "linux-x86_64-deb": ("linux", f"OhMyPanel_{version}_amd64.deb"),
    "linux-x86_64-rpm": ("linux", f"OhMyPanel-{version}-1.x86_64.rpm"),
    "darwin-x86_64-app": ("macos-x64", "OhMyPanel_x64.app.tar.gz"),
    "darwin-aarch64-app": ("macos-aarch64", "OhMyPanel_aarch64.app.tar.gz"),
}
platforms = {}
url = f"https://github.com/{os.environ['GITHUB_REPOSITORY']}/releases/download/{tag}/"
with tempfile.TemporaryDirectory() as tmp:
    key = Path(tmp, "updater.pub")
    key.write_bytes(base64.b64decode(config["plugins"]["updater"]["pubkey"], validate=True))
    sig = Path(tmp, "package.minisig")
    for platform, (target, name) in packages.items():
        root = Path("artifacts", target)
        source = name
        if target.startswith("macos-"):
            source = "OhMyPanel.app.tar.gz"
            installer = f"OhMyPanel_{version}_{target.removeprefix('macos-')}.dmg"
            dmg, = root.rglob(installer)
            if not dmg.stat().st_size:
                raise SystemExit(f"Empty installer: {installer}")
            shutil.copyfile(dmg, assets / installer)
        package_path, = root.rglob(source)
        signature_path = package_path.with_name(source + ".sig")
        if not package_path.stat().st_size:
            raise SystemExit(f"Empty package: {name}")
        signature = signature_path.read_text(encoding="utf-8").strip()
        sig.write_bytes(base64.b64decode(signature, validate=True))
        subprocess.run(["minisign", "-Vm", str(package_path), "-x", str(sig), "-p", str(key), "-q"], check=True)
        shutil.copyfile(package_path, assets / name)
        shutil.copyfile(signature_path, assets / (name + ".sig"))
        platforms[platform] = {"url": url + name, "signature": signature}
        print(f"Verified signature for {name}")

for platform, suffix in [
    ("windows-x86_64", "msi"), ("linux-x86_64", "appimage"),
    ("darwin-x86_64", "app"), ("darwin-aarch64", "app"),
]:
    platforms[platform] = platforms[f"{platform}-{suffix}"]

manifest = {
    "version": version,
    "notes": notes,
    "pub_date": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "platforms": platforms,
}
(assets / "latest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
checksums = [f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.name}\n" for p in sorted(assets.iterdir())]
(assets / "SHA256SUMS").write_text("".join(checksums), encoding="utf-8", newline="\n")
print(f"Prepared {len(platforms)} updater entries for {tag}")
