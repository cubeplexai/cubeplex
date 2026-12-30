"""A completed prompt or an artifact registration cannot issue a delivery."""

import hashlib
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase, TestCase

from cubeplex.models.background_task import BackgroundTask, BackgroundTaskEvent
from cubeplex.models.conversation_execution import ConversationExecutionAdmission as Admission
from cubeplex.services import creation_delivery as delivery

NOW = datetime.now(UTC)
MAIN = {"role": "main", "artifact_id": "art-1", "version": 2, "relative_path": "final.mp4"}
SUBS = {"role": "subtitles", "artifact_id": "art-2", "version": 1, "relative_path": "zh.srt"}


class ManifestTests(TestCase):
    def test_explicit_pins_only(self) -> None:
        request = delivery.DeliveryRequest(files=[MAIN, SUBS])
        assert request.files[0].version == 2
        request.require(["main", "subtitles"])
        with self.assertRaises(ValueError):
            delivery.DeliveryRequest(files=[MAIN]).require(["main", "subtitles"])
        for files in (
            [],
            [SUBS],
            [MAIN, MAIN],
            [MAIN, SUBS, SUBS],
            [MAIN | {"version": 0}],
            [MAIN | {"version": True}],
            [MAIN | {"relative_path": "../final.mp4"}],
            [MAIN | {"relative_path": "/final.mp4"}],
            [MAIN | {"relative_path": "final.html"}],
            [MAIN, SUBS | {"relative_path": "REVIEW.md"}],
            [MAIN, SUBS | {"artifact_id": "art-1"}],
        ):
            with self.subTest(files=files), self.assertRaises(ValueError):
                delivery.DeliveryRequest(files=files)

    def test_delivery_requires_basename_for_each_saved_file(self) -> None:
        for item in (MAIN, SUBS):
            with self.subTest(item=item), self.assertRaisesRegex(ValueError, "basename"):
                delivery.FilePin(**(item | {"relative_path": "renders/" + item["relative_path"]}))
            delivery.FilePin(**item)

    def test_subtitle_bytes_must_have_timed_cues(self) -> None:
        pin = delivery.FilePin(**SUBS)
        delivery.check_attachment(pin, b"1\n00:00:00,000 --> 00:00:01,000\nhello\n")
        with self.assertRaises(ValueError):
            delivery.check_attachment(pin, b"1\n01:00:00,000 --> 01:00:01,000\noutside\n", 60)
        for data in (b"", b"REVIEW", b"1\n00:00:01,000 --> 00:00:00,000\nhello"):
            with self.assertRaises(ValueError):
                delivery.check_attachment(pin, data)

    def test_decoded_frames_and_requested_audio(self) -> None:
        probe = {
            "format": {"duration": "12.5", "format_name": "mov,mp4,m4a,3gp,3g2,mj2"},
            "streams": [{"codec_type": "video", "duration": "12.5", "width": 1280, "height": 720}],
        }
        delivery.check_video(probe, "frame=301\nprogress=end", {"ratio": "16:9"})
        for report, rules in (
            ("frame=0\nprogress=end", {}),
            ("frame=1", {}),
            ("frame=301\nprogress=end", {"ratio": "9:16"}),
            ("frame=301\nprogress=end", {"audio_required": True}),
            ("frame=301\nprogress=end", {"duration_seconds": 90}),
        ):
            with self.assertRaises(ValueError):
                delivery.check_video(probe, report, rules)


