"""Provider and model choices for Flow's chat, read from Command Core's own registry.

Flow runs inside the gateway, so it reads the same lists Core's model pickers use instead of
asking for a wider API grant. Selecting still goes through Core's chat routes, so AI Usage
admission, funding checks and logging apply to Flow exactly as to any chat.
"""

from __future__ import annotations

import sys

ORCHESTRATION = "opencode" + chr(45) + "go/glm" + chr(45) + "5.3:orchestration"
GLM = "opencode" + chr(45) + "go/glm" + chr(45) + "5.3"
GLM_FLASH = GLM + chr(45) + "flash"
LABELS = {"opencode": "OpenCode CLI", "claude": "Claude Code", "codex": "Codex", "kimi": "Kimi",
          "kiro": "Kiro", "antigravity": "Antigravity", "openai_compatible": "OpenAI compatible profile",
          "deepseek": "DeepSeek", "copilot": "GitHub Copilot", "freechain": "FreeChain"}


def core_has_orchestration() -> bool:
    # The running gateway imported Core's orchestration module at startup; a file on disk alone does not count.
    return "codex_crew.acp.opencode_orchestration" in sys.modules


def choices() -> dict:
    try:
        from codex_crew import model_registry
        from codex_crew.acp_backends import model_registry_namespace, selectable_backend_values
    except ImportError:
        return {"providers": [], "error": "Command Core's model registry is not available."}
    orchestration = core_has_orchestration()
    providers = []
    for backend in selectable_backend_values():
        try:
            advertised = [str(m) for m in model_registry.advertised_models(model_registry_namespace(backend))]
        except Exception:  # noqa: BLE001 (one provider's cold cache must not hide the rest)
            advertised = []
        models = [{"id": "auto", "label": "Provider default"}]
        if backend == "opencode" and GLM in advertised and GLM_FLASH in advertised:
            models.append({"id": ORCHESTRATION, "available": orchestration,
                           "label": "GLM 5.3 orchestration: GLM 5.3 orchestrates, GLM 5.3 Flash runs workers"
                                    + ("" if orchestration else " (after the next Command Core restart)")})
        # OpenCode advertises hundreds of models; the Go plan's own come first, the rest keep Core's order.
        ordered = sorted((m for m in advertised if m != "auto"), key=lambda m: not m.startswith(GLM.split("/")[0] + "/"))
        models += [{"id": m, "label": m} for m in ordered]
        providers.append({"id": backend, "label": LABELS.get(backend, backend), "models": models})
    providers.sort(key=lambda p: (p["id"] != "opencode", p["label"].lower()))
    default_model = ORCHESTRATION if orchestration else GLM
    return {"providers": providers, "orchestration_ready": orchestration,
            "default": {"provider": "opencode", "model": default_model}}
