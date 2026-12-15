"""Flow provider choices: OpenCode first, GLM 5.3 orchestration only when both GLM ids are
advertised, and selectable only once the running Core has loaded its orchestration module.
Uses stand in registry modules, so it runs anywhere. Run: python tests/test_providers.py
"""

from __future__ import annotations

import sys
import types
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from backend import providers  # noqa: E402

failures = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global failures
    print(("ok   " if ok else "FAIL ") + name + ("" if ok else "  " + str(detail)[:300]))
    failures += 0 if ok else 1


ADVERTISED = {"ns:opencode": [providers.GLM, providers.GLM_FLASH, "opencode" + chr(45) + "go/glm" + chr(45) + "5.4"],
              "ns:claude": ["claude" + chr(45) + "sonnet"], "ns:codex": []}
registry = types.ModuleType("codex_crew.model_registry")
registry.advertised_models = lambda ns: ADVERTISED.get(ns, [])
backends = types.ModuleType("codex_crew.acp_backends")
backends.selectable_backend_values = lambda: ["claude", "codex", "opencode"]
backends.model_registry_namespace = lambda b: "ns:" + b
package = sys.modules.get("codex_crew") or types.ModuleType("codex_crew")
package.model_registry = registry
saved = {k: sys.modules.get(k) for k in ("codex_crew", "codex_crew.model_registry", "codex_crew.acp_backends")}
sys.modules.update({"codex_crew": package, "codex_crew.model_registry": registry, "codex_crew.acp_backends": backends})
try:
    sys.modules.pop("codex_crew.acp.opencode_orchestration", None)
    data = providers.choices()
    check("OpenCode listed first", [p["id"] for p in data["providers"]][0] == "opencode", data)
    opencode = data["providers"][0]
    orch = [m for m in opencode["models"] if m["id"] == providers.ORCHESTRATION]
    check("orchestration offered when both GLM ids exist", len(orch) == 1, opencode["models"])
    check("not selectable before Core loads it", orch[0]["available"] is False and "restart" in orch[0]["label"], orch)
    check("default falls back to GLM 5.3", data["default"] == {"provider": "opencode", "model": providers.GLM}, data["default"])
    check("other providers have no orchestration row",
          all(m["id"] != providers.ORCHESTRATION for p in data["providers"][1:] for m in p["models"]))
    sys.modules["codex_crew.acp.opencode_orchestration"] = types.ModuleType("codex_crew.acp.opencode_orchestration")
    data = providers.choices()
    orch = [m for m in data["providers"][0]["models"] if m["id"] == providers.ORCHESTRATION][0]
    check("selectable and default once Core loaded it", orch["available"] is True and
          data["default"]["model"] == providers.ORCHESTRATION, data["default"])
    ADVERTISED["ns:opencode"] = [providers.GLM]
    data = providers.choices()
    check("no orchestration row without GLM 5.3 Flash",
          all(m["id"] != providers.ORCHESTRATION for m in data["providers"][0]["models"]))
    check("ids are the real OpenCode Go ids", providers.ORCHESTRATION == "opencode-go/glm-5.3:orchestration"
          and providers.GLM_FLASH == "opencode-go/glm-5.3-flash")
finally:
    sys.modules.pop("codex_crew.acp.opencode_orchestration", None)
    for key, value in saved.items():
        if value is None:
            sys.modules.pop(key, None)
        else:
            sys.modules[key] = value

print(f"\n{failures} check(s) failed" if failures else "\nall checks passed")
sys.exit(1 if failures else 0)
