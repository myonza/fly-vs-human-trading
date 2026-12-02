r"""Build a single self-contained HTML file that runs from file://.

Output path resolution order:
1. --output / -o CLI argument
2. BEAT_THE_FLY_STANDALONE_OUT environment variable
3. D:\onedrive-offload\beat-the-fly\beat-the-fly.html on Windows when D:\ exists
   (keeps large generated artifacts out of OneDrive)
4. <system temp dir>/beat-the-fly/beat-the-fly.html otherwise

Runtime needs no server, Python, Node.js, network connection, or API key.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WINDOWS_DEFAULT_OUTPUT = Path(r"D:\onedrive-offload\beat-the-fly\beat-the-fly.html")


def resolve_default_output() -> Path:
    env_out = os.environ.get("BEAT_THE_FLY_STANDALONE_OUT")
    if env_out:
        return Path(env_out)
    if os.name == "nt" and Path("D:/").exists():
        return WINDOWS_DEFAULT_OUTPUT
    return Path(tempfile.gettempdir()) / "beat-the-fly" / "beat-the-fly.html"


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build standalone BEAT THE FLY HTML.")
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        default=None,
        help="Output HTML path (overrides BEAT_THE_FLY_STANDALONE_OUT and default).",
    )
    return parser.parse_args()


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def main() -> None:
    args = parse_args()
    output = (args.output or resolve_default_output()).expanduser().resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    build_dir = output.parent / ".build"
    build_dir.mkdir(parents=True, exist_ok=True)

    index = read_json(ROOT / "data" / "scenarios" / "index.json")
    embedded = {"data/scenarios/index.json": index}
    for entry in index["scenarios"]:
        embedded[f"data/{entry['data']}"] = read_json(ROOT / "data" / entry["data"])
        embedded[f"data/{entry['model']}"] = read_json(ROOT / "data" / entry["model"])

    data_js = "globalThis.__BEAT_THE_FLY_DATA__=" + json.dumps(
        embedded, ensure_ascii=False, separators=(",", ":")
    ) + ";"
    bundle_path = build_dir / "app.bundle.js"
    npx = shutil.which("npx.cmd") or shutil.which("npx")
    if not npx:
        raise SystemExit("npx not found; install Node.js to build the standalone file")
    subprocess.run(
        [
            npx,
            "--yes",
            "esbuild",
            str(ROOT / "src" / "standalone-entry.js"),
            "--bundle",
            "--format=iife",
            "--minify",
            f"--outfile={bundle_path}",
        ],
        check=True,
        cwd=ROOT,
    )

    html = (ROOT / "index.html").read_text(encoding="utf-8")
    css = (ROOT / "src" / "styles.css").read_text(encoding="utf-8")
    html = html.replace('<link rel="stylesheet" href="src/styles.css">', f"<style>\n{css}\n</style>")
    html = html.replace(
        '<script type="module" src="src/main.js"></script>',
        f"<script>\n{data_js}\n{bundle_path.read_text(encoding='utf-8')}\n</script>",
    )
    output.write_text(html, encoding="utf-8")
    print(f"Standalone file: {output}")
    print(f"Size: {output.stat().st_size / 1024 / 1024:.1f} MiB")
    print(f"Embedded JSON files: {len(embedded)}")


if __name__ == "__main__":
    main()