class ExecutionTests(TestCase):
    def setUp(self) -> None:
        self.root = Admission(
            id="a",
            run_id="root",
            source_kind="user_message",
            actor_user_id="u",
            run_started_at=NOW,
            run_finished_at=NOW,
            run_terminal_at=NOW,
            run_terminal_status="completed",
        )
        self.task = BackgroundTask(
            id="t",
            admission_id="a",
            originating_run_id="root",
            started_by_user_id="u",
            state="succeeded",
            finished_at=NOW,
            result_readiness="ready",
            backgrounded_at=NOW,
        )
        self.event = BackgroundTaskEvent(
            id="e",
            task_id="t",
            state="delivered",
            checkpoint_run_id="next",
            delivered_at=NOW,
            dedupe_key="completion",
        )
        self.next_run = Admission(
            id="b",
            run_id="next",
            source_kind="background_task",
            source_id="e",
            actor_user_id="u",
            run_started_at=NOW,
            run_finished_at=NOW,
            run_terminal_at=NOW,
            run_terminal_status="completed",
        )

    def test_two_background_handoffs_require_final_owner(self) -> None:
        later = NOW + timedelta(seconds=5)
        end = later + timedelta(seconds=5)
        self.next_run.run_started_at = later
        self.next_run.run_finished_at = later
        self.next_run.run_terminal_at = later
        task = self.task.model_copy(
            update={
                "id": "t2",
                "admission_id": "b",
                "originating_run_id": "next",
                "finished_at": later,
                "backgrounded_at": later,
            }
        )
        notice = self.event.model_copy(
            update={"id": "e2", "task_id": "t2", "checkpoint_run_id": "last", "delivered_at": later}
        )
        last = self.next_run.model_copy(
            update={
                "id": "c",
                "run_id": "last",
                "source_id": "e2",
                "run_started_at": end,
                "run_finished_at": end,
                "run_terminal_at": end,
            }
        )
        facts = delivery.Execution(
            [self.root, self.next_run, last], [self.task, task], [self.event, notice]
        )
        assert facts.outcome("root", "u") == "completed"
        assert not facts.final_declaration("next", end)
        assert facts.final_declaration("last", end)
        notice.state = "claimed"
        assert facts.outcome("root", "u") is None
        notice.state = "delivered"
        last.run_finished_at = None
        assert facts.outcome("root", "u") is None

    def test_continuation_must_finish_and_be_attributed(self) -> None:
        facts = delivery.Execution([self.root, self.next_run], [self.task], [self.event])
        assert facts.outcome("root", "u") == "completed"
        for obj, field, value in (
            (self.task, "state", "unknown"),
            (self.task, "finished_at", None),
            (self.task, "result_readiness", "pending"),
            (self.event, "state", "claimed"),
            (self.event, "state", "pending"),
            (self.event, "checkpoint_run_id", "foreign"),
            (self.next_run, "run_finished_at", None),
            (self.next_run, "run_started_at", None),
            (self.root, "run_terminal_status", None),
            (self.next_run, "actor_user_id", "other"),
            (self.next_run, "source_id", "unknown"),
        ):
            previous = getattr(obj, field)
            setattr(obj, field, value)
            with self.subTest(field=field, value=value):
                assert facts.outcome("root", "u") is None
            setattr(obj, field, previous)
        self.next_run.run_terminal_status = "errored"
        assert facts.outcome("root", "u") == "execution_failed"

    def test_missing_root_or_unpublished_notice_blocks(self) -> None:
        assert delivery.Execution([], [], []).outcome("root", "u") is None
        assert delivery.Execution([self.root], [self.task], []).outcome("root", "u") is None
        self.task.state = "failed"
        assert (
            delivery.Execution([self.root, self.next_run], [self.task], [self.event]).outcome(
                "root", "u"
            )
            == "background_failed"
        )

    def test_only_observed_foreground_error_can_proceed_to_final_verification(self) -> None:
        failed = self.task.model_copy(
            update={
                "kind": "command",
                "state": "failed",
                "backgrounded_at": None,
                "foreground_result_delivered_at": NOW,
            }
        )
        later = NOW + timedelta(seconds=3)
        facts = delivery.Execution([self.root], [failed], [])
        assert facts.outcome("root", "u") == "background_failed"

        def result() -> str | None:
            return facts.outcome("root", "u", declaration=("root", later))

        assert result() == "background_failed"
        facts.commands["t"] = 0
        assert result() == "background_failed"
        facts.commands["t"] = 1
        assert result() == "completed"
        assert (
            facts.outcome("root", "u", declaration=("root", NOW - timedelta(seconds=1)))
            == "background_failed"
        )
        for obj, field, bad in (
            (failed, "backgrounded_at", NOW),
            (failed, "kind", "agent"),
            (failed, "foreground_result_delivered_at", None),
            (failed, "stop_requested_at", NOW),
            (failed, "state", "cancelled"),
            (failed, "result_readiness", "unavailable"),
            (failed, "parent_task_id", "child"),
            (failed, "agent_id", "agent"),
            (failed, "foreground_result_delivered_at", later + timedelta(seconds=1)),
        ):
            old = getattr(obj, field)
            setattr(obj, field, bad)
            assert result() != "completed", field
            setattr(obj, field, old)
        assert facts.outcome("root", "u", declaration=("other", later)) != "completed"

    def test_observed_error_before_background_handoff(self) -> None:
        failed = self.task.model_copy(
            update={
                "id": "earlier",
                "kind": "command",
                "state": "failed",
                "backgrounded_at": None,
                "foreground_result_delivered_at": NOW,
            }
        )
        facts = delivery.Execution(
            [self.root, self.next_run], [failed, self.task], [self.event], {"earlier": 1}
        )
        assert facts.outcome("root", "u", declaration=("next", NOW)) == "completed"
        self.task.state = "failed"
        assert facts.outcome("root", "u", declaration=("next", NOW)) == "background_failed"

    def test_unrelated_cycle_cannot_be_a_continuation(self) -> None:
        self.task.originating_run_id = "next"
        self.task.admission_id = "b"
        facts = delivery.Execution([self.root, self.next_run], [self.task], [self.event])
        assert facts.outcome("root", "u") is None

    def test_late_notice_in_same_run_requires_new_declaration(self) -> None:
        self.next_run.run_started_at = NOW
        facts = delivery.Execution([self.next_run], [], [self.event])
        assert not facts.final_declaration("next", NOW - timedelta(seconds=1))


