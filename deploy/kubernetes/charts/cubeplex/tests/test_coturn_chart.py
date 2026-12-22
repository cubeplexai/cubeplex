"""helm template contracts for bundled coturn and runtime TURN wiring."""

from __future__ import annotations

import copy
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest
import yaml

CHART_DIR = Path(__file__).resolve().parents[1]

pytestmark = pytest.mark.skipif(shutil.which("helm") is None, reason="helm not on PATH")

_BASE_VALUES: dict[str, Any] = {
    "opensandbox": {"enabled": False},
    "backend": {
        "sandbox": {
            "cubepod": {"base_url": "http://cubepod-gateway:8080"},
        },
        "secrets": {
            "auth": {
                "jwt_secret": "a" * 64,
                "csrf_secret": "b" * 64,
                "vault_key": "c" * 44,
            },
            "llm": {"providers": {}},
        },
    },
    "postgres": {"auth": {"password": "pg-password-generated"}},
    "redis": {"auth": {"password": "redis-password-generated"}},
    "rustfs": {"auth": {"secretKey": "rustfs-secret-generated"}},
}


def _chart_for_template(tmp_path: Path) -> Path:
    dest = tmp_path / "cubeplex"
    dest.mkdir()
    shutil.copy(CHART_DIR / "Chart.yaml", dest / "Chart.yaml")
    shutil.copy(CHART_DIR / "values.yaml", dest / "values.yaml")
    shutil.copytree(CHART_DIR / "templates", dest / "templates")
    files_dir = CHART_DIR / "files"
    if files_dir.is_dir():
        shutil.copytree(files_dir, dest / "files")
    chart = yaml.safe_load((dest / "Chart.yaml").read_text())
    chart.pop("dependencies", None)
    (dest / "Chart.yaml").write_text(yaml.safe_dump(chart, sort_keys=False))
    return dest


def _deep_merge(base: dict[str, Any], extra: dict[str, Any]) -> dict[str, Any]:
    merged = copy.deepcopy(base)
    for key, val in extra.items():
        if isinstance(val, dict) and isinstance(merged.get(key), dict):
            merged[key] = _deep_merge(merged[key], val)
        else:
            merged[key] = copy.deepcopy(val)
    return merged


def _run_template(tmp_path: Path, overrides: dict[str, Any]) -> subprocess.CompletedProcess[str]:
    chart = _chart_for_template(tmp_path)
    values = yaml.safe_dump(_deep_merge(_BASE_VALUES, overrides), sort_keys=False)
    return subprocess.run(
        [
            "helm",
            "template",
            "cubeplex",
            str(chart),
            "-f",
            str(chart / "values.yaml"),
            "-f",
            "-",
        ],
        input=values,
        capture_output=True,
        text=True,
        check=False,
    )


def _render_docs(tmp_path: Path, overrides: dict[str, Any]) -> list[dict[str, Any]]:
    proc = _run_template(tmp_path, overrides)
    if proc.returncode != 0:
        pytest.fail(f"helm template failed:\n{proc.stderr or proc.stdout}")
    return [doc for doc in yaml.safe_load_all(proc.stdout) if doc]


def _backend_config(docs: list[dict[str, Any]]) -> dict[str, Any]:
    cms = [
        d
        for d in docs
        if d.get("kind") == "ConfigMap"
        and (d.get("metadata") or {}).get("name", "").endswith("-backend-config")
    ]
    assert cms
    return dict(yaml.safe_load(cms[0]["data"]["config.production.local.yaml"])["production"])


def _backend_secret(docs: list[dict[str, Any]]) -> dict[str, Any]:
    secrets = [
        d
        for d in docs
        if d.get("kind") == "Secret"
        and (d.get("metadata") or {}).get("name", "").endswith("-backend-secrets")
    ]
    assert secrets
    return dict(
        yaml.safe_load(secrets[0]["stringData"]["config.production.secrets.yaml"])["production"]
    )


