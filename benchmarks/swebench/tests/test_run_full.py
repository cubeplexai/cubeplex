from __future__ import annotations

import importlib.util
from pathlib import Path
from unittest.mock import MagicMock, patch

SCRIPT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "run_full.py"
SPEC = importlib.util.spec_from_file_location("run_full", SCRIPT_PATH)
assert SPEC and SPEC.loader
run_full = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(run_full)


def test_missing_later_shard_terminates_spawned_procs_and_closes_logs(tmp_path: Path) -> None:
    env_dir = tmp_path / "envs"
    env_dir.mkdir()
    (env_dir / "shard-0.env").write_text("FOO=bar\n")
    # shard-1.env intentionally omitted

    opened_logs = []
    spawned_procs: list[MagicMock] = []

    def fake_popen(cmd, env, stdout, stderr):
        opened_logs.append(stdout)
        proc = MagicMock()
        proc.pid = 1000 + len(spawned_procs)
        proc.poll.side_effect = [None, None, 0]
        spawned_procs.append(proc)
        return proc

    with (
        patch.object(run_full.subprocess, "Popen", side_effect=fake_popen),
        patch.object(run_full.time, "sleep"),
    ):
        rc = run_full.main([
            "--env-dir", str(env_dir),
            "--shards", "2",
            "--instances", "inst-1", "inst-2",
            "--out-root", str(tmp_path / "runs"),
        ])

    assert rc == 2
    assert len(spawned_procs) == 1
    spawned_procs[0].terminate.assert_called_once()
    spawned_procs[0].wait.assert_called_once_with(timeout=5)
    assert opened_logs[0].closed


def test_happy_path_closes_all_shard_log_handles(tmp_path: Path) -> None:
    env_dir = tmp_path / "envs"
    env_dir.mkdir()
    (env_dir / "shard-0.env").write_text("A=1\n")
    (env_dir / "shard-1.env").write_text("B=2\n")

    opened_logs = []
    exit_codes = iter([0, 3])

    def fake_popen(cmd, env, stdout, stderr):
        opened_logs.append(stdout)
        proc = MagicMock()
        proc.pid = 2000 + len(opened_logs)
        proc.wait.return_value = next(exit_codes)
        return proc

    with (
        patch.object(run_full.subprocess, "Popen", side_effect=fake_popen),
        patch.object(run_full.time, "sleep"),
    ):
        rc = run_full.main([
            "--env-dir", str(env_dir),
            "--shards", "2",
            "--instances", "inst-1", "inst-2",
            "--out-root", str(tmp_path / "runs"),
        ])

    assert rc == 0
    assert len(opened_logs) == 2
    assert all(f.closed for f in opened_logs)