class SettlementTests(TestCase):
    def test_stale_or_stopped_work_cannot_issue(self) -> None:
        row = {
            "state": "running",
            "generation": 3,
            "revision": 11,
            "root_run_id": "root",
            "data": {},
        }
        assert delivery.can_publish(SimpleNamespace(**row), 11)
        for changes in (
            {"state": "stopping"},
            {"state": "cancelled"},
            {"state": "delivered"},
            {"state": "waiting_input"},
            {"state": "failed"},
            {"revision": 12},
            {"data": {"cancel": {"accepted_at": "earlier"}}},
            {"data": {"cleanup_pending": True}},
            {"data": {"pending_hitl": [{"question_id": "q1"}]}},
            {"data": {"delivery": {"id": "old"}}},
            {"generation": None},
        ):
            assert not delivery.can_publish(SimpleNamespace(**(row | changes)), 11)

    def test_version_and_content_identity(self) -> None:
        pin = delivery.FilePin(**MAIN)
        receipt = delivery.file_receipt(pin, 15, "application/octet-stream", "a" * 64)
        assert receipt["bytes"] == 15
        assert receipt["mime_type"] == "video/mp4"
        assert receipt["version"] == 2
        assert receipt["sha256"] != delivery.file_receipt(pin, 15, "video/mp4", "b" * 64)["sha256"]
        for data, mime in ((b"", "video/mp4"), (b"bad", "text/html")):
            with self.assertRaises(ValueError):
                delivery.file_receipt(pin, len(data), mime, "a" * 64)

    def test_late_delivery_must_come_from_final_continuation(self) -> None:
        root = Admission(id="a", run_id="r1", run_started_at=NOW)
        later = Admission(id="b", run_id="r2", run_started_at=NOW.replace(year=NOW.year + 1))
        facts = delivery.Execution([later, root], [], [])
        assert not facts.final_declaration("r1", NOW.replace(year=NOW.year + 2))
        assert not facts.final_declaration("unauthorized", NOW.replace(year=NOW.year + 2))
        assert facts.final_declaration("r2", NOW.replace(year=NOW.year + 2))

    def test_candidate_must_be_validated_again(self) -> None:
        pin = delivery.FilePin(**MAIN)
        record = delivery.file_receipt(pin, 4, "video/mp4", "d" * 64)
        candidate = {"id": "d", "run_id": "root", "files": [record]}
        assert delivery.candidate_request(candidate, ["main"]).files == [pin]
        for bad in (
            record | {"role": "subtitles"},
            record | {"version": 0},
            record | {"sha256": "short"},
        ):
            with self.assertRaises(ValueError):
                delivery.candidate_request(candidate | {"files": [bad]}, ["main"])