def test_coturn_disabled_emits_no_coturn_resources(tmp_path: Path) -> None:
    docs = _render_docs(tmp_path, {})
    assert not any(
        (d.get("metadata") or {}).get("name", "").startswith("cubeplex-coturn") for d in docs
    )
    assert "browser" not in _backend_config(docs)["sandbox"]
    assert "browser" not in _backend_secret(docs).get("sandbox", {})


def test_coturn_enabled_renders_deployment_secret_and_wires_backend(tmp_path: Path) -> None:
    docs = _render_docs(
        tmp_path,
        {
            "global": {"imagePullSecrets": [{"name": "regcred"}]},
            "coturn": {
                "enabled": True,
                "externalIp": "192.168.1.208",
                "nodeName": "k8s-test-208",
                "auth": {"username": "neko", "password": "strong-turn-password"},
            },
        },
    )
    deploys = [
        d
        for d in docs
        if d.get("kind") == "Deployment"
        and (d.get("metadata") or {}).get("name") == "cubeplex-coturn"
    ]
    assert len(deploys) == 1
    dep = deploys[0]
    assert dep["spec"]["strategy"]["type"] == "Recreate"
    pod_spec = dep["spec"]["template"]["spec"]
    assert pod_spec["hostNetwork"] is True
    assert pod_spec["nodeName"] == "k8s-test-208"
    assert pod_spec["imagePullSecrets"] == [{"name": "regcred"}]
    args = pod_spec["containers"][0]["args"]
    assert "--listening-ip=192.168.1.208" in args
    assert "--relay-ip=192.168.1.208" in args
    assert "--external-ip=192.168.1.208" in args
    assert "--user=$(TURN_USER):$(TURN_PASSWORD)" in args

    browser_cfg = _backend_config(docs)["sandbox"]["browser"]
    assert browser_cfg["turn_url"] == "turn:192.168.1.208:3478"
    assert browser_cfg["turn_username"] == "neko"
    assert _backend_secret(docs)["sandbox"]["browser"]["turn_credential"] == "strong-turn-password"


def test_coturn_nat_listening_ip_omits_unbound_relay_ip(tmp_path: Path) -> None:
    docs = _render_docs(
        tmp_path,
        {
            "coturn": {
                "enabled": True,
                "externalIp": "203.0.113.10",
                "listeningIp": "0.0.0.0",
                "auth": {"password": "strong-turn-password"},
            },
        },
    )
    dep = next(
        d
        for d in docs
        if d.get("kind") == "Deployment"
        and (d.get("metadata") or {}).get("name") == "cubeplex-coturn"
    )
    args = dep["spec"]["template"]["spec"]["containers"][0]["args"]
    assert "--listening-ip=0.0.0.0" in args
    assert "--external-ip=203.0.113.10" in args
    assert not any(a.startswith("--relay-ip=") for a in args)


@pytest.mark.parametrize("bad_password", ["", "REPLACE_ME", "change_me_now", "use env"])
def test_coturn_rejects_missing_or_placeholder_password(tmp_path: Path, bad_password: str) -> None:
    proc = _run_template(
        tmp_path,
        {
            "coturn": {
                "enabled": True,
                "externalIp": "192.168.1.208",
                "auth": {"password": bad_password},
            },
        },
    )
    assert proc.returncode != 0


def test_external_turn_wires_backend_without_coturn_deployment(tmp_path: Path) -> None:
    docs = _render_docs(
        tmp_path,
        {
            "backend": {
                "sandbox": {
                    "browser": {
                        "turn_url": "turn:turn.example.com:3478",
                        "turn_username": "ext-user",
                    }
                },
                "secrets": {
                    "sandbox": {
                        "browser": {"turn_credential": "ext-pass"},
                    }
                },
            }
        },
    )
    assert not any(
        (d.get("metadata") or {}).get("name", "").startswith("cubeplex-coturn") for d in docs
    )
    browser_cfg = _backend_config(docs)["sandbox"]["browser"]
    assert browser_cfg == {"turn_url": "turn:turn.example.com:3478", "turn_username": "ext-user"}
    assert _backend_secret(docs)["sandbox"]["browser"]["turn_credential"] == "ext-pass"
