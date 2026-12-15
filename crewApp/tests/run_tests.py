"""Run isolated backend test scripts without shell dependencies."""
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def main():
    here = Path(__file__).resolve().parent
    tests = sorted(here.glob("test_*.py"))
    if not tests:
        raise RuntimeError("No backend tests found")
    failures = 0
    for test in tests:
        with tempfile.TemporaryDirectory(prefix="flow-test-") as temp:
            env = dict(os.environ, FLOW_DATA_ROOT=temp, LOCALAPPDATA=temp)
            try:
                result = subprocess.run(
                    [sys.executable, str(test)], cwd=here.parent,
                    env=env, timeout=180, check=False,
                )
                failures += result.returncode != 0
            except (OSError, subprocess.TimeoutExpired) as exc:
                print(f"FAILED: {test.name}: {exc}", file=sys.stderr)
                failures += 1
    print(f"Test files: {len(tests)}; failed: {failures}")
    return int(bool(failures))


if __name__ == "__main__":
    raise SystemExit(main())