class VerificationTests(IsolatedAsyncioTestCase):
    async def test_pinned_key_and_decode_evidence(self) -> None:
        from unittest.mock import AsyncMock, patch

        from cubeplex.sandbox.base import ExecuteResult

        request = delivery.DeliveryRequest(files=[MAIN])
        keys: list[str] = []

        @asynccontextmanager
        async def stream_object(key: str) -> AsyncIterator[tuple[AsyncIterator[bytes], int, str]]:
            keys.append(key)

            async def body() -> AsyncIterator[bytes]:
                for part in (b"0000ft", b"ypdummy"):
                    yield part

            yield body(), 13, "application/octet-stream"

        store = SimpleNamespace(stream_object=stream_object)
        sandbox = AsyncMock()
        probe = json.dumps(
            {
                "format": {"duration": "1", "format_name": "mp4"},
                "streams": [{"codec_type": "video", "duration": "1", "width": 32, "height": 18}],
            }
        )
        with patch("cubeplex.objectstore.get_objectstore_client", return_value=store):
            for result in [
                ExecuteResult(output="", exit_code=0),
                ExecuteResult(output="frame=3\nprogress=end", exit_code=1),
                ExecuteResult(output="frame=0\nprogress=end", exit_code=0),
            ]:
                sandbox.execute.side_effect = [ExecuteResult(output=probe, exit_code=0), result]
                with self.assertRaises(ValueError):
                    await delivery._inspect_files(
                        request, ["/workspace/final.mp4"], sandbox=sandbox
                    )
            sandbox.execute.side_effect = [
                ExecuteResult(output=probe, exit_code=0),
                ExecuteResult(output="frame=3\nprogress=end", exit_code=0),
            ]
            verified = await delivery._inspect_files(
                request, ["/workspace/final.mp4"], sandbox=sandbox
            )
            assert set(keys) == {"artifacts/art-1/v2/final.mp4"}
            assert verified[0]["sha256"] == hashlib.sha256(b"0000ftypdummy").hexdigest()
            assert verified[0]["bytes"] == 13

    async def test_foreign_artifact_or_wrong_version_has_no_read_authority(self) -> None:
        from unittest.mock import AsyncMock, patch

        request = delivery.DeliveryRequest(files=[MAIN])
        row = SimpleNamespace(org_id="o", workspace_id="w", conversation_id="c")
        row.created_at = NOW
        row.generation = 1
        row.user_id = "u"
        artifact = SimpleNamespace(conversation_id="c", version=2)
        version = SimpleNamespace(
            created_at=NOW,
            entry_file=None,
            path="/workspace/final.mp4",
            version=2,
            artifact_id="art-1",
        )
        with (
            patch(
                "cubeplex.repositories.artifact.ArtifactRepository.get_by_id",
                new=AsyncMock(return_value=artifact),
            ),
            patch(
                "cubeplex.repositories.artifact.ArtifactVersionRepository.get_version",
                new=AsyncMock(return_value=version),
            ),
        ):
            for target, field, bad in (
                (artifact, "conversation_id", "other"),
                (artifact, "version", 3),
                (version, "created_at", NOW - timedelta(seconds=1)),
                (version, "version", 3),
                (version, "artifact_id", "other"),
                (version, "path", "/workspace/draft.mp4"),
                (version, "entry_file", "final.mp4"),
            ):
                previous = getattr(target, field)
                setattr(target, field, bad)
                with self.assertRaises(ValueError):
                    await delivery._version_paths(None, row, request)
                setattr(target, field, previous)
            version.version = 2
            session = AsyncMock()
            session.scalar.return_value = None
            with self.assertRaises(ValueError):
                await delivery._version_paths(session, row, request)
            session.scalar.return_value = "admission"
            assert await delivery._version_paths(session, row, request) == ["/workspace/final.mp4"]


def test_single_frame_with_long_audio_does_not_satisfy_video_duration() -> None:
    probe = {
        "format": {"duration": "60", "format_name": "mp4"},
        "streams": [
            {"codec_type": "video", "duration": "0.04", "width": 1280, "height": 720},
            {"codec_type": "audio", "duration": "60"},
        ],
    }
    with TestCase().assertRaises(ValueError):
        delivery.check_video(probe, "frame=1\nprogress=end", {"duration_seconds": 60})


class SaveProofTests(IsolatedAsyncioTestCase):
    async def test_reject_foreign_or_missing_admission_and_mismatched_files(self) -> None:
        from unittest.mock import AsyncMock

        session = AsyncMock()
        run = SimpleNamespace(
            run_id="root",
            execution_generation=1,
            actor_user_id="u",
            conversation_id="c",
            org_id="o",
            workspace_id="w",
            revoked_at=None,
        )
        session.get.return_value = run
        row = SimpleNamespace(
            data={}, generation=1, user_id="u", conversation_id="c", org_id="o", workspace_id="w"
        )
        receipt = {
            "artifact_id": "film",
            "version": 2,
            "bytes": 200,
            "sha256": "abc",
            "relative_path": "clip.mp4",
        }
        with self.assertRaises(ValueError):
            await delivery._require_saves(session, row, [receipt])
        saved = {**receipt, "name": "clip.mp4", "generation": 1, "run_id": "root", "admission": "a"}
        row.data["saved_files"] = {"film": saved}
        await delivery._require_saves(session, row, [receipt])
        for k, v in [
            ("run_id", "foreign"),
            ("generation", 3),
            ("version", 1),
            ("bytes", 2),
            ("sha256", "other"),
            ("name", "other"),
        ]:
            row.data["saved_files"]["film"] = {**saved, k: v}
            with self.assertRaises(ValueError):
                await delivery._require_saves(session, row, [receipt])
